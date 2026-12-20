namespace S3Prefetch

structure EntryKey where
  account : Nat
  date : Nat
  fileId : Nat
  version : Nat
  deriving DecidableEq

structure Epoch where
  all : Nat
  date : Nat
  deriving DecidableEq

structure CacheState where
  allEpoch : Nat
  dateEpoch : Nat → Nat
  hasSynced : EntryKey → Bool

def epochCurrent (s : CacheState) (d : Nat) (e : Epoch) : Bool :=
  (s.allEpoch == e.all) && (s.dateEpoch d == e.date)

def headMatches (k : EntryKey) (head : Option (Nat × Nat)) : Bool :=
  match head with
  | none => false
  | some (fid, ver) => (fid == k.fileId) && (ver == k.version)

def completePrefetch
    (s : CacheState)
    (currentAccount : Nat)
    (aborted : Bool)
    (captured : Epoch)
    (k : EntryKey)
    (head : Option (Nat × Nat)) : CacheState :=
  if !aborted && (currentAccount == k.account) && epochCurrent s k.date captured && headMatches k head then
    { s with hasSynced := fun q => if q == k then true else s.hasSynced q }
  else
    s

def invalidateDate (s : CacheState) (d : Nat) : CacheState :=
  { allEpoch := s.allEpoch
  , dateEpoch := fun x => if x == d then s.dateEpoch x + 1 else s.dateEpoch x
  , hasSynced := fun q => if q.date == d then false else s.hasSynced q }

def invalidateAll (s : CacheState) : CacheState :=
  { allEpoch := s.allEpoch + 1
  , dateEpoch := fun _ => 0
  , hasSynced := fun _ => false }

def pollFastHit
    (s : CacheState)
    (hasSince : Bool)
    (isWrite : Bool)
    (bypassCache : Bool)
    (allowRetry : Bool)
    (k : EntryKey) : Bool :=
  !hasSince && !isWrite && !bypassCache && allowRetry && s.hasSynced k

/-- A prefetched completion after date invalidation cannot repopulate that date's cache. -/
theorem stale_after_date_invalidation_rejected
    (s : CacheState) (currentAccount : Nat) (aborted : Bool)
    (k : EntryKey) (head : Option (Nat × Nat)) :
    let e := { all := s.allEpoch, date := s.dateEpoch k.date : Epoch }
    let s' := invalidateDate s k.date
    (completePrefetch s' currentAccount aborted e k head).hasSynced k = false := by
  simp [completePrefetch, invalidateDate, epochCurrent]

/-- A prefetched completion after full invalidation (e.g. S3 settings change) cannot repopulate the cache. -/
theorem stale_after_all_invalidation_rejected
    (s : CacheState) (currentAccount : Nat) (aborted : Bool)
    (k : EntryKey) (head : Option (Nat × Nat)) :
    let e := { all := s.allEpoch, date := s.dateEpoch k.date : Epoch }
    let s' := invalidateAll s
    (completePrefetch s' currentAccount aborted e k head).hasSynced k = false := by
  simp [completePrefetch, invalidateAll, epochCurrent]

/-- An aborted prefetch or account switch never mutates cache state. -/
theorem aborted_or_wrong_account_noop
    (s : CacheState) (currentAccount : Nat) (aborted : Bool)
    (e : Epoch) (k : EntryKey) (head : Option (Nat × Nat))
    (h : aborted = true ∨ currentAccount ≠ k.account) :
    completePrefetch s currentAccount aborted e k head = s := by
  rcases h with ha | hacc
  · simp [completePrefetch, ha]
  · simp [completePrefetch, hacc]

/-- Only an exact fileId + version match can newly mark an entry as synced. -/
theorem only_exact_match_writes_synced
    (s : CacheState) (currentAccount : Nat) (aborted : Bool)
    (e : Epoch) (k : EntryKey) (head : Option (Nat × Nat))
    (hmiss : headMatches k head = false) :
    completePrefetch s currentAccount aborted e k head = s := by
  simp [completePrefetch, hmiss]

/-- Save, write, bypassCache, and non-retry polls never take the prefetched cache hit. -/
theorem write_or_bypass_never_hits_cache
    (s : CacheState) (hasSince isWrite bypassCache allowRetry : Bool) (k : EntryKey)
    (h : hasSince = true ∨ isWrite = true ∨ bypassCache = true ∨ allowRetry = false) :
    pollFastHit s hasSince isWrite bypassCache allowRetry k = false := by
  rcases h with h1 | h2 | h3 | h4
  · simp [pollFastHit, h1]
  · simp [pollFastHit, h2]
  · simp [pollFastHit, h3]
  · simp [pollFastHit, h4]

end S3Prefetch
