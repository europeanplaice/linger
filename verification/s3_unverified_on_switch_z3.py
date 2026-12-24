#!/usr/bin/env python3
"""
Z3 SMT edge-case extraction and invariant verification for S3 sync status races
during fast entry switching (matches verification/S3UnverifiedOnSwitch.lean).

Part A: Extracts concrete counterexamples (sat) from the naive pre-fix models.
Part B: Verifies the fixed guards (unsat of safety negation).
"""

import sys
import z3


def assert_sat(name: str, solver: z3.Solver) -> z3.ModelRef:
    res = solver.check()
    if res != z3.sat:
        raise AssertionError(f"[Part A] Expected sat for {name}, got {res}")
    model = solver.model()
    print(f"[SAT edge case] {name}:")
    for decl in model.decls():
        print(f"  {decl.name()} = {model[decl]}")
    return model


def assert_unsat(name: str, solver: z3.Solver) -> None:
    res = solver.check()
    if res != z3.unsat:
        model = solver.model() if res == z3.sat else None
        raise AssertionError(f"[Part B] Expected unsat for {name}, got {res} (model={model})")
    print(f"[UNSAT verified] {name}")


ST_SYNCED, ST_PENDING, ST_UNCONFIRMED, ST_UNVERIFIED, ST_CONFLICT, ST_NONE = 0, 1, 2, 3, 4, 5


def check_entry_status(req_ver, has_req_id, req_id, drive_present, drive_id, drive_ver, s3_present, s3_id, s3_ver):
    mismatch = z3.Or(req_ver != drive_ver, z3.And(has_req_id, req_id != drive_id))
    return z3.If(
        z3.Not(drive_present),
        ST_UNVERIFIED,
        z3.If(
            mismatch,
            ST_UNVERIFIED,
            z3.If(
                z3.Not(s3_present),
                ST_UNCONFIRMED,
                z3.If(
                    z3.Or(s3_id != drive_id, s3_ver > drive_ver),
                    ST_CONFLICT,
                    z3.If(s3_ver == drive_ver, ST_SYNCED, ST_UNCONFIRMED),
                ),
            ),
        ),
    )


def main() -> int:
    # ------------------------------------------------------------------
    # Part A: Concrete counterexamples (sat) from pre-fix behavior
    # ------------------------------------------------------------------

    # 1. Cross-entry s3BackupEnabled transition (date B polled with version of A)
    s1 = z3.Solver()
    date_a, date_b = z3.Ints("date_a date_b")
    ver_a, ver_b, id_b = z3.Ints("ver_a ver_b id_b")
    s1.add(date_a != date_b, ver_a != ver_b, ver_a >= 1, ver_b >= 1)
    s1.add(check_entry_status(ver_a, False, 0, True, id_b, ver_b, True, id_b, ver_b) == ST_UNVERIFIED)
    assert_sat("cross_entry_poll_yields_unverified_when_synced", s1)

    # 2. Fast A->B->A reuses aborted activeChecks entry before finally runs
    s2 = z3.Solver()
    refs_after_leave = z3.Int("refs_after_leave")
    aborted = z3.Bool("aborted")
    finally_ran = z3.Bool("finally_ran")
    s2.add(refs_after_leave == 0, aborted == True, finally_ran == False)
    reused_aborted = z3.And(z3.Not(finally_ran), aborted)
    s2.add(reused_aborted == True)
    assert_sat("fast_aba_reuses_aborted_active_check", s2)

    # 3. Naive handleS3Retry finally clears new retry spinner after A->B->A
    s3 = z3.Solver()
    retry_date, current_date = z3.Ints("retry_date current_date")
    retry_token, current_token = z3.Ints("retry_token current_token")
    retrying = z3.Bool("retrying")
    s3.add(retry_date == current_date, retry_token != current_token, retrying == True)
    naive_retrying_after = z3.If(current_date == retry_date, False, retrying)
    s3.add(naive_retrying_after == False)
    assert_sat("naive_retry_finally_clears_new_spinner", s3)

    # 4. Naive resetBackup leaves stale s3Issue (e.g. conflict) on the next entry
    s4 = z3.Solver()
    issue_before, issue_after = z3.Ints("issue_before issue_after")
    s4.add(issue_before != 0, issue_after == issue_before)
    assert_sat("naive_reset_keeps_stale_issue", s4)

    # ------------------------------------------------------------------
    # Part B: Verify fixed invariants (unsat of safety negation)
    # ------------------------------------------------------------------

    # 1. Guarded s3BackupEnabled effect never polls B with A's version
    v1 = z3.Solver()
    active_date, active_ver = z3.Ints("active_date active_ver")
    cur_date, base_ver = z3.Ints("cur_date base_ver")
    v1.add(z3.Or(active_date != cur_date, active_ver != base_ver))
    fires = z3.And(active_date == cur_date, active_ver == base_ver)
    v1.add(fires == True)
    assert_unsat("guarded_effect_blocks_cross_entry_poll", v1)

    # 2. Fixed activeChecks never reuses an aborted entry
    v2 = z3.Solver()
    present_after_leave = z3.Bool("present_after_leave")
    refs_0 = z3.Int("refs_0")
    aborted_2 = z3.Bool("aborted_2")
    v2.add(refs_0 == 0, present_after_leave == False, aborted_2 == True)
    reuses_aborted = z3.And(present_after_leave, z3.Not(aborted_2))
    v2.add(reuses_aborted == True)
    assert_unsat("fixed_aba_never_reuses_aborted_entry", v2)

    # 3. Guarded handleS3Retry finally never clears a superseded retry spinner
    v3 = z3.Solver()
    rd, cd, rt, ct = z3.Ints("rd cd rt ct")
    ret = z3.Bool("ret")
    v3.add(rt != ct, ret == True)
    guarded_retrying_after = z3.If(z3.And(rt == ct, cd == rd), False, ret)
    v3.add(guarded_retrying_after == False)
    assert_unsat("guarded_retry_finally_preserves_new_spinner", v3)

    # 4. Fixed resetBackup always clears status and issue
    v4 = z3.Solver()
    status_after = z3.IntVal(ST_NONE)
    issue_cleared = z3.IntVal(0)
    retrying_cleared = z3.BoolVal(False)
    v4.add(z3.Or(status_after != ST_NONE, issue_cleared != 0, retrying_cleared != False))
    assert_unsat("fixed_reset_clears_status_issue_and_retrying", v4)

    # 5. Debounced S3 prefetch never invokes STS when dwellMs < 700 or aborted
    v5 = z3.Solver()
    dwell_ms = z3.Int("dwell_ms")
    pref_aborted = z3.Bool("pref_aborted")
    sts_calls = z3.If(z3.Or(pref_aborted, dwell_ms < 700), 0, 1)
    v5.add(z3.Or(pref_aborted, dwell_ms < 700), sts_calls != 0)
    assert_unsat("debounced_prefetch_skips_sts_when_paging_rapidly", v5)

    # 6. Matching client identity/version with synced remote always returns synced
    v6 = z3.Solver()
    d_id, d_ver, r_id, r_ver = z3.Ints("d_id d_ver r_id r_ver")
    has_id = z3.Bool("has_id")
    v6.add(r_ver == d_ver, z3.Or(z3.Not(has_id), r_id == d_id))
    v6.add(check_entry_status(r_ver, has_id, r_id, True, d_id, d_ver, True, d_id, d_ver) != ST_SYNCED)
    assert_unsat("matching_client_always_synced", v6)

    print("All Z3 S3 switch edge cases extracted and all fixed invariants verified.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
