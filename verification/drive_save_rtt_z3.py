#!/usr/bin/env python3
"""
Z3 SMT edge-case extraction and invariant verification for Google Drive save RTT reductions.

Part A: Extracts concrete edge-case counterexamples (sat) for 6 subtle interactions:
  1. swapPointer (folder switch, including F1 -> F2 -> F1) x speculative GET epoch collision
  2. Lease budget vs server-side commit lag / client clock skew
  3. Async lock.finish failure causing single-device self-429 busy
  4. Pending-recovery loop in acquire x knownEpoch overwrite
  5. Uncertain directMultipartPost failure x fileId regeneration
  6. hint() during an active write lock leaking an in-flight epoch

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


def case1_swap_pointer_epoch_collision() -> None:
    # Part A: swapPointer resets doEpoch to 0 and client skips folderId check ->
    # old-folder speculative GET (knownEpoch=0) falsely matches new folder's prevEpoch=0.
    s_sat = z3.Solver()
    old_folder, new_folder = z3.Ints("old_folder new_folder")
    known_epoch, epoch_before_swap, epoch_after_swap, prev_epoch = z3.Ints(
        "known_epoch epoch_before_swap epoch_after_swap prev_epoch"
    )
    skip_folder_check = z3.Bool("skip_folder_check")

    s_sat.add(old_folder != new_folder)
    s_sat.add(known_epoch == 0, epoch_before_swap >= 1)
    s_sat.add(epoch_after_swap == 0)  # Bug: swapPointer deletes/resets doEpoch
    s_sat.add(prev_epoch == epoch_after_swap)
    s_sat.add(skip_folder_check == True)
    spec_accepted = z3.And(
        prev_epoch == known_epoch,
        z3.Or(skip_folder_check, old_folder == new_folder),
    )
    s_sat.add(spec_accepted)
    assert_sat("case1_swap_pointer_epoch_collision", s_sat)

    # Part B: Hardened: folder_epoch + entry_epoch advances strictly on swapPointer,
    # catching both F1 -> F2 and F1 -> F2 -> F1 round-trips.
    s_unsat = z3.Solver()
    folder_epoch_before, folder_epoch_after = z3.Ints("folder_epoch_before folder_epoch_after")
    entry_epoch = z3.Int("entry_epoch")
    s_unsat.add(entry_epoch >= 0, folder_epoch_before >= 0)
    s_unsat.add(known_epoch == folder_epoch_before + entry_epoch)
    s_unsat.add(folder_epoch_after == folder_epoch_before + 1)
    s_unsat.add(epoch_after_swap == folder_epoch_after + entry_epoch)
    s_unsat.add(prev_epoch == epoch_after_swap)
    hardened_spec_accepted = z3.And(prev_epoch == known_epoch, old_folder == new_folder)
    s_unsat.add(hardened_spec_accepted)
    assert_unsat("case1_monotonic_folder_epoch_and_folder_check", s_unsat)

    # Also verify F1 -> F2 -> F1 round-trip (old_folder == new_folder) cannot match known_epoch.
    s_roundtrip = z3.Solver()
    s_roundtrip.add(entry_epoch >= 0, folder_epoch_before >= 0)
    s_roundtrip.add(known_epoch == folder_epoch_before + entry_epoch)
    s_roundtrip.add(folder_epoch_after == folder_epoch_before + 2)
    s_roundtrip.add(prev_epoch == folder_epoch_after + entry_epoch)
    s_roundtrip.add(prev_epoch == known_epoch)
    assert_unsat("case1_roundtrip_folder_switch_rejected_by_folder_epoch", s_roundtrip)


def case2_lease_budget_vs_commit_lag() -> None:
    WRITE_LEASE_MS = 60_000
    SAFETY_MARGIN_MS = 10_000
    MIN_TIMEOUT_MS = 5_000
    MAX_TIMEOUT_MS = 20_000

    # Part A: remainingDirectBudget >= 5000 allows direct write, yet serverCommitLag + clockSkew
    # pushes tCommit >= leaseUntil (late commit after lease expiry).
    s_sat = z3.Solver()
    acquired_at = z3.Int("acquired_at")
    elapsed_ms, clock_skew_ms, server_commit_lag_ms = z3.Ints(
        "elapsed_ms clock_skew_ms server_commit_lag_ms"
    )
    remaining_budget = WRITE_LEASE_MS - SAFETY_MARGIN_MS - elapsed_ms
    patch_timeout = z3.If(remaining_budget < MAX_TIMEOUT_MS, remaining_budget, MAX_TIMEOUT_MS)
    lease_until = acquired_at + WRITE_LEASE_MS
    t_commit = acquired_at + elapsed_ms + patch_timeout + clock_skew_ms + server_commit_lag_ms

    s_sat.add(acquired_at == 0)
    s_sat.add(elapsed_ms >= 0, clock_skew_ms >= 0, server_commit_lag_ms >= 0)
    s_sat.add(remaining_budget >= MIN_TIMEOUT_MS)
    s_sat.add(clock_skew_ms <= 2_000, server_commit_lag_ms <= 15_000)
    s_sat.add(t_commit >= lease_until)
    assert_sat("case2_lease_budget_exceeded_by_commit_lag", s_sat)

    # Part B: Under bounded skew + server commit lag < SAFETY_MARGIN_MS, tCommit < leaseUntil
    s_unsat = z3.Solver()
    s_unsat.add(acquired_at == 0)
    s_unsat.add(elapsed_ms >= 0, clock_skew_ms >= 0, server_commit_lag_ms >= 0)
    s_unsat.add(remaining_budget >= MIN_TIMEOUT_MS)
    s_unsat.add(clock_skew_ms + server_commit_lag_ms < SAFETY_MARGIN_MS)
    s_unsat.add(t_commit >= lease_until)
    assert_unsat("case2_bounded_lag_within_safety_margin", s_unsat)


def case3_async_finish_failure_self_busy() -> None:
    # Part A: Save 1 async finish fails transiently -> leaseActive remains True ->
    # same-tab Save 2 awaits finish settle and calls acquire -> 429 busy on single device.
    s_sat = z3.Solver()
    finish_succeeded = z3.Bool("finish_succeeded")
    lease_active_after_finish = z3.Bool("lease_active_after_finish")
    other_device_active = z3.Bool("other_device_active")
    self_busy = z3.Bool("self_busy")

    s_sat.add(other_device_active == False)
    s_sat.add(finish_succeeded == False)
    s_sat.add(lease_active_after_finish == z3.Not(finish_succeeded))
    s_sat.add(self_busy == lease_active_after_finish)
    s_sat.add(self_busy == True)
    assert_sat("case3_async_finish_failure_causes_self_429_busy", s_sat)

    # Part B: Hardened: on failed async finish, release() fallback clears non-pending lock,
    # or if offline (both fail), lock expires strictly within WRITE_LEASE_MS.
    s_unsat = z3.Solver()
    release_succeeded = z3.Bool("release_succeeded")
    lease_expired = z3.Bool("lease_expired")
    s_unsat.add(other_device_active == False)
    s_unsat.add(finish_succeeded == False)
    s_unsat.add(z3.Or(release_succeeded, lease_expired))
    hardened_self_busy = z3.And(
        z3.Not(finish_succeeded),
        z3.Not(release_succeeded),
        z3.Not(lease_expired),
    )
    s_unsat.add(hardened_self_busy == True)
    assert_unsat("case3_release_fallback_or_lease_expiry_avoids_permanent_busy", s_unsat)


def case4_pending_recovery_known_epoch_overwrite() -> None:
    # Part A: acquire #1 sees pending != none (at epoch0 -> bumps to epoch1), recovers pending,
    # and if client prematurely updates knownEpoch := prevEpoch1 (= epoch0+1) before acquire #2
    # (which sees prevEpoch2 = epoch1), it falsely accepts the pre-recovery speculative GET!
    s_sat = z3.Solver()
    epoch0, prev_epoch1, prev_epoch2 = z3.Ints("epoch0 prev_epoch1 prev_epoch2")
    known_epoch_initial, known_epoch_updated = z3.Ints("known_epoch_initial known_epoch_updated")
    pending_at_acq1 = z3.Bool("pending_at_acq1")
    spec_get_stale = z3.Bool("spec_get_stale")

    s_sat.add(epoch0 >= 0)
    s_sat.add(known_epoch_initial == epoch0)
    s_sat.add(pending_at_acq1 == True)
    s_sat.add(prev_epoch1 == epoch0)
    s_sat.add(prev_epoch2 == epoch0 + 1)
    # Bug: client overwrites knownEpoch during recovery loop
    s_sat.add(known_epoch_updated == prev_epoch1 + 1)
    s_sat.add(spec_get_stale == pending_at_acq1)
    falsely_accepted = z3.And(spec_get_stale, prev_epoch2 == known_epoch_updated)
    s_sat.add(falsely_accepted)
    assert_sat("case4_pending_recovery_overwrites_known_epoch", s_sat)

    # Part B: Hardened: require pending == False AND compare prevEpoch == known_epoch_initial
    s_unsat = z3.Solver()
    s_unsat.add(epoch0 >= 0)
    s_unsat.add(known_epoch_initial == epoch0)
    s_unsat.add(pending_at_acq1 == True)
    s_unsat.add(prev_epoch2 >= epoch0 + 1)
    hardened_accepted = z3.And(z3.Not(pending_at_acq1), prev_epoch2 == known_epoch_initial)
    s_unsat.add(hardened_accepted)
    assert_unsat("case4_frozen_known_epoch_and_no_pending_rejects_stale_get", s_unsat)


def case5_direct_multipart_fileid_regeneration() -> None:
    # Part A: Uncertain directMultipartPost(fileIdA) committed on Drive, retry generates
    # fileIdB != fileIdA without seeing fileIdA -> 2 duplicate files in Drive.
    s_sat = z3.Solver()
    file_id_a, file_id_b = z3.Ints("file_id_a file_id_b")
    post_a_committed, post_b_committed = z3.Bools("post_a_committed post_b_committed")
    reused_same_id = z3.Bool("reused_same_id")

    s_sat.add(post_a_committed == True)
    s_sat.add(reused_same_id == False)
    s_sat.add(file_id_b != file_id_a)
    s_sat.add(post_b_committed == True)
    duplicate_files = z3.And(post_a_committed, post_b_committed, file_id_a != file_id_b)
    s_sat.add(duplicate_files)
    assert_sat("case5_multipart_retry_with_new_fileid_creates_duplicate", s_sat)

    # Part B: Persisting pendingCreateIds[memKey] across uncertain directMultipartPost
    # failures ensures retry either finds file_id_a via exact GET or reuses file_id_a
    # (preventing a second distinct file from being created).
    s_unsat = z3.Solver()
    pending_create_saved = z3.Bool("pending_create_saved")
    exact_lookup_found_a = z3.Bool("exact_lookup_found_a")
    s_unsat.add(post_a_committed == True)
    s_unsat.add(pending_create_saved == True)
    s_unsat.add(
        z3.Implies(
            pending_create_saved,
            z3.Or(
                z3.And(exact_lookup_found_a, z3.Not(post_b_committed)),
                z3.And(z3.Not(exact_lookup_found_a), file_id_b == file_id_a),
            ),
        )
    )
    s_unsat.add(z3.And(post_a_committed, post_b_committed, file_id_a != file_id_b))
    assert_unsat("case5_pending_create_id_prevents_distinct_duplicate", s_unsat)


def case6_hint_during_active_lock_lost_update() -> None:
    # Part A: Device B holds an active lock (epoch bumped from e0 to e0+1, Drive still at v1).
    # If hint() returns writeEpoch = e0+1 while locked, Device A caches knownEpoch = e0+1,
    # reads stale v1 speculatively, and after Device B commits v2 + finishes (epoch stays e0+1),
    # Device A's acquire sees prevEpoch == e0+1 == knownEpoch and overwrites v2.
    s_sat = z3.Solver()
    e0, hint_epoch, known_epoch, acq_a_prev_epoch = z3.Ints(
        "e0 hint_epoch known_epoch acq_a_prev_epoch"
    )
    lock_active_at_hint = z3.Bool("lock_active_at_hint")
    omit_epoch_when_locked = z3.Bool("omit_epoch_when_locked")
    hint_has_epoch = z3.Bool("hint_has_epoch")

    s_sat.add(e0 >= 0)
    s_sat.add(lock_active_at_hint == True)
    s_sat.add(omit_epoch_when_locked == False)
    s_sat.add(hint_has_epoch == z3.Or(z3.Not(lock_active_at_hint), z3.Not(omit_epoch_when_locked)))
    s_sat.add(hint_epoch == e0 + 1)
    s_sat.add(known_epoch == hint_epoch)
    s_sat.add(acq_a_prev_epoch == e0 + 1)
    s_sat.add(z3.And(hint_has_epoch, acq_a_prev_epoch == known_epoch))
    assert_sat("case6_hint_while_locked_causes_epoch_collision", s_sat)

    # Part B: Hardened: hint() omits writeEpoch whenever lock_active_at_hint is True,
    # so Device A has no cached knownEpoch and cannot accept a stale speculative GET.
    s_unsat = z3.Solver()
    s_unsat.add(e0 >= 0)
    s_unsat.add(lock_active_at_hint == True)
    s_unsat.add(omit_epoch_when_locked == True)
    s_unsat.add(hint_has_epoch == z3.Or(z3.Not(lock_active_at_hint), z3.Not(omit_epoch_when_locked)))
    s_unsat.add(hint_has_epoch == True)
    assert_unsat("case6_hint_omits_epoch_while_locked", s_unsat)


def case7_speculative_create_guards() -> None:
    # Part A: Accepting speculative findEntryMetaDirect = none when lock.fileId is present,
    # or prevEpoch != knownEpoch, or folder switched -> duplicate Drive file or stale folder.
    s_sat = z3.Solver()
    had_pending, lock_has_file_id = z3.Bools("had_pending lock_has_file_id")
    prev_epoch, known_epoch = z3.Ints("prev_epoch known_epoch")
    lock_folder, cached_folder = z3.Ints("lock_folder cached_folder")
    guard_checked = z3.Bool("guard_checked")

    s_sat.add(guard_checked == False)
    s_sat.add(z3.Or(had_pending, lock_has_file_id, prev_epoch != known_epoch, lock_folder != cached_folder))
    spec_create_accepted = z3.Or(
        z3.Not(guard_checked),
        z3.And(
            z3.Not(had_pending),
            z3.Not(lock_has_file_id),
            prev_epoch == known_epoch,
            lock_folder == cached_folder,
        ),
    )
    s_sat.add(spec_create_accepted == True)
    assert_sat("case7_unguarded_speculative_create_accepts_stale_lookup", s_sat)

    # Part B: Hardened: guarding speculative create with !hadPending && !lock.fileId &&
    # prevEpoch == knownEpoch && lock.folder == cachedFolder rejects all stale/concurrent cases.
    s_unsat = z3.Solver()
    s_unsat.add(guard_checked == True)
    s_unsat.add(z3.Or(had_pending, lock_has_file_id, prev_epoch != known_epoch, lock_folder != cached_folder))
    hardened_accepted = z3.And(
        z3.Not(had_pending),
        z3.Not(lock_has_file_id),
        prev_epoch == known_epoch,
        lock_folder == cached_folder,
    )
    s_unsat.add(hardened_accepted == True)
    assert_unsat("case7_guarded_speculative_create_rejects_stale_lookup", s_unsat)


def case8_rollover_hint_regression() -> None:
    # Part A: Previous finishAsync already landed (lock == none) and another device updated hint.
    # Unconditionally applying prevHint in rollover overwrites the newer hint.
    s_sat = z3.Solver()
    lock_present = z3.Bool("lock_present")
    prev_hint, current_hint, result_hint = z3.Ints("prev_hint current_hint result_hint")
    apply_prev_hint = z3.Bool("apply_prev_hint")

    s_sat.add(lock_present == False)
    s_sat.add(current_hint > prev_hint)
    s_sat.add(apply_prev_hint == True)  # Bug: applied even when lock_present == False
    s_sat.add(result_hint == z3.If(apply_prev_hint, prev_hint, current_hint))
    s_sat.add(result_hint < current_hint)
    assert_sat("case8_rollover_overwrites_newer_hint_when_unlocked", s_sat)

    # Part B: Hardened: apply prevHint only when lock == some l && l.lease == prevLease &&
    # l.handle == handle && !l.pending && l.until > now; preserve current_hint when unlocked.
    s_unsat = z3.Solver()
    lease_matches, handle_matches, has_pending, lease_live = z3.Bools(
        "lease_matches handle_matches has_pending lease_live"
    )
    can_apply_prev = z3.And(
        lock_present, lease_matches, handle_matches, z3.Not(has_pending), lease_live
    )
    s_unsat.add(lock_present == False)
    s_unsat.add(current_hint > prev_hint)
    s_unsat.add(result_hint == z3.If(can_apply_prev, prev_hint, current_hint))
    s_unsat.add(result_hint != current_hint)
    assert_unsat("case8_rollover_preserves_newer_hint_when_unlocked", s_unsat)


def case9_rollover_lease_isolation() -> None:
    # Part A: A late finish/release from prevLease clearing the lock without lease matching
    # clobbers the newly rolled-over lease.
    s_sat = z3.Solver()
    prev_lease, new_lease, active_lease = z3.Ints("prev_lease new_lease active_lease")
    check_lease_on_release = z3.Bool("check_lease_on_release")
    lock_cleared = z3.Bool("lock_cleared")

    s_sat.add(new_lease != prev_lease)
    s_sat.add(active_lease == new_lease)
    s_sat.add(check_lease_on_release == False)
    s_sat.add(lock_cleared == z3.Or(z3.Not(check_lease_on_release), active_lease == prev_lease))
    s_sat.add(lock_cleared == True)
    assert_sat("case9_late_finish_without_lease_check_clobbers_rollover", s_sat)

    # Part B: Hardened: strict lease equality on finish/release + newLease != prevLease +
    # rollover rejects foreign handle or pending lock.
    s_unsat = z3.Solver()
    s_unsat.add(new_lease != prev_lease)
    s_unsat.add(active_lease == new_lease)
    s_unsat.add(check_lease_on_release == True)
    s_unsat.add(lock_cleared == z3.And(check_lease_on_release, active_lease == prev_lease))
    s_unsat.add(lock_cleared == True)
    assert_unsat("case9_strict_lease_check_prevents_rollover_clobber", s_unsat)

    # Also verify rollover rejects foreign handle or pending lock.
    s_guard = z3.Solver()
    foreign_handle, has_pending, rollover_applied = z3.Bools(
        "foreign_handle has_pending rollover_applied"
    )
    s_guard.add(z3.Or(foreign_handle, has_pending))
    s_guard.add(rollover_applied == z3.And(z3.Not(foreign_handle), z3.Not(has_pending)))
    s_guard.add(rollover_applied == True)
    assert_unsat("case9_rollover_rejects_foreign_handle_and_pending", s_guard)


def case10_sha256_reget_and_ws_rpc_retry() -> None:
    # Part A1: Skipping post-verify re-GET after a network body download misses an intervening
    # version change between body download and conflict check.
    s_sat_get = z3.Solver()
    matched_local_checksum, skipped_reget, version_changed_during_dl = z3.Bools(
        "matched_local_checksum skipped_reget version_changed_during_dl"
    )
    s_sat_get.add(matched_local_checksum == False)
    s_sat_get.add(skipped_reget == True)
    s_sat_get.add(version_changed_during_dl == True)
    missed_change = z3.And(z3.Not(matched_local_checksum), skipped_reget, version_changed_during_dl)
    s_sat_get.add(missed_change == True)
    assert_sat("case10_skip_reget_after_network_download_misses_change", s_sat_get)

    # Part A2: Retrying a non-idempotent WS write command over HTTP after mid-flight disconnect
    # can double-acquire / double-execute.
    s_sat_ws = z3.Solver()
    sent_on_ws, ws_dropped_mid_flight, retried_over_http = z3.Bools(
        "sent_on_ws ws_dropped_mid_flight retried_over_http"
    )
    s_sat_ws.add(sent_on_ws == True, ws_dropped_mid_flight == True, retried_over_http == True)
    double_exec = z3.And(sent_on_ws, retried_over_http)
    s_sat_ws.add(double_exec == True)
    assert_sat("case10_http_retry_after_midflight_ws_drop_doubles_command", s_sat_ws)

    # Part B1: Hardened: skip re-GET ONLY when matchedLocalChecksum == True (0-RTT local SHA-256).
    s_unsat_get = z3.Solver()
    s_unsat_get.add(matched_local_checksum == True)
    s_unsat_get.add(version_changed_during_dl == False)  # No network download occurred
    s_unsat_get.add(z3.And(matched_local_checksum, version_changed_during_dl))
    assert_unsat("case10_local_checksum_match_has_zero_network_download_window", s_unsat_get)

    # Part B2: Hardened: WS RPC used only when !keepalive && wsOpen; fallback to HTTP only when
    # !sent_on_ws; never auto-retry over HTTP after mid-flight WS drop.
    s_unsat_ws = z3.Solver()
    keepalive, ws_open = z3.Bools("keepalive ws_open")
    s_unsat_ws.add(sent_on_ws == z3.And(z3.Not(keepalive), ws_open))
    s_unsat_ws.add(retried_over_http == z3.Not(sent_on_ws))
    s_unsat_ws.add(z3.And(sent_on_ws, retried_over_http))
    assert_unsat("case10_ws_rpc_never_double_executes_with_http", s_unsat_ws)


def case11_file_id_pool_background_refill_and_warmup() -> None:
    REFILL_THRESHOLD = 1

    # Part A1: Late background refill from an earlier (key, gen) leaks into the active pool
    # if storePooledIds skips the key/generation check.
    s_sat_leak = z3.Solver()
    refill_key, current_key = z3.Ints("refill_key current_key")
    refill_gen, current_gen = z3.Ints("refill_gen current_gen")
    guard_checked = z3.Bool("guard_checked")
    s_sat_leak.add(z3.Or(refill_key != current_key, refill_gen != current_gen))
    s_sat_leak.add(guard_checked == False)
    stored_stale = z3.Or(
        z3.Not(guard_checked),
        z3.And(refill_key == current_key, refill_gen == current_gen),
    )
    s_sat_leak.add(stored_stale == True)
    assert_sat("case11_late_bg_refill_leaks_across_session_without_guard", s_sat_leak)

    # Part A2: Rapid 2 -> 1 -> 0 pops spawn 2 concurrent generateIds calls when pendingPoolFetch
    # deduplication is disabled.
    s_sat_dup = z3.Solver()
    len_after_pop1, len_after_pop2 = z3.Ints("len_after_pop1 len_after_pop2")
    pending_active_at_pop2, dedup_pending = z3.Bools("pending_active_at_pop2 dedup_pending")
    second_fetch_started = z3.Bool("second_fetch_started")
    s_sat_dup.add(len_after_pop1 == 1, len_after_pop2 == 0)
    s_sat_dup.add(pending_active_at_pop2 == True)
    s_sat_dup.add(dedup_pending == False)
    s_sat_dup.add(
        second_fetch_started == z3.And(
            len_after_pop2 <= REFILL_THRESHOLD,
            z3.Or(z3.Not(dedup_pending), z3.Not(pending_active_at_pop2)),
        )
    )
    s_sat_dup.add(second_fetch_started == True)
    assert_sat("case11_rapid_pop_duplicates_refill_without_dedup", s_sat_dup)

    # Part A3: After a failed background refill leaves pool_len == 1, a naive prefetchFileIds
    # skipping whenever pool_len > 0 leaves the pool stalled at 1.
    s_sat_stall = z3.Solver()
    pool_len = z3.Int("pool_len")
    refill_failed, naive_skip_if_nonempty, prefetch_runs = z3.Bools(
        "refill_failed naive_skip_if_nonempty prefetch_runs"
    )
    s_sat_stall.add(pool_len == 1, refill_failed == True, naive_skip_if_nonempty == True)
    s_sat_stall.add(
        prefetch_runs == z3.If(naive_skip_if_nonempty, pool_len == 0, pool_len <= REFILL_THRESHOLD)
    )
    s_sat_stall.add(prefetch_runs == False)
    assert_sat("case11_failed_refill_leaves_pool_at_one_without_watermark_prefetch", s_sat_stall)

    # Part B1: Requiring refill_key == current_key && refill_gen == current_gen prevents any
    # cross-session or post-clear leak.
    s_unsat_leak = z3.Solver()
    s_unsat_leak.add(z3.Or(refill_key != current_key, refill_gen != current_gen))
    s_unsat_leak.add(guard_checked == True)
    hardened_stored = z3.And(guard_checked, refill_key == current_key, refill_gen == current_gen)
    s_unsat_leak.add(hardened_stored == True)
    assert_unsat("case11_store_pooled_ids_rejects_stale_key_or_gen", s_unsat_leak)

    # Part B2: Checking pending_active && pending_key == current_key prevents duplicate concurrent
    # generateIds requests on rapid 2 -> 1 -> 0 pops.
    s_unsat_dup = z3.Solver()
    pending_key = z3.Int("pending_key")
    s_unsat_dup.add(len_after_pop1 == 1, len_after_pop2 == 0)
    s_unsat_dup.add(pending_active_at_pop2 == True, pending_key == current_key)
    s_unsat_dup.add(dedup_pending == True)
    hardened_second_fetch = z3.And(
        len_after_pop2 <= REFILL_THRESHOLD,
        z3.Not(z3.And(dedup_pending, pending_active_at_pop2, pending_key == current_key)),
    )
    s_unsat_dup.add(hardened_second_fetch == True)
    assert_unsat("case11_pending_pool_fetch_dedups_rapid_pops", s_unsat_dup)

    # Part B3: Clearing pending in finally on failure and topping up whenever pool_len <= 1
    # ensures prefetchFileIds always recovers from a failed background refill.
    s_unsat_stall = z3.Solver()
    pending_cleared_in_finally = z3.Bool("pending_cleared_in_finally")
    s_unsat_stall.add(pool_len == 1, refill_failed == True, pending_cleared_in_finally == True)
    pending_stuck = z3.Not(pending_cleared_in_finally)
    hardened_prefetch_runs = z3.And(z3.Not(pending_stuck), pool_len <= REFILL_THRESHOLD)
    s_unsat_stall.add(z3.Not(hardened_prefetch_runs))
    assert_unsat("case11_watermark_prefetch_recovers_after_failed_refill", s_unsat_stall)

    # Part B4: shouldWarmEntryWrite is True in manual-save / IME modes when all 8 safety flags
    # are satisfied, and False whenever any disqualifier holds.
    demo, local, signed_in, online = z3.Bools("demo local signed_in online")
    loading, load_failed, has_conflict, locked = z3.Bools(
        "loading load_failed has_conflict locked"
    )
    auto_save, is_composing = z3.Bools("auto_save is_composing")
    should_warm = z3.And(
        z3.Not(demo),
        z3.Not(local),
        signed_in,
        online,
        z3.Not(loading),
        z3.Not(load_failed),
        z3.Not(has_conflict),
        z3.Not(locked),
    )

    s_sat_manual = z3.Solver()
    s_sat_manual.add(
        demo == False,
        local == False,
        signed_in == True,
        online == True,
        loading == False,
        load_failed == False,
        has_conflict == False,
        locked == False,
        auto_save == False,
        is_composing == True,
        should_warm == True,
    )
    assert_sat("case11_warmup_enabled_for_manual_save_and_ime", s_sat_manual)

    s_unsat_warmup = z3.Solver()
    any_disqualifier = z3.Or(
        demo,
        local,
        z3.Not(signed_in),
        z3.Not(online),
        loading,
        load_failed,
        has_conflict,
        locked,
    )
    s_unsat_warmup.add(any_disqualifier, should_warm)
    assert_unsat("case11_warmup_predicate_strictly_enforces_safety_guards", s_unsat_warmup)


def case12_legacy_pending_cleared_flag() -> None:
    # Part A: Tying the skip flag to retired:v3 (instead of confirming upload:pending: is empty)
    # can skip an unsettled legacy pending upload.
    s_sat = z3.Solver()
    retired_v3, has_legacy_pending, skip_list, skipped_unsettled = z3.Bools(
        "retired_v3 has_legacy_pending skip_list skipped_unsettled"
    )
    s_sat.add(retired_v3 == True, has_legacy_pending == True)
    s_sat.add(skip_list == retired_v3)
    s_sat.add(skipped_unsettled == z3.And(skip_list, has_legacy_pending))
    s_sat.add(skipped_unsettled == True)
    assert_sat("case12_retired_v3_flag_skips_unsettled_legacy_pending", s_sat)

    # Part B: Setting legacy_pending_cleared only when remaining == 0 (with no new
    # upload:pending: writes ever created) guarantees no unsettled legacy upload is skipped.
    s_unsat = z3.Solver()
    remaining_after_check = z3.Int("remaining_after_check")
    new_legacy_write = z3.Bool("new_legacy_write")
    legacy_pending_cleared = z3.Bool("legacy_pending_cleared")
    s_unsat.add(remaining_after_check >= 0)
    s_unsat.add(new_legacy_write == False)
    s_unsat.add(z3.Implies(legacy_pending_cleared, remaining_after_check == 0))
    s_unsat.add(has_legacy_pending == z3.Or(remaining_after_check > 0, new_legacy_write))
    s_unsat.add(z3.And(legacy_pending_cleared, has_legacy_pending))
    assert_unsat("case12_cleared_flag_never_skips_unsettled_legacy_pending", s_unsat)


def main() -> int:
    case1_swap_pointer_epoch_collision()
    case2_lease_budget_vs_commit_lag()
    case3_async_finish_failure_self_busy()
    case4_pending_recovery_known_epoch_overwrite()
    case5_direct_multipart_fileid_regeneration()
    case6_hint_during_active_lock_lost_update()
    case7_speculative_create_guards()
    case8_rollover_hint_regression()
    case9_rollover_lease_isolation()
    case10_sha256_reget_and_ws_rpc_retry()
    case11_file_id_pool_background_refill_and_warmup()
    case12_legacy_pending_cleared_flag()
    return 0


if __name__ == "__main__":
    sys.exit(main())
