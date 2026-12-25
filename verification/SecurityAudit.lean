/-
  Defensive formal security model of Linger's authentication, origin checks,
  cookie binding, and share-target boundaries.
  Verified independently in scratch (no repository files modified).
-/

namespace SecurityAudit

/-! ## 1. `isLocalDevOrigin` prefix-match bypass (`functions/_shared/session.ts:373-375`) -/
namespace LocalDevOrigin

structure ParsedOrigin where
  scheme : String
  hostname : String
  raw : String
  deriving DecidableEq, Repr

-- Models `origin.startsWith('http://localhost') || origin.startsWith('http://127.0.0.1')`.
def currentIsLocalDev (o : ParsedOrigin) : Bool :=
  ("http://localhost".toList.isPrefixOf o.raw.toList) ||
  ("http://127.0.0.1".toList.isPrefixOf o.raw.toList)

def spoofedLocalhost : ParsedOrigin :=
  { scheme := "http", hostname := "localhost.attacker.example", raw := "http://localhost.attacker.example" }

def spoofedLoopback : ParsedOrigin :=
  { scheme := "http", hostname := "127.0.0.1.attacker.example", raw := "http://127.0.0.1.attacker.example" }

theorem current_accepts_spoofed_localhost :
    currentIsLocalDev spoofedLocalhost = true ∧
    spoofedLocalhost.hostname ≠ "localhost" ∧
    spoofedLocalhost.hostname ≠ "127.0.0.1" := by
  decide

theorem current_accepts_spoofed_loopback :
    currentIsLocalDev spoofedLoopback = true ∧
    spoofedLoopback.hostname ≠ "localhost" ∧
    spoofedLoopback.hostname ≠ "127.0.0.1" := by
  decide

-- Proposed fix: compare exact parsed `scheme` and `hostname`.
def fixedIsLocalDev (o : ParsedOrigin) : Bool :=
  o.scheme == "http" && (o.hostname == "localhost" || o.hostname == "127.0.0.1")

theorem fixed_rejects_spoofed_origins :
    fixedIsLocalDev spoofedLocalhost = false ∧
    fixedIsLocalDev spoofedLoopback = false := by
  decide

theorem fixed_implies_exact_loopback_host (o : ParsedOrigin) :
    fixedIsLocalDev o = true →
      o.scheme = "http" ∧ (o.hostname = "localhost" ∨ o.hostname = "127.0.0.1") := by
  intro h
  simp [fixedIsLocalDev, Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq] at h
  exact h

end LocalDevOrigin

/-! ## 2. `logout.ts` skips `validateRequestAccount` when header is absent -/
namespace LogoutAccountCheck

inductive AccountId where
  | googleA
  | googleB
  deriving DecidableEq, Repr

structure LogoutRequest where
  headerAccount : Option AccountId
  deriving DecidableEq, Repr

-- Models `if (session?.google_sub && request.headers.has('X-Linger-Account'))`.
def currentLogoutAllows (sessionSub : Option AccountId) (req : LogoutRequest) : Bool :=
  match sessionSub, req.headerAccount with
  | some s, some h => s == h
  | some _, none => true
  | none, _ => true

/-- Counterexample: a stale request without `X-Linger-Account` is allowed to
    revoke a session bound to a Google account. -/
theorem current_allows_logout_without_account_header :
    currentLogoutAllows (some .googleB) { headerAccount := none } = true := by
  rfl

-- Proposed fix: require `X-Linger-Account` whenever `session.google_sub` is set.
def fixedLogoutAllows (sessionSub : Option AccountId) (req : LogoutRequest) : Bool :=
  match sessionSub, req.headerAccount with
  | some s, some h => s == h
  | some _, none => false
  | none, _ => true

theorem fixed_requires_matching_account_when_linked
    (s : AccountId) (req : LogoutRequest) :
    fixedLogoutAllows (some s) req = true ↔ req.headerAccount = some s := by
  cases req with
  | mk h =>
      cases h with
      | none => simp [fixedLogoutAllows]
      | some a =>
          simp [fixedLogoutAllows]
          exact eq_comm

end LogoutAccountCheck

/-! ## 3. `pendingRefreshToken` AAD binds `googleSub` but not `userId` -/
namespace PendingRefreshBinding

inductive Principal where
  | user1
  | user2
  deriving DecidableEq, Repr

inductive GoogleSub where
  | subA
  | subB
  deriving DecidableEq, Repr

structure SealedCookie where
  aadSub : GoogleSub
  deriving DecidableEq, Repr

def currentOpen (c : SealedCookie) (sessionSub : GoogleSub) (_sessionUser : Principal) : Bool :=
  c.aadSub == sessionSub

/-- Counterexample: a pending refresh cookie minted for `user1` can be opened
    and persisted under `user2`'s vault when `googleSub` matches. -/
theorem current_cross_principal_open :
    currentOpen { aadSub := .subA } .subA .user2 = true := by
  rfl

structure BoundSealedCookie where
  aadSub : GoogleSub
  aadUser : Option Principal
  deriving DecidableEq, Repr

def fixedOpen (c : BoundSealedCookie) (sessionSub : GoogleSub) (sessionUser : Principal) : Bool :=
  c.aadSub == sessionSub &&
  match c.aadUser with
  | some u => u == sessionUser
  | none => false

theorem fixed_prevents_cross_principal_open
    (sub : GoogleSub) (u1 u2 : Principal) (h : u1 ≠ u2) :
    fixedOpen { aadSub := sub, aadUser := some u1 } sub u2 = false := by
  simp [fixedOpen, h]

end PendingRefreshBinding

/-! ## 4. `readShareForm` allows `Origin: null` when `Sec-Fetch-Site` is absent -/
namespace ShareFormOrigin

inductive OriginHeader where
  | sameOrigin
  | otherOrigin
  | opaqueNull
  | missing
  deriving DecidableEq, Repr

inductive FetchSite where
  | sameOrigin
  | sameSite
  | crossSite
  | noneSite
  | missing
  deriving DecidableEq, Repr

-- Models `public/sw.js:186`:
-- `(origin && origin !== 'null' && origin !== self.location.origin) || site === 'cross-site' || site === 'same-site'`
def currentShareAllowed (origin : OriginHeader) (site : FetchSite) : Bool :=
  let badOrigin :=
    match origin with
    | .otherOrigin => true
    | .sameOrigin | .opaqueNull | .missing => false
  let badSite :=
    match site with
    | .crossSite | .sameSite => true
    | .sameOrigin | .noneSite | .missing => false
  !(badOrigin || badSite)

/-- Counterexample: sandboxed cross-origin form POST (`Origin: null`) without
    `Sec-Fetch-Site` is accepted by the current check. -/
theorem current_allows_null_origin_without_fetch_site :
    currentShareAllowed .opaqueNull .missing = true := by
  rfl

-- Proposed defense-in-depth: reject `Origin: null` unless `Sec-Fetch-Site: none`
-- (direct browser share sheet) or `same-origin`.
def stricterShareAllowed (origin : OriginHeader) (site : FetchSite) : Bool :=
  match origin, site with
  | .otherOrigin, _ => false
  | _, .crossSite => false
  | _, .sameSite => false
  | .opaqueNull, .missing => false
  | _, _ => true

theorem stricter_blocks_null_origin_without_fetch_site :
    stricterShareAllowed .opaqueNull .missing = false := by
  rfl

end ShareFormOrigin

/-! ## 5. `callback.ts` skips clearing OAuth cookies when `consumeOAuthState` fails -/
namespace CallbackCookieCleanup

structure CookieClearResult where
  clearedState : Bool
  clearedPkce : Bool
  deriving DecidableEq, Repr

-- Models `functions/auth/callback.ts:98-99`.
def currentConsumeFailure (_hasScopedCookie : Bool) : CookieClearResult :=
  { clearedState := false, clearedPkce := false }

theorem current_leaves_stale_oauth_cookies :
    currentConsumeFailure true = { clearedState := false, clearedPkce := false } := by
  rfl

-- Proposed fix: call `consumedStateError` instead of `jsonResponse`.
def fixedConsumeFailure (hasScopedCookie : Bool) : CookieClearResult :=
  { clearedState := hasScopedCookie, clearedPkce := hasScopedCookie }

theorem fixed_clears_scoped_cookies_on_failure :
    fixedConsumeFailure true = { clearedState := true, clearedPkce := true } := by
  rfl

end CallbackCookieCleanup

end SecurityAudit
