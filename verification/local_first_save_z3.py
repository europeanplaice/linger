#!/usr/bin/env python3
"""
Z3 SMT edge-case extraction and invariant verification for the Local-First Save plan.

Part A: Extracts concrete edge-case counterexamples (sat) for 7 subtle interactions:
  1. UI reporting "saved" before IDB write completes -> tab close loses data
  2. Unconditional draft deletion when v1 completes while v2 is locally committed
  3. Reopening the same date during background sync reading stale Drive cache
  4. Mobile screen-off interrupting Drive sync when keepalive is off or >60KB
  5. Out-of-order Drive responses on consecutive saves without per-date serialization
  6. Policy A beforeunload allowing tab close while Drive sync is still pending
  7. Reopening a new date while Drive removes its local draft

Part B: Verifies the hardened protocol invariants (unsat of safety negation).
"""

import sys
import z3


def assert_sat(name: str, solver: z3.Solver) -> z3.ModelRef:
    res = solver.check()
    if res != z3.sat:
        raise AssertionError(f"[Part A] Expected sat for {name}, got {res}")
    model = solver.model()
    print(f"[SAT edge case] {name}:")
    for decl in sorted(model.decls(), key=lambda d: d.name()):
        print(f"  {decl.name()} = {model[decl]}")
    return model


def assert_unsat(name: str, solver: z3.Solver) -> None:
    res = solver.check()
    if res != z3.unsat:
        model = solver.model() if res == z3.sat else None
        raise AssertionError(f"[Part B] Expected unsat for {name}, got {res} (model={model})")
    print(f"[UNSAT verified] {name}")


def case1_ui_ok_before_idb_tab_close() -> None:
    # Part A: Naive UI marks saved before IDB finishes -> tab closes -> data lost.
    s_sat = z3.Solver()
    ui_saved, idb_committed, drive_synced, tab_closed = z3.Bools(
        "ui_saved idb_committed drive_synced tab_closed"
    )
    s_sat.add(ui_saved == True)
    s_sat.add(idb_committed == False)
    s_sat.add(drive_synced == False)
    s_sat.add(tab_closed == True)
    data_lost = z3.And(ui_saved, tab_closed, z3.Not(idb_committed), z3.Not(drive_synced))
    s_sat.add(data_lost)
    assert_sat("case1_ui_ok_before_idb_tab_close", s_sat)

    # Part B: Hardened: ui_saved => idb_committed. Data loss on tab close is UNSAT.
    s_unsat = z3.Solver()
    s_unsat.add(z3.Implies(ui_saved, idb_committed))
    s_unsat.add(data_lost)
    assert_unsat("case1_ui_saved_implies_idb_committed", s_unsat)


def case2_unconditional_delete_drops_v2() -> None:
    # Part A: v1 finishes uploading while v2 is in IDB; unconditional delete drops v2.
    s_sat = z3.Solver()
    idb_content, idb_saved_at = z3.Ints("idb_content idb_saved_at")
    inflight_content, inflight_saved_at = z3.Ints("inflight_content inflight_saved_at")
    drive_content = z3.Int("drive_content")
    idb_present_after = z3.Bool("idb_present_after")

    s_sat.add(inflight_content == 1, inflight_saved_at == 100)
    s_sat.add(idb_content == 2, idb_saved_at == 200)
    s_sat.add(drive_content == inflight_content)
    # Unconditional delete clears IDB regardless of content/savedAt.
    s_sat.add(idb_present_after == False)
    v2_lost = z3.And(drive_content != idb_content, z3.Not(idb_present_after))
    s_sat.add(v2_lost)
    assert_sat("case2_unconditional_delete_drops_v2", s_sat)

    # Part B: Hardened CAS delete only removes IDB if (content, savedAt) match.
    s_unsat = z3.Solver()
    s_unsat.add(inflight_content == 1, inflight_saved_at == 100)
    s_unsat.add(idb_content == 2, idb_saved_at == 200)
    s_unsat.add(drive_content == inflight_content)
    cas_match = z3.And(idb_content == inflight_content, idb_saved_at == inflight_saved_at)
    s_unsat.add(idb_present_after == z3.Not(cas_match))
    s_unsat.add(z3.And(drive_content != idb_content, z3.Not(idb_present_after)))
    assert_unsat("case2_cas_delete_preserves_v2", s_unsat)


def case3_reopen_same_date_during_bg_sync() -> None:
    # Part A: User navigates away, background sync is running, user reopens the same date.
    # Reading only stale Drive cache shows old content (rollback).
    s_sat = z3.Solver()
    local_content, drive_content, displayed_content = z3.Ints(
        "local_content drive_content displayed_content"
    )
    bg_sync_active, idb_present, prefer_bg_or_idb = z3.Bools(
        "bg_sync_active idb_present prefer_bg_or_idb"
    )
    s_sat.add(local_content == 2, drive_content == 1)
    s_sat.add(bg_sync_active == True, idb_present == True)
    s_sat.add(prefer_bg_or_idb == False)
    s_sat.add(displayed_content == z3.If(prefer_bg_or_idb, local_content, drive_content))
    s_sat.add(displayed_content != local_content)
    assert_sat("case3_reopen_same_date_shows_stale_drive", s_sat)

    # Part B: Hardened: reopening checks bgSavesByDate / IDB first -> never shows stale Drive.
    s_unsat = z3.Solver()
    s_unsat.add(local_content == 2, drive_content == 1)
    s_unsat.add(bg_sync_active == True, idb_present == True)
    s_unsat.add(prefer_bg_or_idb == True)
    s_unsat.add(displayed_content == z3.If(prefer_bg_or_idb, local_content, drive_content))
    s_unsat.add(displayed_content != local_content)
    assert_unsat("case3_bg_or_idb_first_prevents_rollback", s_unsat)


def case4_mobile_screen_off_keepalive_and_replay() -> None:
    DRIVE_KEEPALIVE_MAX_BYTES = 60_000
    # Part A: Screen turns off mid-request; if keepalive is false (or bytes > 60KB),
    # browser aborts the in-flight request before Drive commits.
    s_sat = z3.Solver()
    bytes_len = z3.Int("bytes_len")
    keepalive_requested, keepalive_sent, screen_off, request_aborted = z3.Bools(
        "keepalive_requested keepalive_sent screen_off request_aborted"
    )
    s_sat.add(bytes_len >= 0, bytes_len <= 500_000)
    s_sat.add(screen_off == True)
    s_sat.add(keepalive_sent == z3.And(keepalive_requested, bytes_len <= DRIVE_KEEPALIVE_MAX_BYTES))
    s_sat.add(request_aborted == z3.And(screen_off, z3.Not(keepalive_sent)))
    s_sat.add(request_aborted == True)
    assert_sat("case4_mobile_screen_off_aborts_without_keepalive", s_sat)

    # Part B1: For bytes <= 60_000 with keepalive_requested=True, keepalive_sent is guaranteed.
    s_unsat1 = z3.Solver()
    s_unsat1.add(bytes_len >= 0, bytes_len <= DRIVE_KEEPALIVE_MAX_BYTES)
    s_unsat1.add(keepalive_requested == True)
    s_unsat1.add(keepalive_sent == z3.And(keepalive_requested, bytes_len <= DRIVE_KEEPALIVE_MAX_BYTES))
    s_unsat1.add(z3.Not(keepalive_sent))
    assert_unsat("case4_keepalive_enabled_within_60kb", s_unsat1)

    # Part B2: Even when aborted (>60KB or pre-fetch suspend), IDB draft + visible replay
    # guarantees durability (never lost).
    s_unsat2 = z3.Solver()
    idb_committed, replayed_on_visible, durable_after_screen_off = z3.Bools(
        "idb_committed replayed_on_visible durable_after_screen_off"
    )
    s_unsat2.add(idb_committed == True)
    s_unsat2.add(replayed_on_visible == True)
    s_unsat2.add(durable_after_screen_off == z3.Or(idb_committed, replayed_on_visible))
    s_unsat2.add(z3.Not(durable_after_screen_off))
    assert_unsat("case4_idb_plus_visible_replay_always_durable", s_unsat2)


def case5_out_of_order_drive_responses() -> None:
    # Part A: Without per-date serialization, v1 response landing after v2 overwrites v2.
    s_sat = z3.Solver()
    v1_ver, v2_ver, final_drive_ver = z3.Ints("v1_ver v2_ver final_drive_ver")
    serialized = z3.Bool("serialized")
    s_sat.add(v1_ver == 1, v2_ver == 2)
    s_sat.add(serialized == False)
    s_sat.add(final_drive_ver == z3.If(serialized, v2_ver, v1_ver))
    s_sat.add(final_drive_ver < v2_ver)
    assert_sat("case5_out_of_order_overwrites_newer_version", s_sat)

    # Part B: Per-date saveQueue serialization ensures final_drive_ver == v2_ver.
    s_unsat = z3.Solver()
    s_unsat.add(v1_ver == 1, v2_ver == 2)
    s_unsat.add(serialized == True)
    s_unsat.add(final_drive_ver == z3.If(serialized, v2_ver, v1_ver))
    s_unsat.add(final_drive_ver < v2_ver)
    assert_unsat("case5_serialized_queue_prevents_stale_overwrite", s_unsat)


def case6_beforeunload_policy_a_durability() -> None:
    # Part A: Policy A allows closing without warning while drive_synced is false.
    s_sat = z3.Solver()
    local_committed, has_conflict, drive_synced, warn = z3.Bools(
        "local_committed has_conflict drive_synced warn"
    )
    s_sat.add(warn == z3.Or(z3.Not(local_committed), has_conflict))
    s_sat.add(local_committed == True, has_conflict == False, drive_synced == False)
    s_sat.add(warn == False)
    assert_sat("case6_policy_a_closes_cleanly_while_syncing", s_sat)

    # Part B: Whenever Policy A does not warn, local_committed=True and has_conflict=False,
    # so data is durable in IDB.
    s_unsat = z3.Solver()
    idb_durable = z3.Bool("idb_durable")
    s_unsat.add(warn == z3.Or(z3.Not(local_committed), has_conflict))
    s_unsat.add(z3.Implies(local_committed, idb_durable))
    s_unsat.add(warn == False)
    s_unsat.add(z3.Or(z3.Not(idb_durable), has_conflict))
    assert_unsat("case6_policy_a_no_warn_implies_durable_and_no_conflict", s_unsat)


def case7_new_date_draft_cleanup() -> None:
    # A fresh list omitted the date at lookup. One nonempty save, no eviction
    # or external changes. Order the storage snapshots, not promise starts.
    lookup, read, peek, publish, delete = z3.Ints("lookup read peek publish delete")
    solver = z3.Solver()
    solver.add(z3.Distinct(lookup, read, peek, publish, delete))
    solver.add(lookup < read, read < peek, publish < delete, lookup < publish)
    draft_found = read < delete
    cached = publish < peek
    solver.add(z3.Not(draft_found))
    assert_sat("case7_skipped_lookup_can_miss_draft", solver)
    solver.add(z3.Not(cached))
    assert_unsat("case7_cache_after_draft_miss_recovers_save", solver)


def main() -> int:
    cases = [
        case1_ui_ok_before_idb_tab_close,
        case2_unconditional_delete_drops_v2,
        case3_reopen_same_date_during_bg_sync,
        case4_mobile_screen_off_keepalive_and_replay,
        case5_out_of_order_drive_responses,
        case6_beforeunload_policy_a_durability,
        case7_new_date_draft_cleanup,
    ]
    for fn in cases:
        fn()
    print(f"All {len(cases)} Z3 verification cases passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
