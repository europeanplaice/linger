#!/usr/bin/env python3
"""
Z3 SMT edge-case extraction and invariant verification for S3 entry status lookup on open.

Part A: Extracts concrete counterexamples (sat) from the naive implementation where an
entry that actually has data in Drive & S3 falsely renders as `failed` (×).
Part B: Verifies the hardened Lean 4-modeled rules (unsat of safety negation).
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


# Enumerations
S3_OK, S3_TRANSIENT_ERR, S3_CONFIG_ERR = 0, 1, 2
DRIVE_OK, DRIVE_NOT_FOUND, DRIVE_TRANSIENT_ERR = 0, 1, 2
REC_NONE, REC_BACKFILL_FAILED, REC_LAST_SYNC_ERROR, REC_BACKFILLING = 0, 1, 2, 3
ST_SYNCED, ST_PENDING, ST_BACKFILLING, ST_UNCONFIRMED, ST_UNVERIFIED, ST_FAILED = 0, 1, 2, 3, 4, 5
THROWN = -1  # Rethrown to useEntryBackupStatus -> retries -> unverified


def fallback_expr(has_since, rec):
    return z3.If(
        rec == REC_BACKFILL_FAILED,
        ST_FAILED,
        z3.If(
            rec == REC_LAST_SYNC_ERROR,
            ST_FAILED,
            z3.If(
                rec == REC_BACKFILLING,
                ST_BACKFILLING,
                z3.If(has_since, ST_PENDING, ST_UNCONFIRMED),
            ),
        ),
    )


def naive_status(s3_present, s3_id, s3_ver, loaded_ver, has_since, s3_lookup, drive_meta, drive_id, rec):
    fb = fallback_expr(has_since, rec)
    return z3.If(
        z3.Or(s3_lookup == S3_TRANSIENT_ERR, s3_lookup == S3_CONFIG_ERR, drive_meta == DRIVE_TRANSIENT_ERR),
        ST_FAILED,
        z3.If(
            z3.And(s3_present, drive_meta == DRIVE_OK, s3_id == drive_id, s3_ver >= loaded_ver),
            ST_SYNCED,
            fb,
        ),
    )


def hardened_status(
    s3_present, s3_id, s3_ver, loaded_ver, has_loaded_id, loaded_id, drive_ver, has_since, s3_lookup, drive_meta, drive_id, rec
):
    fb = fallback_expr(has_since, rec)
    current = z3.And(drive_meta == DRIVE_OK, drive_ver == loaded_ver,
                     z3.Or(z3.Not(has_loaded_id), loaded_id == drive_id))
    same_file = z3.And(s3_present, s3_id == drive_id)
    is_synced = z3.And(current, same_file, s3_ver == drive_ver)
    repairable = z3.Or(z3.Not(s3_present), z3.And(same_file, s3_ver < drive_ver))
    non_synced = z3.If(drive_meta == DRIVE_TRANSIENT_ERR, THROWN,
                       z3.If(z3.And(current, repairable), fb, ST_UNVERIFIED))
    return z3.If(
        s3_lookup == S3_TRANSIENT_ERR,
        THROWN,
        z3.If(
            s3_lookup == S3_CONFIG_ERR,
            ST_FAILED,
            z3.If(is_synced, ST_SYNCED, non_synced),
        ),
    )


def main() -> int:
    # ------------------------------------------------------------------
    # Part A: Extract concrete edge cases (sat) from naive model
    # ------------------------------------------------------------------

    # 1. Transient S3/STS error (network/timeout/throttling/5xx) on a synced entry -> false ×
    s1 = z3.Solver()
    s3_id, s3_ver, loaded_ver, drive_id = z3.Ints("s3_id s3_ver loaded_ver drive_id")
    s3_present, has_since = z3.Bools("s3_present has_since")
    s3_lookup, drive_meta, rec = z3.Ints("s3_lookup drive_meta rec")
    s1.add(s3_present == True, s3_id == drive_id, s3_ver >= loaded_ver, loaded_ver >= 1)
    s1.add(s3_lookup == S3_TRANSIENT_ERR, drive_meta == DRIVE_OK, rec == REC_NONE, has_since == False)
    s1.add(naive_status(s3_present, s3_id, s3_ver, loaded_ver, has_since, s3_lookup, drive_meta, drive_id, rec) == ST_FAILED)
    assert_sat("transient_s3_error_falsely_shows_failed_x", s1)

    # 2. Drive metadata transient error on a synced entry -> false ×
    s2 = z3.Solver()
    s2.add(s3_present == True, s3_id == drive_id, s3_ver >= loaded_ver, loaded_ver >= 1)
    s2.add(s3_lookup == S3_OK, drive_meta == DRIVE_TRANSIENT_ERR, rec == REC_NONE, has_since == False)
    s2.add(naive_status(s3_present, s3_id, s3_ver, loaded_ver, has_since, s3_lookup, drive_meta, drive_id, rec) == ST_FAILED)
    assert_sat("drive_transient_error_falsely_shows_failed_x", s2)

    # 3. Drive metadata returns null (eventual consistency / hint miss) + stale lastSyncError -> false ×
    s3 = z3.Solver()
    s3.add(s3_present == True, s3_id == drive_id, s3_ver >= loaded_ver, loaded_ver >= 1)
    s3.add(s3_lookup == S3_OK, drive_meta == DRIVE_NOT_FOUND, rec == REC_LAST_SYNC_ERROR, has_since == False)
    s3.add(naive_status(s3_present, s3_id, s3_ver, loaded_ver, has_since, s3_lookup, drive_meta, drive_id, rec) == ST_FAILED)
    assert_sat("drive_not_found_with_stale_error_falsely_shows_failed_x", s3)

    # ------------------------------------------------------------------
    # Part B: Verify hardened model invariants (unsat of negation)
    # ------------------------------------------------------------------

    # 1. Any transient S3/STS lookup error NEVER produces ST_FAILED (it throws -> retries -> unverified)
    drive_ver = z3.Int("drive_ver")
    v1 = z3.Solver()
    s3_id, s3_ver, loaded_ver, loaded_id, drive_id = z3.Ints("s3_id s3_ver loaded_ver loaded_id drive_id")
    s3_present, has_loaded_id, has_since = z3.Bools("s3_present has_loaded_id has_since")
    s3_lookup, drive_meta, rec = z3.Ints("s3_lookup drive_meta rec")
    v1.add(z3.Or(drive_meta == DRIVE_OK, drive_meta == DRIVE_NOT_FOUND, drive_meta == DRIVE_TRANSIENT_ERR))
    v1.add(z3.Or(rec == REC_NONE, rec == REC_BACKFILL_FAILED, rec == REC_LAST_SYNC_ERROR, rec == REC_BACKFILLING))
    v1.add(s3_lookup == S3_TRANSIENT_ERR)
    v1.add(
        hardened_status(
            s3_present, s3_id, s3_ver, loaded_ver, has_loaded_id, loaded_id, drive_ver, has_since, s3_lookup, drive_meta, drive_id, rec
        )
        == ST_FAILED
    )
    assert_unsat("hardened_transient_s3_error_never_failed", v1)

    # 2. Any Drive transient lookup error NEVER produces ST_FAILED
    v2 = z3.Solver()
    v2.add(z3.Or(rec == REC_NONE, rec == REC_BACKFILL_FAILED, rec == REC_LAST_SYNC_ERROR, rec == REC_BACKFILLING))
    v2.add(s3_lookup == S3_OK, drive_meta == DRIVE_TRANSIENT_ERR)
    v2.add(
        hardened_status(
            s3_present, s3_id, s3_ver, loaded_ver, has_loaded_id, loaded_id, drive_ver, has_since, s3_lookup, drive_meta, drive_id, rec
        )
        == ST_FAILED
    )
    assert_unsat("hardened_drive_transient_error_never_failed", v2)

    status = hardened_status(
        s3_present, s3_id, s3_ver, loaded_ver, has_loaded_id, loaded_id, drive_ver,
        has_since, s3_lookup, drive_meta, drive_id, rec
    )
    v3 = z3.Solver()
    v3.add(s3_lookup == S3_OK, has_loaded_id)
    v3.add((status == ST_SYNCED) != z3.And(
        s3_present, drive_meta == DRIVE_OK, s3_id == loaded_id, drive_id == loaded_id,
        s3_ver == loaded_ver, drive_ver == loaded_ver))
    assert_unsat("synced_iff_three_way_match", v3)

    v4 = z3.Solver()
    v4.add(s3_present, z3.Or(s3_id != drive_id, s3_ver >= drive_ver), status == ST_UNCONFIRMED)
    assert_unsat("no_auto_repair_of_foreign_or_non_older_object", v4)

    print("All Z3 S3 entry status edge cases extracted and all hardened invariants verified.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
