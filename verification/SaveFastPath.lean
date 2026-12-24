namespace SaveFastPath

/-- Identity scoping a derived HKDF key cache entry in `diaryCrypto.ts`. -/
structure KeyIdentity where
  user : Nat
  revision : Nat
  deriving DecidableEq, Repr

structure CachedKey (α : Type) where
  identity : KeyIdentity
  value : α

def lookupKey {α : Type} (entry : Option (CachedKey α)) (current : KeyIdentity) : Option α :=
  match entry with
  | some e => if e.identity == current then some e.value else none
  | none => none

/-- A cache hit guarantees the exact same vault user and revision. -/
theorem cached_key_hit_matches_identity {α : Type}
    (e : CachedKey α) (cur : KeyIdentity) (v : α)
    (hHit : lookupKey (some e) cur = some v) :
    e.identity = cur ∧ e.value = v := by
  unfold lookupKey at hHit
  by_cases hEq : e.identity = cur
  · simp [hEq] at hHit
    exact ⟨hEq, hHit⟩
  · simp [hEq] at hHit

/-- Changing the vault revision strictly invalidates the previous derived key. -/
theorem revision_bump_invalidates_cached_key {α : Type}
    (e : CachedKey α) (cur : KeyIdentity)
    (hBump : e.identity.revision < cur.revision) :
    lookupKey (some e) cur = none := by
  unfold lookupKey
  have hNe : e.identity ≠ cur := by
    intro hEq
    rw [hEq] at hBump
    exact Nat.lt_irrefl _ hBump
  simp [hNe]

/-- Changing the vault user strictly invalidates the previous derived key. -/
theorem user_switch_invalidates_cached_key {α : Type}
    (e : CachedKey α) (cur : KeyIdentity)
    (hDiff : e.identity.user ≠ cur.user) :
    lookupKey (some e) cur = none := by
  unfold lookupKey
  have hNe : e.identity ≠ cur := by
    intro hEq
    rw [hEq] at hDiff
    exact hDiff rfl
  simp [hNe]

/-- Post-state of `records.update(id, () => newVal)` under a marker guard. -/
def updateDiscardPrev {α : Type} (store : Nat → Option α) (id : Nat) (newVal : α)
    (markerOk : Bool) : Option (Nat → Option α) :=
  if markerOk then
    let _ := store id
    some (fun k => if k = id then some newVal else store k)
  else none

/-- Post-state of single-transaction marker-guarded `put(id, newVal)`. -/
def markerGuardedPut {α : Type} (store : Nat → Option α) (id : Nat) (newVal : α)
    (markerOk : Bool) : Option (Nat → Option α) :=
  if markerOk then some (fun k => if k = id then some newVal else store k)
  else none

/-- Replacing `records.update(id, () => entry)` with marker-guarded `put` yields
    the exact same store state while removing the discarded read and decrypt. -/
theorem put_cached_overwrite_equivalent {α : Type}
    (store : Nat → Option α) (id : Nat) (newVal : α) (markerOk : Bool) :
    markerGuardedPut store id newVal markerOk = updateDiscardPrev store id newVal markerOk := rfl

/-- Storage read call count for `DiaryWriter` `hint`: five individual reads
    versus one batched `storage.get([...])` call. -/
def hintStorageCalls (batched : Bool) : Nat :=
  if batched then 1 else 5

theorem hint_batch_reduces_storage_calls :
    hintStorageCalls true = 1 ∧
    hintStorageCalls false = 5 ∧
    hintStorageCalls true < hintStorageCalls false := by
  decide

/-- Local persistence steps for a single Drive save (excluding unrelated draft work):
    - Baseline: `putCached` (1R + 1W + 2 AES) + unread `local-mirror` (1R + 1W + 2 AES)
    - Fast path: marker-guarded `putCached` (0R + 1W + 1 AES) only. -/
structure LocalPersistCost where
  readTx : Nat
  writeTx : Nat
  aesOps : Nat
  deriving DecidableEq, Repr

def totalPersistOps (c : LocalPersistCost) : Nat :=
  c.readTx + c.writeTx + c.aesOps

def baselinePersist : LocalPersistCost := { readTx := 2, writeTx := 2, aesOps := 4 }
def fastPersist : LocalPersistCost := { readTx := 0, writeTx := 1, aesOps := 1 }

theorem local_persist_ops_reduced :
    totalPersistOps baselinePersist = 8 ∧
    totalPersistOps fastPersist = 2 ∧
    totalPersistOps fastPersist < totalPersistOps baselinePersist := by
  decide

/-- Single-transaction insert for fresh queue UUIDs: succeeds iff the key is absent. -/
def insertIfAbsent {α : Type} (store : Nat → Option α) (id : Nat) (val : α) :
    Option (Nat → Option α) :=
  match store id with
  | none => some (fun k => if k = id then some val else store k)
  | some _ => none

theorem insertIfAbsent_never_overwrites {α : Type}
    (store : Nat → Option α) (id : Nat) (existing val : α)
    (hPresent : store id = some existing) :
    insertIfAbsent store id val = none := by
  simp [insertIfAbsent, hPresent]

theorem insertIfAbsent_sets_absent_key {α : Type}
    (store : Nat → Option α) (id : Nat) (val : α)
    (hAbsent : store id = none) :
    ∃ next, insertIfAbsent store id val = some next ∧ next id = some val := by
  refine ⟨fun k => if k = id then some val else store k, ?_, ?_⟩
  · simp [insertIfAbsent, hAbsent]
  · simp

theorem insertIfAbsent_preserves_other_keys {α : Type}
    (store next : Nat → Option α) (id other : Nat) (val : α)
    (hNe : other ≠ id)
    (hIns : insertIfAbsent store id val = some next) :
    next other = store other := by
  unfold insertIfAbsent at hIns
  cases h : store id with
  | some _ => simp [h] at hIns
  | none =>
    simp [h] at hIns
    rw [← hIns]
    simp [hNe]

/-- Decoupling Drive body `keepalive` from `controlKeepalive` preserves
    tab-close Drive durability while restoring `warmIds` and WS `stage` on
    foreground saves. -/
structure CreateKeepaliveFlags where
  driveKeepalive : Bool
  controlKeepalive : Bool
  warmIdsEnabled : Bool
  deriving DecidableEq, Repr

def resolveCreateFlags (explicitKeepalive : Bool) (hasExplicitControl : Bool) (controlVal : Bool) :
    CreateKeepaliveFlags :=
  let control := if hasExplicitControl then controlVal else explicitKeepalive
  { driveKeepalive := explicitKeepalive
    controlKeepalive := control
    warmIdsEnabled := !control }

def coldPoolExtraRtts (poolWarm : Bool) (f : CreateKeepaliveFlags) : Nat :=
  if !poolWarm && !f.warmIdsEnabled then 1 else 0

def stageUsesWs (wsOpen : Bool) (f : CreateKeepaliveFlags) : Bool :=
  wsOpen && !f.controlKeepalive

theorem foreground_split_preserves_drive_keepalive :
    (resolveCreateFlags true true false).driveKeepalive = true := rfl

theorem foreground_split_eliminates_cold_pool_rtt :
    coldPoolExtraRtts false (resolveCreateFlags true true false) = 0 ∧
    coldPoolExtraRtts false (resolveCreateFlags true false false) = 1 := by
  decide

theorem foreground_split_routes_stage_over_ws :
    stageUsesWs true (resolveCreateFlags true true false) = true := rfl

theorem pagehide_keeps_control_keepalive_and_skips_warmIds :
    let f := resolveCreateFlags true true true
    f.driveKeepalive = true ∧ f.controlKeepalive = true ∧ f.warmIdsEnabled = false := by
  decide

theorem omitted_control_defaults_to_keepalive (k : Bool) :
    (resolveCreateFlags k false false).controlKeepalive = k := rfl

/-- Overlapping `putDraft` with non-Drive WS `acquire`:
    both must complete before any Drive request is dispatched. -/
structure OverlapSchedule where
  tDraftDone : Nat
  tAcquireDone : Nat
  tDriveDispatch : Nat
  deriving DecidableEq, Repr

def serialDraftAcquire (d a : Nat) : OverlapSchedule :=
  { tDraftDone := d, tAcquireDone := d + a, tDriveDispatch := d + a }

def parallelDraftAcquire (d a : Nat) : OverlapSchedule :=
  { tDraftDone := d, tAcquireDone := a, tDriveDispatch := max d a }

theorem parallel_draft_acquire_preserves_draft_before_drive (d a : Nat) :
    (parallelDraftAcquire d a).tDraftDone ≤ (parallelDraftAcquire d a).tDriveDispatch := by
  simp [parallelDraftAcquire]
  exact Nat.le_max_left d a

theorem parallel_draft_acquire_preserves_lease_before_drive (d a : Nat) :
    (parallelDraftAcquire d a).tAcquireDone ≤ (parallelDraftAcquire d a).tDriveDispatch := by
  simp [parallelDraftAcquire]
  exact Nat.le_max_right d a

theorem parallel_draft_acquire_savings (d a : Nat) :
    (parallelDraftAcquire d a).tDriveDispatch + min d a =
    (serialDraftAcquire d a).tDriveDispatch := by
  simp [parallelDraftAcquire, serialDraftAcquire]
  omega

/-- Soundness of `DiaryWriter.liveLockUpperBound`. -/
structure LockBoundState where
  actual : Nat
  bound : Option Nat
  deriving DecidableEq, Repr

def boundSound (s : LockBoundState) : Prop :=
  ∀ b, s.bound = some b → s.actual ≤ b

def shouldScanLocks (bound : Option Nat) (limit : Nat) : Bool :=
  match bound with
  | none => true
  | some b => b >= limit

theorem skip_scan_preserves_limit {s : LockBoundState} {b limit : Nat}
    (hSound : boundSound s)
    (hBound : s.bound = some b)
    (hSkip : shouldScanLocks s.bound limit = false) :
    s.actual < limit := by
  have hLe : s.actual ≤ b := hSound b hBound
  simp [shouldScanLocks, hBound] at hSkip
  omega

theorem add_lock_preserves_bound_sound {s : LockBoundState} (hSound : boundSound s) :
    boundSound { actual := s.actual + 1, bound := s.bound.map (· + 1) } := by
  intro b hb
  cases h : s.bound with
  | none => simp [h] at hb
  | some b0 =>
    dsimp only at hb ⊢
    simp [h] at hb
    have hLe : s.actual ≤ b0 := hSound b0 h
    omega

theorem remove_lock_preserves_bound_sound {s : LockBoundState} (hSound : boundSound s) :
    boundSound { actual := s.actual - 1, bound := s.bound.map (· - 1) } := by
  intro b hb
  cases h : s.bound with
  | none => simp [h] at hb
  | some b0 =>
    dsimp only at hb ⊢
    simp [h] at hb
    have hLe : s.actual ≤ b0 := hSound b0 h
    omega

theorem scan_sets_exact_bound (actual : Nat) :
    boundSound { actual := actual, bound := some actual } := by
  intro b hb
  dsimp only at hb ⊢
  simp at hb
  omega

/-- Incremental draft event update matches full-map projection for the same date. -/
def upsertFlag (m : Nat → Bool) (date : Nat) (flag : Bool) (d : Nat) : Bool :=
  if d = date then flag else m d

theorem incremental_put_matches_projection (m : Nat → Bool) (date : Nat) (flag : Bool) :
    upsertFlag m date flag date = flag := by
  simp [upsertFlag]

theorem incremental_put_preserves_other_dates (m : Nat → Bool) (date other : Nat) (flag : Bool)
    (hNe : other ≠ date) :
    upsertFlag m date flag other = m other := by
  simp [upsertFlag, hNe]

end SaveFastPath
