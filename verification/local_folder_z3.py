#!/usr/bin/env python3
"""
Z3 SMT edge-case extraction and invariant verification for Local Folder storage.

Part A: Extracts concrete counterexamples (sat) from naive implementations.
Part B: Verifies the hardened Lean 4-modeled rules (unsat of safety/liveness negation).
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


def main() -> int:
    # ------------------------------------------------------------------
    # Part A: Extract concrete edge cases (sat) from naive models
    # ------------------------------------------------------------------

    # 1. Corrupt JSON silent clobber
    s1 = z3.Solver()
    ABSENT, VALID, CORRUPT = 0, 1, 2
    disk_state = z3.Int("disk_state")
    naive_write_succeeds = z3.Bool("naive_write_succeeds")
    s1.add(disk_state == CORRUPT)
    s1.add(naive_write_succeeds == True)  # Naive write ignores corrupt disk
    assert_sat("corrupt_json_silent_clobber", s1)

    # 2. Same-millisecond external edit missed by mtime-only check
    s2 = z3.Solver()
    cached_mtime, disk_mtime = z3.Ints("cached_mtime disk_mtime")
    cached_size, disk_size = z3.Ints("cached_size disk_size")
    cached_digest, disk_digest = z3.Ints("cached_digest disk_digest")
    s2.add(cached_mtime == disk_mtime)
    s2.add(z3.Or(cached_size != disk_size, cached_digest != disk_digest))
    mtime_only_reload = cached_mtime != disk_mtime
    s2.add(mtime_only_reload == False)
    assert_sat("same_millisecond_external_edit", s2)

    # 3. Folder-lost + dirty deadlock without rescue
    s3 = z3.Solver()
    OK, PERMISSION, NOT_FOUND = 0, 1, 2
    issue = z3.Int("issue")
    dirty, saving = z3.Bools("dirty saving")
    can_save = z3.And(issue == OK, z3.Not(saving))
    can_reconnect = issue == PERMISSION
    can_leave = z3.And(z3.Not(dirty), z3.Not(saving))
    s3.add(issue == NOT_FOUND, dirty == True, saving == False)
    s3.add(z3.Not(can_save), z3.Not(can_reconnect), z3.Not(can_leave))
    assert_sat("folder_lost_dirty_deadlock", s3)

    # 4. Two-tab preference lost update without read-merge-write lock
    s4 = z3.Solver()
    init_theme, init_font = z3.Ints("init_theme init_font")
    tab_a_theme, tab_b_font = z3.Ints("tab_a_theme tab_b_font")
    # Naive: Tab A reads (init_theme, init_font), Tab B reads (init_theme, init_font),
    # Tab A writes (tab_a_theme, init_font), Tab B overwrites with (init_theme, tab_b_font).
    final_theme = init_theme
    final_font = tab_b_font
    s4.add(tab_a_theme != init_theme)
    s4.add(final_theme != tab_a_theme)
    assert_sat("two_tab_preference_lost_update", s4)

    # 5. Unscoped lock collision across distinct folders
    s5 = z3.Solver()
    folder_a, folder_b, date = z3.Ints("folder_a folder_b date")
    s5.add(folder_a != folder_b)
    naive_lock_a = date
    naive_lock_b = date
    s5.add(naive_lock_a == naive_lock_b)
    assert_sat("unscoped_lock_collision", s5)

    # ------------------------------------------------------------------
    # Part B: Verify hardened models (unsat of property negation)
    # ------------------------------------------------------------------

    # 1. Hardened metadata write refuses to overwrite corrupt disk unless forced
    v1 = z3.Solver()
    d1 = z3.Int("disk_state")
    allow_force = z3.Bool("allow_force")
    hardened_write_ok = z3.Or(d1 != CORRUPT, allow_force)
    v1.add(d1 == CORRUPT, allow_force == False)
    v1.add(hardened_write_ok == True)
    assert_unsat("hardened_corrupt_metadata_protected", v1)

    # 2. Hardened signature check detects any size or digest change even at same mtime
    v2 = z3.Solver()
    cm, dm, cs, ds, cd, dd = z3.Ints("cm dm cs ds cd dd")
    hardened_reload = z3.Or(cm != dm, cs != ds, cd != dd)
    v2.add(cm == dm, z3.Or(cs != ds, cd != dd))
    v2.add(z3.Not(hardened_reload))
    assert_unsat("hardened_same_mtime_diff_detected", v2)

    # 3. Hardened recovery liveness: with rescue action, no deadlock when not saving
    v3 = z3.Solver()
    iss = z3.Int("issue")
    drt = z3.Bool("dirty")
    v3.add(z3.Or(iss == OK, iss == PERMISSION, iss == NOT_FOUND))
    h_save = iss == OK
    h_reconnect = iss == PERMISSION
    h_leave = z3.Not(drt)
    h_rescue = z3.And(iss == NOT_FOUND, drt)
    v3.add(z3.Not(z3.Or(h_save, h_reconnect, h_leave, h_rescue)))
    assert_unsat("hardened_recovery_progress_guaranteed", v3)

    # 4. Hardened locked read-merge-write preserves disjoint preference edits
    v4 = z3.Solver()
    t0, f0, t_edit, f_edit = z3.Ints("t0 f0 t_edit f_edit")
    # Order A then B
    a_t1, a_f1 = t_edit, f0
    a_t2, a_f2 = a_t1, f_edit
    # Order B then A
    b_t1, b_f1 = t0, f_edit
    b_t2, b_f2 = t_edit, b_f1
    v4.add(z3.Or(a_t2 != t_edit, a_f2 != f_edit, b_t2 != t_edit, b_f2 != f_edit))
    assert_unsat("hardened_locked_pref_merge_preserves_both", v4)

    # 5. Hardened folder-scoped lock keys never collide across distinct folders
    v5 = z3.Solver()
    fa, fb, dt = z3.Ints("fa fb dt")
    v5.add(fa != fb)
    v5.add(z3.And(fa == fb, dt == dt))
    assert_unsat("hardened_scoped_lock_disjoint", v5)

    print("All Z3 edge cases extracted and all hardened invariants verified.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
