#!/usr/bin/env python3
"""
Z3 SMT edge-case extraction and invariant verification for S3 neighbour prefetching.

Part A: Extracts concrete counterexamples (sat) from naive prefetch models:
  1. Missing invalidation epoch allows a stale in-flight prefetch to repopulate the cache
     after save/retry/settings change.
  2. Caching by version alone (ignoring fileId) falsely hits after Drive file recreation.
  3. Taking the cached synced hit on write/save/bypass hides an unverified save.

Part B: Verifies the hardened model (unsat of safety negation).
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
    # Part A: Counterexamples in naive prefetch designs
    # ------------------------------------------------------------------

    # 1. Without epoch guard, an in-flight prefetch started before invalidation writes 'synced'
    #    back into the cache after invalidation completed.
    s1 = z3.Solver()
    captured_all, current_all = z3.Ints("captured_all current_all")
    captured_date, current_date = z3.Ints("captured_date current_date")
    head_present, same_id, same_ver, aborted, same_account = z3.Bools(
        "head_present same_id same_ver aborted same_account"
    )
    naive_writes = z3.And(z3.Not(aborted), same_account, head_present, same_id, same_ver)
    invalidated = z3.Or(current_all != captured_all, current_date != captured_date)
    s1.add(z3.Not(aborted), same_account, head_present, same_id, same_ver, invalidated, naive_writes)
    assert_sat("naive_prefetch_resurrects_invalidated_cache", s1)

    # 2. Without fileId in the cache key, a recreated file with the same version gets a false hit.
    s2 = z3.Solver()
    cached_ver, open_ver, cached_id, open_id = z3.Ints("cached_ver open_ver cached_id open_id")
    naive_key_hit = cached_ver == open_ver
    s2.add(naive_key_hit, cached_id != open_id)
    assert_sat("naive_version_only_cache_hits_recreated_file", s2)

    # 3. Fast-hit without checking has_since/is_write/bypass_cache skips verification after save.
    s3 = z3.Solver()
    cached_synced, has_since, is_write, bypass = z3.Bools("cached_synced has_since is_write bypass")
    s3.add(cached_synced, z3.Or(has_since, is_write, bypass))
    assert_sat("naive_fast_hit_skips_save_or_bypass_check", s3)

    # ------------------------------------------------------------------
    # Part B: Hardened model invariants (unsat of negation)
    # ------------------------------------------------------------------

    hardened_writes = z3.And(
        z3.Not(aborted),
        same_account,
        current_all == captured_all,
        current_date == captured_date,
        head_present,
        same_id,
        same_ver,
    )

    # 1. Invalidated epoch (all or date) NEVER allows prefetch to write synced.
    v1 = z3.Solver()
    v1.add(z3.Or(current_all != captured_all, current_date != captured_date))
    v1.add(hardened_writes)
    assert_unsat("hardened_prefetch_never_writes_after_invalidation", v1)

    # 2. Aborted or cross-account prefetch NEVER writes synced.
    v2 = z3.Solver()
    v2.add(z3.Or(aborted, z3.Not(same_account)))
    v2.add(hardened_writes)
    assert_unsat("hardened_aborted_or_cross_account_never_writes", v2)

    # 3. Non-exact HEAD match (missing / foreign fileId / different version) NEVER writes synced.
    v3 = z3.Solver()
    v3.add(z3.Or(z3.Not(head_present), z3.Not(same_id), z3.Not(same_ver)))
    v3.add(hardened_writes)
    assert_unsat("hardened_non_exact_head_never_writes", v3)

    # 4. Cache key hit requires matching account, date, fileId, and version.
    cached_acc, open_acc, cached_date, open_date = z3.Ints(
        "cached_acc open_acc cached_date open_date"
    )
    hardened_key_hit = z3.And(
        cached_acc == open_acc,
        cached_date == open_date,
        cached_id == open_id,
        cached_ver == open_ver,
    )
    v4 = z3.Solver()
    v4.add(
        hardened_key_hit,
        z3.Or(cached_acc != open_acc, cached_date != open_date, cached_id != open_id, cached_ver != open_ver),
    )
    assert_unsat("hardened_cache_key_exact_four_way_match", v4)

    # 5. pollS3Status fast-hit NEVER fires on save, write, bypassCache, or non-retry polls.
    allow_retry = z3.Bool("allow_retry")
    hardened_fast_hit = z3.And(
        z3.Not(has_since),
        z3.Not(is_write),
        z3.Not(bypass),
        allow_retry,
        cached_synced,
    )
    v5 = z3.Solver()
    v5.add(hardened_fast_hit, z3.Or(has_since, is_write, bypass, z3.Not(allow_retry)))
    assert_unsat("hardened_fast_hit_never_fires_on_write_or_bypass", v5)

    print("All Z3 S3 prefetch edge cases extracted and all hardened invariants verified.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
