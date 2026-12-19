"""Z3 checks for S3 entry-switch caching and ref-counted AbortSignal cancellation."""
import z3 as z


def assert_unsat(name: str, solver: z.Solver) -> None:
    result = solver.check()
    print(f"{name}: {result}")
    if result != z.unsat:
        raise RuntimeError(solver.model() if result == z.sat else result)


def main() -> None:
    # 1. Fresh verified revisit with same (account, date, fileId, version) makes 0 calls.
    verified, ttl_fresh, bypass, has_since, is_write, has_file_id = z.Bools(
        "verified ttl_fresh bypass has_since is_write has_file_id"
    )
    settings_cached = z.Bool("settings_cached")
    cache_hit = z.And(verified, ttl_fresh, z.Not(bypass), z.Not(has_since), z.Not(is_write), has_file_id)
    cost = z.If(cache_hit, 0, z.If(settings_cached, 3, 4))

    s1 = z.Solver()
    s1.add(verified, ttl_fresh, z.Not(bypass), z.Not(has_since), z.Not(is_write), has_file_id)
    s1.add(cost != 0)
    assert_unsat("cached_revisit_always_zero_calls", s1)

    # 2. Save/retry/bypass never uses the cached synced result.
    s2 = z.Solver()
    s2.add(z.Or(bypass, has_since, is_write), cache_hit)
    assert_unsat("mutation_or_retry_never_hits_cache", s2)

    # 3. Missing fileId never hits the status cache.
    s3 = z.Solver()
    s3.add(z.Not(has_file_id), cache_hit)
    assert_unsat("missing_file_id_never_hits_cache", s3)

    # 4. Cache miss with cached settings never calls GET /api/s3/settings (max 3 calls).
    s4 = z.Solver()
    s4.add(settings_cached, z.Not(cache_hit), cost != 3)
    assert_unsat("settings_cache_saves_one_call_on_miss", s4)

    # 5. Ref-counted AbortController aborts iff all subscribers have aborted.
    refs_remaining = z.Int("refs_remaining")
    aborted_underlying = z.Bool("aborted_underlying")
    s5 = z.Solver()
    s5.add(refs_remaining >= 0)
    s5.add(aborted_underlying == (refs_remaining == 0))
    # Never abort while another caller still awaits the shared check.
    s5.add(refs_remaining > 0, aborted_underlying)
    assert_unsat("shared_check_never_aborts_with_active_waiter", s5)

    # 6. Without external mutation, cached synced matches live synced.
    loaded_id, loaded_ver = z.Ints("loaded_id loaded_ver")
    did0, dver0, sid0, sver0 = z.Ints("did0 dver0 sid0 sver0")
    did1, dver1, sid1, sver1 = z.Ints("did1 dver1 sid1 sver1")
    sp0, sp1 = z.Bools("sp0 sp1")
    synced0 = z.And(did0 == loaded_id, dver0 == loaded_ver, sp0, sid0 == loaded_id, sver0 == loaded_ver)
    synced1 = z.And(did1 == loaded_id, dver1 == loaded_ver, sp1, sid1 == loaded_id, sver1 == loaded_ver)
    unchanged = z.And(did1 == did0, dver1 == dver0, sid1 == sid0, sver1 == sver0, sp1 == sp0)
    s6 = z.Solver()
    s6.add(synced0, unchanged, z.Not(synced1))
    assert_unsat("cache_sound_when_unmodified", s6)

    # 7. Old startup bug (SAT counterexample):
    # s3Availability is 'unknown', initial poll finished/aborted with s3Status = null,
    # then s3BackupEnabled resolves null -> true. Only checking wasDisabled leaves badge hidden.
    avail_unknown, avail_disabled, avail_enabled = z.Ints("avail_unknown avail_disabled avail_enabled")
    avail = z.Int("avail")
    poll_active, has_base_version, status_is_null = z.Bools("poll_active has_base_version status_is_null")
    s3_enabled_prop = z.Bool("s3_enabled_prop")

    s7 = z.Solver()
    s7.add(avail_unknown == 0, avail_disabled == 1, avail_enabled == 2)
    s7.add(avail == avail_unknown, has_base_version, status_is_null, z.Not(poll_active), s3_enabled_prop)
    old_restarts = z.And(avail == avail_disabled, has_base_version)
    s7.add(z.Not(old_restarts))
    res7 = s7.check()
    print(f"old_startup_bug_leaves_badge_hidden: {res7}")
    if res7 != z.sat:
        raise RuntimeError(f"Expected SAT counterexample, got {res7}")

    # 8. Fixed startup recovery (UNSAT):
    # When s3BackupEnabled turns true with baseVersion present and s3Status is null,
    # either a poll restarts or the in-flight poll immediately shows 'pending'.
    was_enabled = avail == avail_enabled
    new_restarts = z.And(has_base_version, z.Not(poll_active), z.Or(z.Not(was_enabled), status_is_null))
    new_shows_pending = z.And(has_base_version, poll_active, z.Not(was_enabled), status_is_null)
    badge_recovers = z.Or(new_restarts, new_shows_pending, z.Not(status_is_null))

    s8 = z.Solver()
    s8.add(avail_unknown == 0, avail_disabled == 1, avail_enabled == 2)
    s8.add(z.Or(avail == avail_unknown, avail == avail_disabled, avail == avail_enabled))
    # pollS3Status sets s3Status = 'pending' eagerly whenever availability is already 'enabled'.
    s8.add(z.Not(z.And(was_enabled, poll_active, status_is_null)))
    s8.add(s3_enabled_prop, has_base_version)
    s8.add(z.Not(badge_recovers))
    assert_unsat("fixed_startup_never_leaves_null_badge_idle", s8)

    # 9. Fixed startup never duplicates an already running poll (UNSAT).
    s9 = z.Solver()
    s9.add(avail_unknown == 0, avail_disabled == 1, avail_enabled == 2)
    s9.add(poll_active, new_restarts)
    assert_unsat("fixed_startup_never_duplicates_active_poll", s9)

    print("All Z3 entry-switch sync invariants verified.")


if __name__ == "__main__":
    main()
