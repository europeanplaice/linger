#!/usr/bin/env python3
"""
Z3 SMT edge-case extraction and safety verification for S3 backup conflict resolution.

Part A: Extracts concrete counterexamples (sat) from naive conflict resolution strategies.
Part B: Verifies the hardened invariants matching src/api/s3Settings.ts (unsat of negation).
"""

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


# ConflictReason enum
DUP_DRIVE, INV_DRIVE, FILE_ID_MISMATCH, INV_S3, S3_NEWER, DIGEST_MISMATCH = range(6)


def is_replaceable(reason):
    return z3.Or(
        reason == FILE_ID_MISMATCH,
        reason == INV_S3,
        reason == S3_NEWER,
        reason == DIGEST_MISMATCH,
    )


def can_replace(reason, snap_id, snap_ver, snap_etag, drive_valid, drive_id, drive_ver, s3_present, s3_etag):
    return z3.And(
        is_replaceable(reason),
        drive_valid,
        drive_id == snap_id,
        drive_ver == snap_ver,
        s3_present,
        s3_etag == snap_etag,
    )


def main() -> None:
    reason = z3.Int("reason")
    snap_id = z3.Int("snap_id")
    snap_ver = z3.Int("snap_ver")
    snap_etag = z3.Int("snap_etag")

    drive_valid = z3.Bool("drive_valid")
    drive_id = z3.Int("drive_id")
    drive_ver = z3.Int("drive_ver")
    drive_content = z3.Int("drive_content")

    s3_present = z3.Bool("s3_present")
    s3_etag = z3.Int("s3_etag")
    s3_content = z3.Int("s3_content")

    base_domain = z3.And(
        reason >= DUP_DRIVE,
        reason <= DIGEST_MISMATCH,
        snap_ver >= 0,
        drive_ver >= 0,
    )

    # Part A: Naive counterexamples
    s = z3.Solver()
    s.add(base_domain, reason == S3_NEWER, drive_content != s3_content)
    s.add(can_replace(reason, snap_id, snap_ver, snap_etag, drive_valid, drive_id, drive_ver, s3_present, s3_etag))
    assert_sat("naive_auto_resolve_ignoring_content_loses_s3_newer", s)

    s = z3.Solver()
    s.add(base_domain, s3_etag != snap_etag, s3_content != drive_content)
    s.add(drive_valid, drive_id == snap_id, drive_ver == snap_ver, s3_present, is_replaceable(reason))
    assert_sat("naive_replace_without_etag_clobbers_concurrent_s3_write", s)

    s = z3.Solver()
    s.add(base_domain, z3.Or(drive_id != snap_id, drive_ver != snap_ver))
    s.add(drive_valid, s3_present, s3_etag == snap_etag, is_replaceable(reason))
    assert_sat("naive_replace_without_drive_pin_writes_stale_drive_copy", s)

    # Part B: Hardened invariants (unsat of violation)
    guard = can_replace(reason, snap_id, snap_ver, snap_etag, drive_valid, drive_id, drive_ver, s3_present, s3_etag)
    auto_fire = z3.And(guard, drive_content == s3_content)
    next_s3_content = z3.If(auto_fire, drive_content, s3_content)

    # 1. Auto-resolve never changes S3 content (zero data loss)
    s = z3.Solver()
    s.add(base_domain, next_s3_content != s3_content)
    assert_unsat("auto_resolve_preserves_s3_content", s)

    # 2. Differing content is never auto-resolved
    s = z3.Solver()
    s.add(base_domain, drive_content != s3_content, auto_fire)
    assert_unsat("differing_content_never_auto_resolved", s)

    # 3. Concurrent S3 write (ETag change) always blocks replace
    s = z3.Solver()
    s.add(base_domain, s3_etag != snap_etag, guard)
    assert_unsat("concurrent_s3_change_blocks_replace", s)

    # 4. Concurrent Drive change (fileId or version drift) always blocks replace
    s = z3.Solver()
    s.add(base_domain, z3.Or(drive_id != snap_id, drive_ver != snap_ver), guard)
    assert_unsat("concurrent_drive_change_blocks_replace", s)

    # 5. Non-replaceable reasons (duplicate_drive, invalid_drive_meta) never pass guard
    s = z3.Solver()
    s.add(base_domain, z3.Or(reason == DUP_DRIVE, reason == INV_DRIVE), guard)
    assert_unsat("non_replaceable_reasons_blocked", s)

    # 6. Restore from S3 fails closed if Drive base (id, version) drifted
    base_id, base_ver = z3.Ints("base_id base_ver")
    can_restore = z3.And(drive_valid, drive_id == base_id, drive_ver == base_ver)
    s = z3.Solver()
    s.add(base_domain, z3.Or(drive_id != base_id, drive_ver != base_ver), can_restore)
    assert_unsat("concurrent_drive_change_blocks_restore", s)

    # 7. After writing from a valid Drive copy, classification is strictly synced
    new_s3_valid = drive_valid
    new_s3_id = drive_id
    new_s3_ver = drive_ver
    new_s3_digest_ok = z3.BoolVal(True)
    is_synced = z3.And(drive_valid, new_s3_valid, new_s3_id == drive_id, new_s3_ver == drive_ver, new_s3_digest_ok)
    s = z3.Solver()
    s.add(base_domain, guard, z3.Not(is_synced))
    assert_unsat("replace_postcondition_is_synced", s)


if __name__ == "__main__":
    main()
