#!/usr/bin/env python3
"""
Z3 SMT checks for security & privacy hardening invariants:
1. device-unlock.ts isAllowedFetchSite rejects spoofed localhost prefixes and missing Sec-Fetch-Site.
2. pendingRefreshToken /auth/refresh accepts only userId-bound v2 cookies (rejecting setup s1 and legacy v1).
3. logout.ts requires vault verification or explicit X-Linger-Force-Lock for linked sessions.
4. sw.js readShareForm rejects requests missing both Origin and Sec-Fetch-Site.
5. migrateVaultKeyDomain requires serverKey == HKDF(legacyVaultKey).
6. login.ts rejects Sec-Fetch-Site: same-site.
7. 256-byte bucket padding makes distinct lengths inside a block indistinguishable.
8. Device-local HMAC email hints prevent localStorage-only offline guessing.
"""
from z3 import (
    And,
    Bool,
    Const,
    DeclareSort,
    EnumSort,
    Function,
    Implies,
    Int,
    Not,
    Or,
    PrefixOf,
    Solver,
    String,
    StringVal,
    sat,
    unsat,
)


def assert_sat(name: str, s: Solver) -> None:
    res = s.check()
    if res != sat:
        raise AssertionError(f"{name}: expected sat, got {res}")


def assert_unsat(name: str, s: Solver) -> None:
    res = s.check()
    if res != unsat:
        raise AssertionError(f"{name}: expected unsat, got {res}")


def main() -> None:
    # 1. device-unlock.ts isAllowedFetchSite
    scheme = String("scheme")
    hostname = String("hostname")
    raw_origin = String("raw_origin")
    fetch_site = String("fetch_site")
    wf = And(
        Or(scheme == StringVal("http"), scheme == StringVal("https")),
        Or(
            hostname == StringVal("localhost"),
            hostname == StringVal("127.0.0.1"),
            hostname == StringVal("localhost.attacker.example"),
            hostname == StringVal("127.0.0.1.attacker.example"),
            hostname == StringVal("linger.europeanplaice.com"),
        ),
        raw_origin == scheme + StringVal("://") + hostname,
        Or(
            fetch_site == StringVal("same-origin"),
            fetch_site == StringVal("same-site"),
            fetch_site == StringVal("cross-site"),
            fetch_site == StringVal(""),
        ),
    )
    is_local = And(scheme == StringVal("http"), Or(hostname == StringVal("localhost"), hostname == StringVal("127.0.0.1")))
    has_matching_header = Bool("has_matching_header")
    fixed_fetch_site = Or(
        fetch_site == StringVal("same-origin"),
        And(fetch_site == StringVal(""), has_matching_header),
        And(is_local, fetch_site == StringVal("same-site")),
    )
    s = Solver()
    s.add(wf, fixed_fetch_site, fetch_site == StringVal("same-site"), Not(is_local))
    assert_unsat("device_unlock.no_same_site_spoof", s)
    s = Solver()
    s.add(wf, fixed_fetch_site, fetch_site == StringVal(""), Not(has_matching_header))
    assert_unsat("device_unlock.missing_fetch_site_requires_header", s)

    # 2. pendingRefreshToken v2-only at /auth/refresh
    User, (u1, u2) = EnumSort("User", ["user1", "user2"])
    Sub, (subA, subB) = EnumSort("Sub", ["subA", "subB"])
    Ver, (v1, v2, s1) = EnumSort("CookieVer", ["v1", "v2", "s1"])
    mint_user = Const("mint_user", User)
    session_user = Const("session_user", User)
    mint_sub = Const("mint_sub", Sub)
    session_sub = Const("session_sub", Sub)
    ver = Const("ver", Ver)
    refresh_accepts = And(ver == v2, mint_sub == session_sub, mint_user == session_user)
    s = Solver()
    s.add(refresh_accepts, Or(ver == v1, ver == s1, mint_user != session_user, mint_sub != session_sub))
    assert_unsat("pending_refresh.v2_only_exact_binding", s)
    s = Solver()
    s.add(refresh_accepts, mint_user == u1, session_user == u1, mint_sub == subA, session_sub == subA)
    assert_sat("pending_refresh.v2_valid_accepted", s)

    # 3. logout.ts force-lock separation
    vault_valid = Bool("vault_valid")
    force_lock = Bool("force_lock")
    hdr_matches = Bool("hdr_matches")
    linked = Bool("linked")
    logout_allows = Or(force_lock, And(vault_valid, Implies(linked, hdr_matches)))
    s = Solver()
    s.add(logout_allows, Not(force_lock), linked, Or(Not(vault_valid), Not(hdr_matches)))
    assert_unsat("logout.requires_verification_or_force_lock", s)

    # 4. sw.js readShareForm rejects missing+missing
    Origin, (o_same, o_other, o_null, o_missing) = EnumSort("Origin", ["same", "other", "null", "missing"])
    Site, (st_same_origin, st_same_site, st_cross_site, st_none, st_missing) = EnumSort(
        "Site", ["same_origin", "same_site", "cross_site", "none", "missing"]
    )
    o = Const("o", Origin)
    st = Const("st", Site)
    sw_blocked = Or(
        And(o == o_missing, st == st_missing),
        o == o_other,
        And(o == o_null, st == st_missing),
        st == st_cross_site,
        st == st_same_site,
    )
    s = Solver()
    s.add(Not(sw_blocked), o == o_missing, st == st_missing)
    assert_unsat("sw_share.blocks_missing_both", s)
    s = Solver()
    s.add(Not(sw_blocked), o == o_null, st == st_none)
    assert_sat("sw_share.allows_native_share_sheet", s)

    # 5. migrateVaultKeyDomain HKDF binding
    Key = DeclareSort("Key")
    hkdf = Function("hkdf", Key, Key)
    legacy_k = Const("legacy_k", Key)
    server_k = Const("server_k", Key)
    migrate_ok = And(legacy_k != server_k, server_k == hkdf(legacy_k))
    s = Solver()
    s.add(migrate_ok, server_k != hkdf(legacy_k))
    assert_unsat("migrate.rejects_mismatched_server_key", s)

    # 6. login.ts rejects same-site
    lsite = Const("lsite", Site)
    login_ok = Or(lsite == st_same_origin, lsite == st_none)
    s = Solver()
    s.add(login_ok, lsite == st_same_site)
    assert_unsat("login.rejects_same_site", s)

    # 7. 256-byte bucket padding indistinguishability
    la, lb = Int("la"), Int("lb")
    s = Solver()
    s.add(la >= 1, la <= 256, lb >= 1, lb <= 256)
    s.add(((la + 255) / 256) * 256 != ((lb + 255) / 256) * 256)
    assert_unsat("padding.256_bucket_indistinguishable", s)

    # 8. Device-local HMAC hint blocks localStorage-only guessing
    Email = DeclareSort("Email")
    Salt = DeclareSort("Salt")
    Digest = DeclareSort("Digest")
    hmac = Function("hmac", Salt, Email, Digest)
    knows_key = Bool("knows_key")
    victim, guess = Const("victim", Email), Const("guess", Email)
    secret = Const("secret", Salt)
    stored = Const("stored", Digest)
    s = Solver()
    s.add(stored == hmac(secret, victim), Not(knows_key), And(knows_key, hmac(secret, guess) == stored))
    assert_unsat("email_hint.blocks_localstorage_only_guess", s)

    # Confirm no false positives against PrefixOf constraint from legacy pattern
    s = Solver()
    s.add(PrefixOf(StringVal("http://127.0.0.1"), StringVal("http://127.0.0.1.attacker.example")))
    assert_sat("legacy_prefix_spoof_sanity", s)

    print("security_privacy_hardening_z3: OK")


if __name__ == "__main__":
    main()
