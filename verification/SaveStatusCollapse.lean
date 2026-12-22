import Std
namespace SaveStatusCollapse

/-!
Formal model of the auto-collapsing local save status label in Linger's
`SaveStatusSlot` (matching `src/components/EntrySaveStatus.tsx` and
`verification/save_status_collapse_z3.py`).

Design invariants proven for ALL reachable traces (unbounded induction):
1. Urgent phases (`error`, `draft-error`, `conflict`, `paused`) never visually
   hide their label text.
2. Offline phase never auto-collapses on desktop (`local` only).
3. Exiting slots (`isPresent = false`) never collapse.
4. Explicit user expansion (`expanded = true`) always keeps the label visible,
   even if the collapse timer fires while expanded.
5. Entering a new phase or changing `saveStatusText` resets both
   `autoCollapsed` and `expanded`, advancing `timerEpoch` so stale timers from
   previous epochs cannot collapse the new status.
6. The DOM text stays mounted (for screen readers / live region) and the dashed
   pill stays visible whenever a `local` status is collapsed.
7. Clicking while expanded dismisses back to the compact icon pill if the timer
   already fired; otherwise remains visible.
-/

inductive Phase where
  | other
  | local
  | offline
  | urgent
  deriving DecidableEq, Repr

structure State where
  phase : Phase
  isPresent : Bool
  autoCollapsed : Bool
  expanded : Bool
  timerEpoch : Nat
  deriving DecidableEq, Repr

def canAutoCollapse (st : State) : Bool :=
  st.phase == .local && st.isPresent

/-- Matches CSS: `.editor-save-status-slot--local[data-collapsed="true"]:not([data-expanded="true"]) .editor-save-summary` -/
def labelVisuallyHidden (st : State) : Bool :=
  canAutoCollapse st && st.autoCollapsed && !st.expanded

/-- DOM text is always kept mounted (using sr-only styling when collapsed). -/
def domTextPresent (_ : State) : Bool :=
  true

/-- The dashed pill remains rendered throughout the `local` phase. -/
def pillVisible (st : State) : Bool :=
  st.phase == .local

def init (p : Phase) (present : Bool) : State :=
  { phase := p
  , isPresent := present
  , autoCollapsed := false
  , expanded := false
  , timerEpoch := 0
  }

inductive Event where
  | transition (newPhase : Phase) (textChanged : Bool) (present : Bool)
  | timerFire (epoch : Nat)
  | toggleExpand
  | dismiss
  deriving DecidableEq, Repr

def step (st : State) : Event → State
  | .transition newPhase textChanged present =>
      let reset := textChanged || newPhase != st.phase || !(newPhase == .local && present)
      let expReset := textChanged || newPhase != st.phase || !present
      { phase := newPhase
      , isPresent := present
      , autoCollapsed := if reset then false else st.autoCollapsed
      , expanded := if expReset then false else st.expanded
      , timerEpoch := if reset then st.timerEpoch + 1 else st.timerEpoch
      }
  | .timerFire epoch =>
      if canAutoCollapse st && epoch == st.timerEpoch then
        { st with autoCollapsed := true }
      else
        st
  | .toggleExpand =>
      { st with expanded := !st.expanded }
  | .dismiss =>
      { st with expanded := false }

def runEvents (st : State) : List Event → State
  | [] => st
  | e :: rest => runEvents (step st e) rest

-- 1. Urgent phases never visually hide their text (for any state).
theorem urgent_never_hidden (st : State) (h : st.phase = .urgent) :
    labelVisuallyHidden st = false := by
  simp [labelVisuallyHidden, canAutoCollapse, h]

-- 2. Offline phase never auto-collapses on desktop.
theorem offline_never_hidden (st : State) (h : st.phase = .offline) :
    labelVisuallyHidden st = false := by
  simp [labelVisuallyHidden, canAutoCollapse, h]

-- 3. Exiting slots never collapse.
theorem exiting_never_hidden (st : State) (h : st.isPresent = false) :
    labelVisuallyHidden st = false := by
  simp [labelVisuallyHidden, canAutoCollapse, h]

-- 4. Explicit user expansion always reveals the label text.
theorem expanded_never_hidden (st : State) (h : st.expanded = true) :
    labelVisuallyHidden st = false := by
  simp [labelVisuallyHidden, h]

-- 5. A stale timer from an earlier epoch is a strict no-op.
theorem stale_timer_is_noop (st : State) (epoch : Nat) (h : epoch < st.timerEpoch) :
    step st (.timerFire epoch) = st := by
  have hne : (epoch == st.timerEpoch) = false := by
    apply beq_false_of_ne
    exact Nat.ne_of_lt h
  simp [step, hne]

-- 6. A matching timer firing during `local` + `present` sets `autoCollapsed`,
--    and keeps `expanded` untouched.
theorem current_timer_sets_autoCollapsed (st : State)
    (hp : st.phase = .local) (hpres : st.isPresent = true) :
    let st' := step st (.timerFire st.timerEpoch)
    st'.autoCollapsed = true ∧ st'.expanded = st.expanded := by
  simp [step, canAutoCollapse, hp, hpres]

-- 7. Firing the timer while `expanded = true` keeps the label visible until dismissed.
theorem timer_while_expanded_stays_visible (st : State) (epoch : Nat)
    (hexp : st.expanded = true) :
    labelVisuallyHidden (step st (.timerFire epoch)) = false := by
  simp only [step]
  split <;> simp [labelVisuallyHidden, hexp]

-- 8. Dismissing after the timer fired while expanded collapses to the icon pill.
theorem dismiss_after_timer_collapses (st : State)
    (hp : st.phase = .local) (hpres : st.isPresent = true) :
    labelVisuallyHidden (step (step st (.timerFire st.timerEpoch)) .dismiss) = true := by
  simp [step, labelVisuallyHidden, canAutoCollapse, hp, hpres]

-- 9. Changing text or entering a new phase never immediately hides the label.
theorem transition_text_changed_visible (st : State) (newPhase : Phase) (present : Bool) :
    labelVisuallyHidden (step st (.transition newPhase true present)) = false := by
  simp [step, labelVisuallyHidden]

theorem transition_phase_changed_visible (st : State) (newPhase : Phase) (textChanged : Bool) (present : Bool)
    (hdiff : newPhase ≠ st.phase) :
    labelVisuallyHidden (step st (.transition newPhase textChanged present)) = false := by
  have hne : (newPhase != st.phase) = true := by
    simp [hdiff]
  simp [step, labelVisuallyHidden, hne]

-- 10. Transitioning out of `local` or changing text strictly increments `timerEpoch`.
theorem transition_reset_advances_epoch (st : State) (newPhase : Phase) (present : Bool) :
    st.timerEpoch < (step st (.transition newPhase true present)).timerEpoch := by
  simp [step]

theorem transition_to_urgent_advances_epoch (st : State) (textChanged : Bool) (present : Bool) :
    st.timerEpoch < (step st (.transition .urgent textChanged present)).timerEpoch := by
  simp [step]

-- 11. Whenever a label is visually hidden, DOM text is preserved and the dashed pill is visible.
theorem hidden_preserves_dom_and_pill (st : State) (h : labelVisuallyHidden st = true) :
    domTextPresent st = true ∧ pillVisible st = true := by
  unfold labelVisuallyHidden canAutoCollapse at h
  simp only [Bool.and_eq_true, beq_iff_eq] at h
  exact ⟨rfl, by simp [pillVisible, h.1.1.1]⟩

-- 12. Inductive safety over arbitrary unbounded event sequences:
--     No reachable state hides urgent/offline/exiting text or drops DOM text / pill.
def safeState (st : State) : Prop :=
  (st.phase = .urgent → labelVisuallyHidden st = false) ∧
  (st.phase = .offline → labelVisuallyHidden st = false) ∧
  (st.isPresent = false → labelVisuallyHidden st = false) ∧
  (st.expanded = true → labelVisuallyHidden st = false) ∧
  (labelVisuallyHidden st = true → domTextPresent st = true ∧ pillVisible st = true)

theorem every_state_safe (st : State) : safeState st :=
  ⟨urgent_never_hidden st,
   offline_never_hidden st,
   exiting_never_hidden st,
   expanded_never_hidden st,
   hidden_preserves_dom_and_pill st⟩

theorem runEvents_always_safe (st : State) (events : List Event) :
    safeState (runEvents st events) :=
  every_state_safe (runEvents st events)

-- 13. Non-monotone edge-case theorem:
--     Once the timer fires and the label is hidden, clicking once shows it,
--     and clicking again (or pressing Escape) returns cleanly to hidden.
theorem collapsed_toggle_roundtrip (st : State) (h : labelVisuallyHidden st = true) :
    let st1 := step st .toggleExpand
    let st2 := step st1 .toggleExpand
    labelVisuallyHidden st1 = false ∧ labelVisuallyHidden st2 = true := by
  unfold labelVisuallyHidden canAutoCollapse at h
  simp only [Bool.and_eq_true, Bool.not_eq_true', beq_iff_eq] at h
  rcases h with ⟨⟨⟨hp, hpres⟩, hac⟩, hexp⟩
  simp [step, labelVisuallyHidden, canAutoCollapse, hp, hpres, hac, hexp]

-- 14. Epoch monotonicity: `timerEpoch` never decreases across any event sequence.
theorem step_epoch_monotone (st : State) (e : Event) :
    st.timerEpoch ≤ (step st e).timerEpoch := by
  cases e with
  | transition newPhase textChanged present =>
      simp only [step]
      split <;> omega
  | timerFire epoch =>
      simp only [step]
      split <;> simp
  | toggleExpand =>
      simp [step]
  | dismiss =>
      simp [step]

theorem runEvents_epoch_monotone (st : State) (events : List Event) :
    st.timerEpoch ≤ (runEvents st events).timerEpoch := by
  induction events generalizing st with
  | nil => exact Nat.le_refl _
  | cons e rest ih =>
      exact Nat.le_trans (step_epoch_monotone st e) (ih (step st e))

-- 15. Concrete happy-path witness (decidable check).
theorem happy_path_witness :
    let s0 := init .local true
    let s1 := step s0 (.timerFire 0)
    let s2 := step s1 .toggleExpand
    let s3 := step s2 .dismiss
    labelVisuallyHidden s0 = false ∧
    labelVisuallyHidden s1 = true ∧
    labelVisuallyHidden s2 = false ∧
    labelVisuallyHidden s3 = true := by
  decide

end SaveStatusCollapse
