import Std

namespace DiarySafety

namespace Deletion

-- A writer is scoped to one opaque diary-entry key. IDs model fresh leases.
structure Writer where
  generation : Nat
  lease : Nat
  active : Bool
  pending : Option Nat

def keep (s : Writer) : Writer :=
  { s with generation := s.generation + 1, active := false, pending := none }

inductive Step : Writer → Writer → Prop
  | acquire (s) : Step s { s with lease := s.lease + 1, active := true }
  | stage (s) (record) : Step s { s with pending := some record }
  | release (s) : Step s { s with active := false }
  | finish (s) : Step s { s with active := false, pending := none }
  | keep (s) (record) (h : s.pending = some record) : Step s (keep s)

inductive Later : Writer → Writer → Prop
  | now (s) : Later s s
  | step : Later start s → Step s next → Later start next

def mayDispatch (s : Writer) (queued observed lease : Nat) : Prop :=
  queued = observed ∧ s.active = true ∧ s.lease = lease

theorem generation_monotone (h : Later s t) : s.generation ≤ t.generation := by
  induction h with
  | now => exact Nat.le_refl _
  | step _ step ih =>
    cases step <;> simp_all [keep] <;> omega

theorem active_lease_after_keep_is_new (h : Later (keep s) t) :
    s.lease ≤ t.lease ∧ (t.active = true → s.lease < t.lease) := by
  induction h with
  | now => simp [keep]
  | step _ step ih =>
    cases step <;> simp_all [keep] <;> omega

-- A queue can take a new lease and observe the new generation, or retain a
-- snapshot from an earlier lease. In the latter case a new stage must fail.
theorem pre_keep_queue_cannot_dispatch (h : Later (keep s) t)
    (old : queued ≤ s.generation)
    (snapshot : observed = t.generation ∨ lease ≤ s.lease) :
    ¬mayDispatch t queued observed lease := by
  rintro ⟨same, active, ticket⟩
  rcases snapshot with fresh | stale
  · have clock := generation_monotone h
    simp only [keep] at clock
    omega
  · have newer := (active_lease_after_keep_is_new h).2 active
    omega

theorem new_queue_may_dispatch (active : s.active = true) :
    mayDispatch s s.generation s.generation s.lease := ⟨rfl, active, rfl⟩

theorem keep_clears_record_and_advances_clock (s : Writer) :
    (keep s).pending = none ∧ (keep s).generation = s.generation + 1 := ⟨rfl, rfl⟩

-- Time since sending Stage is an upper bound on time since the server renewed it.
theorem acknowledged_stage_is_still_live (sent renewed dispatch duration : Nat)
    (order : sent ≤ renewed) (withinClientWindow : dispatch < sent + duration) :
    dispatch < renewed + duration := by
  omega

end Deletion

namespace Highlight

-- JavaScript supplies the Unicode decompositions. The model checks occurrence
-- lookup once the source and output decompositions have equal per-character
-- counts, as they do when they differ only by canonical reordering.
def origins (part : Char) (source : List (Char × Nat)) : List Nat :=
  (source.filter (fun item ↦ item.1 == part)).map Prod.snd

def origin (source : List (Char × Nat)) (before : List Char) (part : Char) :
    Option Nat :=
  (origins part source)[before.count part]?

theorem count_lookup_exists (before after : List Char) (part : Char)
    (counts : (origins part source).length = (before ++ part :: after).count part) :
    ∃ index, origin source before part = some index := by
  have available : before.count part < (origins part source).length := by
    rw [counts, List.count_append, List.count_cons_self]
    omega
  exact ⟨(origins part source)[before.count part], List.getElem?_eq_getElem available⟩

theorem lookup_exists_after_reordering (before after : List Char) (part : Char)
    (reordered : (source.map Prod.fst).Perm (before ++ part :: after)) :
    ∃ index, origin source before part = some index := by
  apply count_lookup_exists before after part
  rw [← reordered.count_eq part, List.count_eq_length_filter, List.filter_map]
  simp [origins, Function.comp_def]

-- Adding another occurrence of the same part advances its queue cursor.
theorem next_occurrence_consumes_new_slot (before middle : List Char) (part : Char) :
    before.count part < (before ++ part :: middle).count part := by
  rw [List.count_append, List.count_cons_self]
  omega

abbrev Span := Nat × Nat

def join (a b : Span) : Span := (min a.1 b.1, max a.2 b.2)

def covers (outer inner : Span) : Prop := outer.1 ≤ inner.1 ∧ inner.2 ≤ outer.2

theorem covers_trans (ab : covers a b) (bc : covers b c) : covers a c :=
  ⟨Nat.le_trans ab.1 bc.1, Nat.le_trans bc.2 ab.2⟩

theorem join_covers_left (a b : Span) : covers (join a b) a := by
  simp [covers, join, Nat.min_le_left, Nat.le_max_left]

theorem join_covers_right (a b : Span) : covers (join a b) b := by
  simp [covers, join, Nat.min_le_right, Nat.le_max_right]

theorem join_minimal (a b outer : Span) (ha : covers outer a) (hb : covers outer b) :
    covers outer (join a b) := by
  exact ⟨Nat.le_min.mpr ⟨ha.1, hb.1⟩, Nat.max_le.mpr ⟨ha.2, hb.2⟩⟩

def span (seed : Span) (rest : List Span) : Span := rest.foldl join seed

theorem fold_covers_all (seed : Span) (rest : List Span) (item : Span)
    (h : item ∈ seed :: rest) : covers (span seed rest) item := by
  induction rest generalizing seed item with
  | nil =>
    simp at h
    subst item
    exact ⟨Nat.le_refl _, Nat.le_refl _⟩
  | cons head tail ih =>
    change covers (span (join seed head) tail) item
    simp only [List.mem_cons] at h
    obtain rfl | rfl | h := h
    · exact covers_trans (ih _ _ (List.mem_cons_self ..)) (join_covers_left ..)
    · exact covers_trans (ih _ _ (List.mem_cons_self ..)) (join_covers_right ..)
    · exact ih _ _ (List.mem_cons_of_mem _ h)

theorem fold_is_smallest (seed : Span) (rest : List Span) (outer : Span)
    (all : ∀ item ∈ seed :: rest, covers outer item) : covers outer (span seed rest) := by
  induction rest generalizing seed with
  | nil => exact all seed (List.mem_cons_self ..)
  | cons head tail ih =>
    apply ih (join seed head)
    intro item h
    simp only [List.mem_cons] at h
    rcases h with rfl | h
    · exact join_minimal _ _ _ (all seed (by simp)) (all head (by simp))
    · exact all item (by simp [h])

theorem span_in_bounds (length : Nat) (seed : Span) (rest : List Span)
    (nonempty : seed.1 < seed.2)
    (bounded : ∀ item ∈ seed :: rest, covers (0, length) item) :
    (span seed rest).1 < (span seed rest).2 ∧ (span seed rest).2 ≤ length := by
  have containsSeed := fold_covers_all seed rest seed (List.mem_cons_self ..)
  have fits := fold_is_smallest seed rest (0, length) bounded
  exact ⟨Nat.lt_of_le_of_lt containsSeed.1 (Nat.lt_of_lt_of_le nonempty containsSeed.2), fits.2⟩

-- "ﬁa" + U+0315 + U+0300 + "xyz" expands and reorders before matching "xy".
def reorderedSource : List (Char × Nat) :=
  [('f', 0), ('i', 0), ('a', 1), ('\u0315', 2), ('\u0300', 3), ('x', 4), ('y', 5), ('z', 6)]

theorem reordered_bigram_has_original_offsets :
    origin reorderedSource ['f', 'i', 'a', '\u0300', '\u0315'] 'x' = some 4 ∧
      origin reorderedSource ['f', 'i', 'a', '\u0300', '\u0315', 'x'] 'y' = some 5 ∧
      span (4, 5) [(5, 6)] = (4, 6) := by
  decide

end Highlight

namespace Related

/-- Dates are ordered day numbers. With no index, known accepts every date. -/
def eligible (today selected : Nat) (known : Nat → Bool) (day : Nat) : Bool :=
  decide (day < today ∧ day ≠ selected) && known day

/-- Prefer ranked matches, falling back to at most three anniversaries. -/
def suggestions (keep : Nat → Bool) (ranked anniversaries : List Nat) : List Nat :=
  let hits := ranked.filter keep
  if hits = [] then (anniversaries.filter keep).take 3 else hits

/-- Both sources exclude the selected day, today, future days and removed entries. -/
theorem displayed_valid {today selected day : Nat} {known : Nat → Bool}
    {ranked anniversaries : List Nat}
    (h : day ∈ suggestions (eligible today selected known) ranked anniversaries) :
    day < today ∧ day ≠ selected ∧ known day = true := by
  unfold suggestions at h
  dsimp only at h
  split at h
  · have kept := (List.mem_filter.mp (List.mem_of_mem_take h)).2
    simpa [eligible, and_assoc] using kept
  · simpa [eligible, and_assoc] using (List.mem_filter.mp h).2

/-- Scaled MMR on exact rational similarities. -/
def mmr (relevance overlap : Rat) : Rat := 4 * relevance - overlap

/-- A winner can give up at most a quarter point of relevance to gain diversity. -/
theorem relevance_bound {r s x y : Rat} (hx : 0 ≤ x) (hy : y ≤ 1)
    (wins : mmr r x ≥ mmr s y) : s - r ≤ 1 / 4 := by
  unfold mmr at wins
  grind

/-- A larger cached maximum overlap cannot improve a candidate's score. -/
theorem overlap_penalty (r x y : Rat) (h : x ≤ y) : mmr r y ≤ mmr r x := by
  unfold mmr
  grind

end Related

namespace DirectWrite

/-- Client-side lease timing guard deciding whether an update may use 1-RTT direct PATCH. -/
def canDirectPatch (acquireSent dispatch leaseDuration safetyMargin minTimeout : Nat)
    (directFinish : Bool) : Bool :=
  directFinish && decide (dispatch - acquireSent + safetyMargin + minTimeout ≤ leaseDuration)

/-- Bounded timeout applied to a direct media PATCH request. -/
def directPatchBudget (acquireSent dispatch leaseDuration safetyMargin maxTimeout : Nat) : Nat :=
  min maxTimeout (leaseDuration - safetyMargin - (dispatch - acquireSent))

/--
When `acquire` was sent at `acquireSent`, granted at `serverGranted ≥ acquireSent`, and the
direct-PATCH guard passes at `dispatch`, any request completing or aborting within
`directPatchBudget` finishes with at least `safetyMargin` left in the server lease.
-/
theorem direct_patch_finishes_within_lease
    (acquireSent serverGranted dispatch endTime leaseDuration safetyMargin minTimeout
      maxTimeout : Nat)
    (hCausal : acquireSent ≤ serverGranted)
    (hDispatch : acquireSent ≤ dispatch)
    (hGuard : canDirectPatch acquireSent dispatch leaseDuration safetyMargin minTimeout true = true)
    (hBounded : endTime ≤
      dispatch + directPatchBudget acquireSent dispatch leaseDuration safetyMargin maxTimeout) :
    endTime + safetyMargin ≤ serverGranted + leaseDuration := by
  simp only [canDirectPatch, Bool.true_and, decide_eq_true_eq] at hGuard
  simp only [directPatchBudget] at hBounded
  omega

/--
If a competing writer cannot acquire until the server lease expires
(`serverGranted + leaseDuration ≤ otherAcquire`), any direct PATCH bounded by
`directPatchBudget` finishes strictly before `otherAcquire` when `safetyMargin > 0`.
-/
theorem direct_patch_precedes_next_writer
    (acquireSent serverGranted dispatch endTime otherAcquire leaseDuration safetyMargin minTimeout
      maxTimeout : Nat)
    (hCausal : acquireSent ≤ serverGranted)
    (hDispatch : acquireSent ≤ dispatch)
    (hMargin : 0 < safetyMargin)
    (hNext : serverGranted + leaseDuration ≤ otherAcquire)
    (hGuard : canDirectPatch acquireSent dispatch leaseDuration safetyMargin minTimeout true = true)
    (hBounded : endTime ≤
      dispatch + directPatchBudget acquireSent dispatch leaseDuration safetyMargin maxTimeout) :
    endTime < otherAcquire := by
  have h := direct_patch_finishes_within_lease acquireSent serverGranted dispatch endTime
    leaseDuration safetyMargin minTimeout maxTimeout hCausal hDispatch hGuard hBounded
  omega

/--
Once the server lease may have expired (`serverGranted + leaseDuration ≤ dispatch`),
`canDirectPatch` must reject (for positive `safetyMargin + minTimeout`), forcing fallback
to the fenced `stage` + resumable upload path.
-/
theorem expired_lease_forces_staged_fallback
    (acquireSent serverGranted dispatch leaseDuration safetyMargin minTimeout : Nat)
    (directFinish : Bool)
    (hCausal : acquireSent ≤ serverGranted)
    (hExpired : serverGranted + leaseDuration ≤ dispatch)
    (hMargin : 0 < safetyMargin + minTimeout) :
    canDirectPatch acquireSent dispatch leaseDuration safetyMargin minTimeout directFinish =
      false := by
  cases directFinish
  · rfl
  · simp only [canDirectPatch, Bool.true_and, decide_eq_false_iff_not]
    omega

/--
Against an older Durable Object (`directFinish = false`), the client never chooses
unstaged direct PATCH, preserving backward-compatible rolling deploys.
-/
theorem legacy_do_never_uses_direct_patch
    (acquireSent dispatch leaseDuration safetyMargin minTimeout : Nat) :
    canDirectPatch acquireSent dispatch leaseDuration safetyMargin minTimeout false = false := rfl

/-- Coordinator state modeling atomic folder pointers and active write leases. -/
structure CoordState where
  folderId : Nat
  activeLeases : List Nat
  nextLease : Nat
  deriving DecidableEq, Repr

/-- Transitions serialized by `DiaryWriter.serialize`. -/
inductive CoordStep : CoordState → CoordState → Prop where
  | acquire (s : CoordState) :
      CoordStep s
        { s with activeLeases := s.nextLease :: s.activeLeases, nextLease := s.nextLease + 1 }
  | release (s : CoordState) (l : Nat) :
      CoordStep s { s with activeLeases := s.activeLeases.filter (· ≠ l) }
  | swapPointer (s : CoordState) (newFolder : Nat) (hEmpty : s.activeLeases = []) :
      CoordStep s { s with folderId := newFolder }

/-- Reflexive-transitive transitions while `lease` remains active. -/
inductive WhileLocked (lease : Nat) : CoordState → CoordState → Prop where
  | refl (s : CoordState) (hIn : lease ∈ s.activeLeases) : WhileLocked lease s s
  | step {s₁ s₂ s₃ : CoordState} :
      CoordStep s₁ s₂ →
      lease ∈ s₁.activeLeases →
      lease ∈ s₂.activeLeases →
      WhileLocked lease s₂ s₃ →
      WhileLocked lease s₁ s₃

/--
Because `acquire` returns `folderId` atomically while inserting `lease` into `activeLeases`,
and `swapPointer` requires `activeLeases = []`, the coordinator's `folderId` cannot change
while `lease` remains active.
-/
theorem acquired_folder_stable_while_locked {lease : Nat} {s t : CoordState}
    (h : WhileLocked lease s t) :
    t.folderId = s.folderId := by
  induction h with
  | refl => rfl
  | step hStep hIn₁ _ _ ih =>
    cases hStep with
    | acquire => exact ih
    | release => exact ih
    | swapPointer _ hEmpty =>
      simp [hEmpty] at hIn₁

/--
A create operation checks `folderValid` (not trashed in Drive) before `begin`.
Combined with `acquired_folder_stable_while_locked`, creates always target the live current folder.
-/
def mayCreate (acquiredFolder currentFolder : Nat) (folderValid : Bool) : Prop :=
  acquiredFolder = currentFolder ∧ folderValid = true

theorem verified_create_targets_live_current_folder
    {lease : Nat} {s t : CoordState} {folderValid : Bool}
    (hLocked : WhileLocked lease s t)
    (hValid : folderValid = true) :
    mayCreate s.folderId t.folderId folderValid := by
  exact ⟨(acquired_folder_stable_while_locked hLocked).symm, hValid⟩

/--
Under bounded client clock skew and server commit lag (`clockSkew + commitLag < safetyMargin`),
a direct PATCH bounded by `directPatchBudget` commits strictly before the server lease expires.
-/
theorem direct_patch_finishes_within_lease_with_lag
    (acquireSent serverGranted dispatch endTime clockSkew commitLag leaseDuration safetyMargin
      minTimeout maxTimeout : Nat)
    (hCausal : acquireSent ≤ serverGranted)
    (hDispatch : acquireSent ≤ dispatch)
    (hGuard : canDirectPatch acquireSent dispatch leaseDuration safetyMargin minTimeout true = true)
    (hBounded : endTime ≤
      dispatch + directPatchBudget acquireSent dispatch leaseDuration safetyMargin maxTimeout)
    (hLag : clockSkew + commitLag < safetyMargin) :
    endTime + clockSkew + commitLag < serverGranted + leaseDuration := by
  have h := direct_patch_finishes_within_lease acquireSent serverGranted dispatch endTime
    leaseDuration safetyMargin minTimeout maxTimeout hCausal hDispatch hGuard hBounded
  omega

/-- Combined Drive + DO state for epoch-fenced speculative GETs. -/
structure EpochState where
  folderEpoch : Nat
  entryEpoch : Nat
  lockActive : Bool
  driveWrites : Nat
  deriving DecidableEq, Repr

/-- Effective write epoch exposed on quiescent `hint` and `acquire` replies. -/
def effectiveEpoch (s : EpochState) : Nat :=
  s.folderEpoch + s.entryEpoch

/-- `hint` returns `some (effectiveEpoch s)` only when no write lock or pending work is active. -/
def hintEpoch (s : EpochState) : Option Nat :=
  if s.lockActive then none else some (effectiveEpoch s)

/-- Transitions of the epoch-fenced write protocol. -/
inductive EpochStep : EpochState → EpochState → Prop where
  | acquire (s : EpochState) (hFree : s.lockActive = false) :
      EpochStep s { s with entryEpoch := s.entryEpoch + 1, lockActive := true }
  | driveCommit (s : EpochState) (hLocked : s.lockActive = true) :
      EpochStep s { s with driveWrites := s.driveWrites + 1 }
  | finishOrRelease (s : EpochState) (hLocked : s.lockActive = true) :
      EpochStep s { s with lockActive := false }
  | swapPointer (s : EpochState) (hFree : s.lockActive = false) :
      EpochStep s { s with folderEpoch := s.folderEpoch + 1 }

/-- Reflexive-transitive closure of `EpochStep`. -/
inductive EpochLater : EpochState → EpochState → Prop where
  | now (s : EpochState) : EpochLater s s
  | step {s₁ s₂ s₃ : EpochState} : EpochLater s₁ s₂ → EpochStep s₂ s₃ → EpochLater s₁ s₃

theorem effectiveEpoch_monotone {s t : EpochState} (h : EpochLater s t) :
    effectiveEpoch s ≤ effectiveEpoch t := by
  induction h with
  | now => exact Nat.le_refl _
  | step _ hStep ih =>
    cases hStep <;> simp only [effectiveEpoch] at * <;> omega

theorem swapPointer_strictly_advances_epoch {s t u : EpochState}
    (hFree : s.lockActive = false)
    (hSwap : t = { s with folderEpoch := s.folderEpoch + 1 })
    (hLater : EpochLater t u) :
    effectiveEpoch s < effectiveEpoch u := by
  have hMono := effectiveEpoch_monotone hLater
  subst hSwap
  simp only [effectiveEpoch] at *
  omega

theorem hint_during_active_lock_omits_epoch (s : EpochState) (hLocked : s.lockActive = true) :
    hintEpoch s = none := by
  simp [hintEpoch, hLocked]

/--
Every `driveCommit` transition requires `lockActive = true` and leaves `driveWrites` incremented,
so if `hint` returned `some k` at `s₀` (forcing `s₀.lockActive = false`) and a `driveCommit`
occurred before a subsequent `acquire` at `s₂`, then `effectiveEpoch s₀ < effectiveEpoch s₂`.
Hence `acquire` at `s₂` cannot see `prevEpoch = k` and must reject the stale speculative GET.
-/
theorem speculative_get_fenced_against_concurrent_write
    {s₀ s₁ s₂ : EpochState} {k : Nat}
    (hHint : hintEpoch s₀ = some k)
    (hBefore : EpochLater s₀ s₁)
    (hCommit : EpochStep s₁ { s₁ with driveWrites := s₁.driveWrites + 1 })
    (hAfter : EpochLater { s₁ with driveWrites := s₁.driveWrites + 1 } s₂)
    (hAcquire : s₂.lockActive = false) :
    k < effectiveEpoch s₂ := by
  have hFree₀ : s₀.lockActive = false := by
    cases hLock : s₀.lockActive <;> simp [hintEpoch, hLock] at hHint
    rfl
  have hk : k = effectiveEpoch s₀ := by
    simp [hintEpoch, hFree₀] at hHint
    exact hHint.symm
  have hLocked₁ : s₁.lockActive = true := by
    cases hCommit <;> simp_all
  have hStrict : effectiveEpoch s₀ < effectiveEpoch s₁ := by
    clear hCommit hAfter hAcquire hHint hk
    induction hBefore with
    | now => simp [hFree₀] at hLocked₁
    | step hPrefix hStep ih =>
      cases hStep with
      | acquire s hF =>
        have hMono := effectiveEpoch_monotone hPrefix
        simp only [effectiveEpoch] at *
        omega
      | driveCommit s hL => exact ih hL
      | finishOrRelease => simp at hLocked₁
      | swapPointer s hF => simp at hLocked₁
  have hAfterMono : effectiveEpoch s₁ ≤ effectiveEpoch s₂ := by
    have hM := effectiveEpoch_monotone hAfter
    simp only [effectiveEpoch] at hM ⊢
    exact hM
  omega

end DirectWrite

namespace LocalEntry

-- A normal save reads the disk inside the lock. Equal content is a no-op.
def save (disk base : Option Nat) (sameContent : Bool) (next : Nat) : Option Nat :=
  if disk = base then some next else if sameContent then disk else none

theorem stale_writer_rejected (old first second : Nat) (changed : first ≠ old) :
    save (save (some old) (some old) false first) (some old) false second = none := by
  simp [save, changed]

theorem deleted_entry_stays_deleted (old next : Nat) :
    save none (some old) false next = none := by
  rfl

def delete (txt md : Option Nat) (expected : Nat) : Option Nat × Option Nat :=
  match txt, md with
  | some v, none | none, some v => if v = expected then (none, none) else (txt, md)
  | _, _ => (txt, md)

theorem duplicate_preserved (txt md expected : Nat) :
    delete (some txt) (some md) expected = (some txt, some md) := by
  rfl

def evict (readSucceeded present current : Bool) := readSucceeded && !present && current

theorem present_entry_retained (ok current : Bool) : evict ok true current = false := by
  simp [evict]

def readable (bytes : Nat) := decide (bytes ≤ 5 * 1024 * 1024)

theorem accepted_size_readable (bytes : Nat) (accepted : ¬ bytes > 5 * 1024 * 1024) :
    readable bytes = true := by
  exact decide_eq_true (Nat.le_of_not_gt accepted)

-- An import uses the snapshot version and the same non-forced save as an edit.
theorem stale_import_cannot_replace (old current next : Nat) (changed : current ≠ old)
    (equalContent : Bool) :
    save (some current) (some old) equalContent next ∈ [none, some current] := by
  cases equalContent <;> simp [save, changed]

-- A staged edit can commit only against the snapshot taken at the start of the write.
def beforeClose (readVersion latest next : Nat) : Nat :=
  if latest = readVersion then next else latest

theorem concurrent_edit_retained (old latest next : Nat) (changed : latest ≠ old) :
    beforeClose old latest next = latest := by
  simp [beforeClose, changed]

end LocalEntry

namespace FolderSession

def canLeave (dirty saving : Bool) := !dirty && !saving

theorem pending_blocks_exit (dirty saving : Bool) (pending : dirty || saving) :
    canLeave dirty saving = false := by
  cases dirty <;> cases saving <;> simp_all [canLeave]

-- The key increments on a handle change, even for identical display names.
def retained (key current : Nat) (body : Option String) :=
  if current = key then body else none

theorem switch_clears_editor (key : Nat) (body : Option String) :
    retained key (key + 1) body = none := by
  simp [retained]

-- Each successful read must still belong to the original session before export.
def exportOk (start : Nat) (observations : List Nat) : Bool :=
  observations.all (fun session ↦ session == start)

theorem successful_export_is_scoped (start : Nat) (observations : List Nat)
    (ok : exportOk start observations = true) :
    ∀ session ∈ observations, session = start := by
  simpa [exportOk, List.all_eq_true] using ok

end FolderSession

namespace LocalFolder

namespace MetadataSafety

inductive MetaDisk where
  | absent
  | valid (v : Nat)
  | corrupt
  deriving DecidableEq, Repr

def writeMeta (disk : MetaDisk) (allowOverwriteCorrupt : Bool) (next : Nat) : Option MetaDisk :=
  match disk with
  | .corrupt => if allowOverwriteCorrupt then some (.valid next) else none
  | _ => some (.valid next)

theorem corrupt_metadata_never_silently_overwritten (next : Nat) :
    writeMeta .corrupt false next = none := by
  rfl

structure PrefState where
  theme : Nat
  font : Nat
  deriving DecidableEq, Repr

def applyEdit (s : PrefState) (themeEdit fontEdit : Option Nat) : PrefState :=
  { theme := themeEdit.getD s.theme, font := fontEdit.getD s.font }

theorem disjoint_pref_edits_preserved (s : PrefState) (t f : Nat) :
    applyEdit (applyEdit s (some t) none) none (some f) = { theme := t, font := f } ∧
      applyEdit (applyEdit s none (some f)) (some t) none = { theme := t, font := f } := by
  simp [applyEdit]

end MetadataSafety

namespace IncrementalRefresh

structure FileSig where
  mtime : Nat
  size : Nat
  digest : Nat
  deriving DecidableEq, Repr

def needsReload (cached disk : FileSig) : Bool :=
  cached.mtime != disk.mtime || cached.size != disk.size || cached.digest != disk.digest

def refreshEntry (dirty : Bool) (cached disk : Option FileSig) : Option FileSig :=
  if dirty then cached else disk

theorem dirty_entry_not_clobbered (cached disk : Option FileSig) :
    refreshEntry true cached disk = cached := by
  rfl

theorem same_mtime_diff_content_detected (cached disk : FileSig)
    (hDiff : cached.size ≠ disk.size ∨ cached.digest ≠ disk.digest) :
    needsReload cached disk = true := by
  rcases hDiff with hSize | hDigest
  · simp [needsReload, hSize]
  · simp [needsReload, hDigest]

theorem unchanged_entry_skips_reload (sig : FileSig) :
    needsReload sig sig = false := by
  simp [needsReload]

theorem removed_clean_entry_evicted (cached : Option FileSig) :
    refreshEntry false cached none = none := by
  rfl

end IncrementalRefresh

namespace RecoveryLiveness

inductive FolderIssue where
  | ok
  | permission
  | notFound
  deriving DecidableEq, Repr

def canSave (issue : FolderIssue) (saving : Bool) : Bool :=
  issue == .ok && !saving

def canReconnect (issue : FolderIssue) : Bool :=
  issue == .permission

def canLeave (dirty saving : Bool) : Bool :=
  !dirty && !saving

def canRescueDraft (issue : FolderIssue) (dirty saving : Bool) : Bool :=
  issue == .notFound && dirty && !saving

theorem notFound_dirty_deadlocks_without_rescue :
    canSave .notFound false = false ∧
      canReconnect .notFound = false ∧
      canLeave true false = false := by
  decide

theorem progress_guaranteed_with_rescue (issue : FolderIssue) (dirty : Bool) :
    canSave issue false = true ∨
      canReconnect issue = true ∨
      canLeave dirty false = true ∨
      canRescueDraft issue dirty false = true := by
  cases issue <;> cases dirty <;> decide

end RecoveryLiveness

namespace LockScope

def lockKey (folder date : Nat) : Nat × Nat := (folder, date)

theorem distinct_folders_do_not_collide (f1 f2 d : Nat) (h : f1 ≠ f2) :
    lockKey f1 d ≠ lockKey f2 d := by
  intro hEq
  apply h
  exact congrArg Prod.fst hEq

end LockScope

end LocalFolder

end DiarySafety

#print axioms DiarySafety.Related.displayed_valid
#print axioms DiarySafety.Related.relevance_bound
#print axioms DiarySafety.Related.overlap_penalty

#print axioms DiarySafety.Deletion.pre_keep_queue_cannot_dispatch
#print axioms DiarySafety.Deletion.new_queue_may_dispatch
#print axioms DiarySafety.Deletion.acknowledged_stage_is_still_live
#print axioms DiarySafety.Highlight.lookup_exists_after_reordering
#print axioms DiarySafety.Highlight.next_occurrence_consumes_new_slot
#print axioms DiarySafety.Highlight.fold_covers_all
#print axioms DiarySafety.Highlight.fold_is_smallest
#print axioms DiarySafety.Highlight.span_in_bounds
#print axioms DiarySafety.Highlight.reordered_bigram_has_original_offsets
#print axioms DiarySafety.DirectWrite.direct_patch_finishes_within_lease
#print axioms DiarySafety.DirectWrite.direct_patch_precedes_next_writer
#print axioms DiarySafety.DirectWrite.expired_lease_forces_staged_fallback
#print axioms DiarySafety.DirectWrite.legacy_do_never_uses_direct_patch
#print axioms DiarySafety.DirectWrite.acquired_folder_stable_while_locked
#print axioms DiarySafety.DirectWrite.verified_create_targets_live_current_folder
#print axioms DiarySafety.DirectWrite.direct_patch_finishes_within_lease_with_lag
#print axioms DiarySafety.DirectWrite.effectiveEpoch_monotone
#print axioms DiarySafety.DirectWrite.swapPointer_strictly_advances_epoch
#print axioms DiarySafety.DirectWrite.hint_during_active_lock_omits_epoch
#print axioms DiarySafety.DirectWrite.speculative_get_fenced_against_concurrent_write
#print axioms DiarySafety.LocalEntry.stale_writer_rejected
#print axioms DiarySafety.LocalEntry.deleted_entry_stays_deleted
#print axioms DiarySafety.LocalEntry.duplicate_preserved
#print axioms DiarySafety.LocalEntry.present_entry_retained
#print axioms DiarySafety.LocalEntry.accepted_size_readable
#print axioms DiarySafety.LocalEntry.stale_import_cannot_replace
#print axioms DiarySafety.LocalEntry.concurrent_edit_retained
#print axioms DiarySafety.FolderSession.pending_blocks_exit
#print axioms DiarySafety.FolderSession.switch_clears_editor
#print axioms DiarySafety.FolderSession.successful_export_is_scoped
#print axioms DiarySafety.LocalFolder.MetadataSafety.corrupt_metadata_never_silently_overwritten
#print axioms DiarySafety.LocalFolder.MetadataSafety.disjoint_pref_edits_preserved
#print axioms DiarySafety.LocalFolder.IncrementalRefresh.dirty_entry_not_clobbered
#print axioms DiarySafety.LocalFolder.IncrementalRefresh.same_mtime_diff_content_detected
#print axioms DiarySafety.LocalFolder.IncrementalRefresh.unchanged_entry_skips_reload
#print axioms DiarySafety.LocalFolder.IncrementalRefresh.removed_clean_entry_evicted
#print axioms DiarySafety.LocalFolder.RecoveryLiveness.notFound_dirty_deadlocks_without_rescue
#print axioms DiarySafety.LocalFolder.RecoveryLiveness.progress_guaranteed_with_rescue
#print axioms DiarySafety.LocalFolder.LockScope.distinct_folders_do_not_collide
