namespace LazyTfIdf

/-- Abstract representation of TF-IDF index state.
    `compute` maps the current term table and document count to the derived
    vector snapshot. Theorems are polymorphic in `compute`, so they hold for
    any deterministic TF-IDF formula. -/
structure EagerState where
  termCount : Nat → Nat
  docCount : Nat
  vectors : Nat → Nat
  recomputes : Nat

structure LazyState where
  termCount : Nat → Nat
  docCount : Nat
  vectors : Nat → Nat
  dirty : Bool
  recomputes : Nat

def updateTerms (terms : Nat → Nat) (date weight : Nat) : Nat → Nat :=
  fun d => if d == date then weight else terms d

def eagerUpdate (compute : (Nat → Nat) → Nat → (Nat → Nat))
    (s : EagerState) (date weight : Nat) : EagerState :=
  let nextTerms := updateTerms s.termCount date weight
  let nextCount := s.docCount + 1
  { termCount := nextTerms
  , docCount := nextCount
  , vectors := compute nextTerms nextCount
  , recomputes := s.recomputes + 1 }

def lazyUpdate (s : LazyState) (date weight : Nat) : LazyState :=
  { termCount := updateTerms s.termCount date weight
  , docCount := s.docCount + 1
  , vectors := s.vectors
  , dirty := true
  , recomputes := s.recomputes }

def materialize (compute : (Nat → Nat) → Nat → (Nat → Nat))
    (s : LazyState) : LazyState :=
  if s.dirty then
    { s with
      vectors := compute s.termCount s.docCount
      dirty := false
      recomputes := s.recomputes + 1 }
  else
    s

def eagerApplyAll (compute : (Nat → Nat) → Nat → (Nat → Nat))
    (s : EagerState) : List (Nat × Nat) → EagerState
  | [] => s
  | (d, w) :: rest => eagerApplyAll compute (eagerUpdate compute s d w) rest

def lazyApplyAll (s : LazyState) : List (Nat × Nat) → LazyState
  | [] => s
  | (d, w) :: rest => lazyApplyAll (lazyUpdate s d w) rest

def stateAligned (compute : (Nat → Nat) → Nat → (Nat → Nat))
    (e : EagerState) (l : LazyState) : Prop :=
  e.termCount = l.termCount ∧
  e.docCount = l.docCount ∧
  e.vectors = compute e.termCount e.docCount ∧
  (l.dirty = false → l.vectors = compute l.termCount l.docCount)

/-- A single lazy update never calls `computeVectors`. -/
theorem lazy_update_zero_recomputes (s : LazyState) (date weight : Nat) :
    (lazyUpdate s date weight).recomputes = s.recomputes := by
  rfl

/-- Any batch of lazy updates performs zero vector recomputations before a read. -/
theorem lazy_apply_all_zero_recomputes (s : LazyState) (updates : List (Nat × Nat)) :
    (lazyApplyAll s updates).recomputes = s.recomputes := by
  induction updates generalizing s with
  | nil => rfl
  | cons u rest ih =>
    cases u with
    | mk d w =>
      simpa [lazyApplyAll, lazyUpdate] using ih (lazyUpdate s d w)

/-- Eagerly applying `n` updates always calls `computeVectors` exactly `n` times. -/
theorem eager_apply_all_recomputes
    (compute : (Nat → Nat) → Nat → (Nat → Nat))
    (s : EagerState) (updates : List (Nat × Nat)) :
    (eagerApplyAll compute s updates).recomputes = s.recomputes + updates.length := by
  induction updates generalizing s with
  | nil => simp [eagerApplyAll]
  | cons u rest ih =>
    cases u with
    | mk d w =>
      simp only [eagerApplyAll, eagerUpdate, List.length_cons]
      rw [ih]
      simp only []
      omega

/-- Reading after any batch of lazy updates triggers at most one recomputation. -/
theorem lazy_batch_at_most_one_recompute
    (compute : (Nat → Nat) → Nat → (Nat → Nat))
    (s : LazyState) (updates : List (Nat × Nat)) :
    (materialize compute (lazyApplyAll s updates)).recomputes ≤ s.recomputes + 1 := by
  have hz := lazy_apply_all_zero_recomputes s updates
  unfold materialize
  by_cases hd : (lazyApplyAll s updates).dirty = true
  · simp [hd, hz]
  · simp [hd, hz]

/-- Reading when `dirty = false` performs zero additional recomputations. -/
theorem clean_read_zero_recomputes
    (compute : (Nat → Nat) → Nat → (Nat → Nat))
    (s : LazyState) (hclean : s.dirty = false) :
    (materialize compute s).recomputes = s.recomputes := by
  simp [materialize, hclean]

/-- `stateAligned` is preserved across a single eager/lazy update pair. -/
theorem update_preserves_aligned
    (compute : (Nat → Nat) → Nat → (Nat → Nat))
    (e : EagerState) (l : LazyState) (date weight : Nat)
    (h : stateAligned compute e l) :
    stateAligned compute (eagerUpdate compute e date weight) (lazyUpdate l date weight) := by
  rcases h with ⟨ht, hc, _, _⟩
  refine ⟨?_, ?_, ?_, ?_⟩
  · simp [eagerUpdate, lazyUpdate, ht]
  · simp [eagerUpdate, lazyUpdate, hc]
  · simp [eagerUpdate]
  · simp [lazyUpdate]

/-- `stateAligned` is preserved across any sequence of updates. -/
theorem apply_all_preserves_aligned
    (compute : (Nat → Nat) → Nat → (Nat → Nat))
    (e : EagerState) (l : LazyState) (updates : List (Nat × Nat))
    (h : stateAligned compute e l) :
    stateAligned compute (eagerApplyAll compute e updates) (lazyApplyAll l updates) := by
  induction updates generalizing e l with
  | nil => exact h
  | cons u rest ih =>
    cases u with
    | mk d w =>
      exact ih _ _ (update_preserves_aligned compute e l d w h)

/-- Observational equivalence: after any sequence of updates, materializing
    the lazy index produces the exact same vectors as eager recomputation. -/
theorem lazy_eager_observational_equiv
    (compute : (Nat → Nat) → Nat → (Nat → Nat))
    (e : EagerState) (l : LazyState) (updates : List (Nat × Nat))
    (h : stateAligned compute e l) :
    let e' := eagerApplyAll compute e updates
    let l' := materialize compute (lazyApplyAll l updates)
    l'.dirty = false ∧ l'.vectors = e'.vectors := by
  have ha := apply_all_preserves_aligned compute e l updates h
  rcases ha with ⟨ht, hc, hev, hlv⟩
  unfold materialize
  by_cases hd : (lazyApplyAll l updates).dirty = true
  · simp [hd, hev, ht, hc]
  · have hf : (lazyApplyAll l updates).dirty = false := by
      cases hx : (lazyApplyAll l updates).dirty <;> simp_all
    simp [hf, hlv hf, hev, ht, hc]

/-- Strict speedup: for any batch of 2 or more updates, lazy materialization
    performs strictly fewer `computeVectors` calls than eager updates. -/
theorem lazy_strictly_fewer_recomputes
    (compute : (Nat → Nat) → Nat → (Nat → Nat))
    (e : EagerState) (l : LazyState) (updates : List (Nat × Nat))
    (hstart : l.recomputes = e.recomputes)
    (hlen : 2 ≤ updates.length) :
    (materialize compute (lazyApplyAll l updates)).recomputes <
      (eagerApplyAll compute e updates).recomputes := by
  have hl := lazy_batch_at_most_one_recompute compute l updates
  have he := eager_apply_all_recomputes compute e updates
  omega

end LazyTfIdf
