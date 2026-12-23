namespace SharedCacheList

structure ScopeKey where
  account : Nat
  vaultRev : Nat
  owner : Nat
  deriving DecidableEq

structure CachedList where
  scope : ScopeKey
  capturedEpoch : Nat
  version : Nat

structure CacheState where
  epoch : Nat
  storeVersion : Nat
  cached : Option CachedList
  decryptCalls : Nat

/-- Coherency invariant: any retained cached list matches both the current
    mutation epoch and the actual IndexedDB store version. -/
def coherent (s : CacheState) : Prop :=
  match s.cached with
  | none => True
  | some c => c.capturedEpoch = s.epoch ∧ c.version = s.storeVersion

/-- Mutating IndexedDB (`putCached`, `deleteCached`, `syncCachedBatch`, `clearCache`)
    advances both `epoch` and `storeVersion` and drops any cached list snapshot. -/
def mutate (s : CacheState) : CacheState :=
  { epoch := s.epoch + 1
  , storeVersion := s.storeVersion + 1
  , cached := none
  , decryptCalls := s.decryptCalls }

/-- Guarded completion of an asynchronous `getAllCached` decryption.
    Only commits the snapshot if neither the scope nor the write epoch changed. -/
def completeRead (s : CacheState) (currentScope reqScope : ScopeKey)
    (capturedEpoch fetchedVersion : Nat) : CacheState :=
  if (currentScope == reqScope) && (s.epoch == capturedEpoch) then
    { s with cached := some { scope := reqScope, capturedEpoch, version := fetchedVersion } }
  else
    s

/-- Synchronous read model: returns `(version, nextState)`.
    Hits when the cached list matches `scope` and `epoch`; otherwise decrypts once
    and caches the fresh snapshot. -/
def getAllCached (s : CacheState) (scope : ScopeKey) : Nat × CacheState :=
  match s.cached with
  | some c =>
    if (c.scope == scope) && (c.capturedEpoch == s.epoch) then
      (c.version, s)
    else
      let next := { s with
        cached := some { scope, capturedEpoch := s.epoch, version := s.storeVersion }
        decryptCalls := s.decryptCalls + 1 }
      (s.storeVersion, next)
  | none =>
    let next := { s with
      cached := some { scope, capturedEpoch := s.epoch, version := s.storeVersion }
      decryptCalls := s.decryptCalls + 1 }
    (s.storeVersion, next)

/-- Repeat `getAllCached` `n` times for the same scope without intervening writes. -/
def readNTimes (s : CacheState) (scope : ScopeKey) : Nat → CacheState
  | 0 => s
  | n + 1 => readNTimes (getAllCached s scope).2 scope n

/-- Mutation preserves coherency by invalidating the cached snapshot. -/
theorem mutate_preserves_coherent (s : CacheState) :
    coherent (mutate s) := by
  simp [coherent, mutate]

/-- A stale in-flight read completion (from before a write or account/vault switch)
    cannot overwrite the cache. -/
theorem stale_completion_rejected
    (s : CacheState) (currentScope reqScope : ScopeKey)
    (capturedEpoch fetchedVersion : Nat)
    (h : currentScope ≠ reqScope ∨ s.epoch ≠ capturedEpoch) :
    completeRead s currentScope reqScope capturedEpoch fetchedVersion = s := by
  rcases h with hs | he
  · simp [completeRead, hs]
  · simp [completeRead, he]

/-- A guarded read completion preserves coherency whenever a non-stale read
    always returns the store version from its captured epoch. -/
theorem complete_read_preserves_coherent
    (s : CacheState) (currentScope reqScope : ScopeKey)
    (capturedEpoch fetchedVersion : Nat)
    (hcoh : coherent s)
    (hfresh : s.epoch = capturedEpoch → fetchedVersion = s.storeVersion) :
    coherent (completeRead s currentScope reqScope capturedEpoch fetchedVersion) := by
  unfold completeRead
  by_cases h : (currentScope == reqScope) && (s.epoch == capturedEpoch)
  · simp only [h, ite_true, coherent]
    have heq : s.epoch = capturedEpoch := by
      have : (s.epoch == capturedEpoch) = true := (Bool.and_eq_true _ _).mp h |>.2
      exact eq_of_beq this
    exact ⟨heq.symm, hfresh heq⟩
  · simp [h, hcoh]

/-- Under coherency, `getAllCached` always returns the current `storeVersion`. -/
theorem get_all_cached_always_fresh
    (s : CacheState) (scope : ScopeKey) (hcoh : coherent s) :
    (getAllCached s scope).1 = s.storeVersion := by
  unfold getAllCached
  cases hc : s.cached with
  | none => rfl
  | some c =>
    have hmatch : c.capturedEpoch = s.epoch ∧ c.version = s.storeVersion := by
      simpa [coherent, hc] using hcoh
    by_cases hhit : (c.scope == scope) && (c.capturedEpoch == s.epoch)
    · simp [hhit, hmatch.2]
    · simp [hhit]

/-- `getAllCached` preserves the coherency invariant. -/
theorem get_all_cached_preserves_coherent
    (s : CacheState) (scope : ScopeKey) (hcoh : coherent s) :
    coherent (getAllCached s scope).2 := by
  unfold getAllCached
  cases hc : s.cached with
  | none => simp [coherent]
  | some c =>
    by_cases hhit : (c.scope == scope) && (c.capturedEpoch == s.epoch)
    · simpa [hhit, coherent, hc] using hcoh
    · simp [hhit, coherent]

/-- Once warmed for `(scope, epoch)`, a subsequent `getAllCached` hits with 0 decryptions. -/
theorem warm_read_zero_decrypts (s : CacheState) (scope : ScopeKey) :
    let s1 := (getAllCached s scope).2
    let s2 := (getAllCached s1 scope).2
    s2.decryptCalls = s1.decryptCalls ∧ s1.epoch = s.epoch := by
  unfold getAllCached
  cases hc : s.cached with
  | none =>
    simp
  | some c =>
    by_cases hhit : (c.scope == scope) && (c.capturedEpoch == s.epoch)
    · simp [hc, hhit]
    · simp [hhit]

/-- Any number of repeated `getAllCached` calls after the first one performs 0 extra decrypts. -/
theorem read_n_from_warm_zero_decrypts
    (s : CacheState) (scope : ScopeKey) (n : Nat)
    (hwarm : ∃ c, s.cached = some c ∧ c.scope = scope ∧ c.capturedEpoch = s.epoch) :
    (readNTimes s scope n).decryptCalls = s.decryptCalls := by
  induction n generalizing s with
  | zero => rfl
  | succ k ih =>
    rcases hwarm with ⟨c, hc, hsc, hep⟩
    have hstep : (getAllCached s scope).2 = s := by
      simp [getAllCached, hc, hsc, hep]
    simp only [readNTimes, hstep]
    exact ih s ⟨c, hc, hsc, hep⟩

/-- Startup sharing: `useDiary` + `useTfIdfSearch` calling `getAllCached` back-to-back
    executes at most 1 full decryption instead of 2. -/
theorem startup_double_read_single_decrypt (s : CacheState) (scope : ScopeKey) :
    (readNTimes s scope 2).decryptCalls ≤ s.decryptCalls + 1 := by
  simp only [readNTimes]
  have h1 : (getAllCached s scope).2.decryptCalls ≤ s.decryptCalls + 1 := by
    unfold getAllCached
    cases s.cached with
    | none => simp
    | some c =>
      by_cases hhit : (c.scope == scope) && (c.capturedEpoch == s.epoch) <;> simp [hhit]
  have h2 := (warm_read_zero_decrypts s scope).1
  omega

/-- General form: `n` consecutive reads without writes perform at most 1 decryption. -/
theorem repeated_reads_at_most_one_decrypt (s : CacheState) (scope : ScopeKey) (n : Nat) :
    (readNTimes s scope n).decryptCalls ≤ s.decryptCalls + 1 := by
  cases n with
  | zero => simp [readNTimes]
  | succ k =>
    simp only [readNTimes]
    have hfirst_le : (getAllCached s scope).2.decryptCalls ≤ s.decryptCalls + 1 := by
      unfold getAllCached
      cases s.cached with
      | none => simp
      | some c =>
        by_cases hhit : (c.scope == scope) && (c.capturedEpoch == s.epoch) <;> simp [hhit]
    have hwarm : ∃ c, (getAllCached s scope).2.cached = some c ∧
        c.scope = scope ∧ c.capturedEpoch = (getAllCached s scope).2.epoch := by
      unfold getAllCached
      cases hc : s.cached with
      | none => exact ⟨_, rfl, rfl, rfl⟩
      | some c =>
        by_cases hhit : (c.scope == scope) && (c.capturedEpoch == s.epoch)
        · have hpair := (Bool.and_eq_true _ _).mp hhit
          refine ⟨c, ?_, eq_of_beq hpair.1, ?_⟩
          · simp [hhit, hc]
          · simpa [hhit, hc] using eq_of_beq hpair.2
        · refine ⟨{ scope, capturedEpoch := s.epoch, version := s.storeVersion }, ?_, rfl, ?_⟩
          · simp [hhit]
          · simp [hhit]
    have hrest := read_n_from_warm_zero_decrypts (getAllCached s scope).2 scope k hwarm
    omega

end SharedCacheList
