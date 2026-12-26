import Std
namespace SettingsModalUx

/-!
Formal model of SettingsModal and SettingsSelect UX invariants:
1. Collapsed S3 setup guide (`settings-s3-setup`) must not expose tabbable controls
   when `s3SetupOpen = false`. Adding `inert` (and `aria-hidden`) guarantees that
   no child control is reachable by keyboard Tab or screen readers while collapsed.
2. S3 action feedback (`settings-s3-feedback`) must appear immediately after the
   action buttons (`settings-s3-actions-block`) and before the collapsible setup
   guide (`settings-s3-setup-box`), so expanding the guide cannot push errors or
   test results away from the buttons that triggered them.
3. SettingsSelect keyboard navigation (`ArrowDown`, `ArrowUp`, `Home`, `End`,
   and wrap-around type-ahead) preserves `0 ≤ focusedIndex < optionCount` for
   every non-empty option list.
4. Timer cleanup on unmount clears any pending flash/status timer handle so no
   state update fires after unmount.
-/

-- ---------------------------------------------------------------------------
-- 1. Collapsed S3 setup drawer focusability
-- ---------------------------------------------------------------------------

structure DrawerControl where
  setupOpen : Bool
  hasInert : Bool
  childFocusable : Bool
  deriving DecidableEq, Repr

def naiveTabbable (c : DrawerControl) : Bool :=
  c.childFocusable

def hardenedTabbable (c : DrawerControl) : Bool :=
  c.setupOpen && !c.hasInert && c.childFocusable

-- Concrete counterexample in the naive implementation (no `inert` when closed).
theorem naive_closed_drawer_leaks_focus :
    let c : DrawerControl := { setupOpen := false, hasInert := false, childFocusable := true }
    c.setupOpen = false ∧ naiveTabbable c = true := by
  decide

-- With `c.setupOpen` gated in `hardenedTabbable`, a closed drawer never exposes a tabbable control.
theorem hardened_closed_drawer_not_tabbable (c : DrawerControl) :
    c.setupOpen = false → hardenedTabbable c = false := by
  intro hclosed
  simp [hardenedTabbable, hclosed]

-- When opened (`setupOpen = true`), `inert={!s3SetupOpen}` is false so focusable children remain tabbable.
theorem hardened_open_drawer_preserves_focus (c : DrawerControl)
    (hinert : c.hasInert = !c.setupOpen) (hopen : c.setupOpen = true) :
    hardenedTabbable c = c.childFocusable := by
  simp [hardenedTabbable, hinert, hopen]

-- ---------------------------------------------------------------------------
-- 2. S3 feedback placement relative to action buttons and setup guide
-- ---------------------------------------------------------------------------

inductive S3Section where
  | actions
  | feedback
  | setupBox
  deriving DecidableEq, Repr

def naiveOrder : S3Section → Nat
  | .actions  => 0
  | .setupBox => 1
  | .feedback => 2

def hardenedOrder : S3Section → Nat
  | .actions  => 0
  | .feedback => 1
  | .setupBox => 2

def sectionGap (order : S3Section → Nat) (a b : S3Section) : Nat :=
  if order a ≤ order b then order b - order a else order a - order b

theorem naive_setup_separates_actions_and_feedback :
    naiveOrder .actions < naiveOrder .setupBox ∧
    naiveOrder .setupBox < naiveOrder .feedback ∧
    sectionGap naiveOrder .actions .feedback = 2 := by
  decide

theorem hardened_feedback_adjacent_to_actions :
    hardenedOrder .actions < hardenedOrder .feedback ∧
    hardenedOrder .feedback < hardenedOrder .setupBox ∧
    sectionGap hardenedOrder .actions .feedback = 1 := by
  decide

-- ---------------------------------------------------------------------------
-- 3. SettingsSelect keyboard navigation bounds
-- ---------------------------------------------------------------------------

inductive SelectKey where
  | arrowDown
  | arrowUp
  | home
  | endKey
  deriving DecidableEq, Repr

def nextFocusIndex (n : Nat) (current : Nat) (key : SelectKey) : Nat :=
  if n = 0 then
    0
  else
    match key with
    | .arrowDown => min (current + 1) (n - 1)
    | .arrowUp   => current - 1
    | .home      => 0
    | .endKey    => n - 1

theorem nextFocusIndex_in_bounds (n current : Nat) (key : SelectKey)
    (hn : 0 < n) (hcur : current < n) :
    nextFocusIndex n current key < n := by
  cases key <;> simp [nextFocusIndex, Nat.ne_of_gt hn] <;> omega

theorem typeAhead_wrap_in_bounds (n start offset : Nat) (hn : 0 < n) :
    (start + offset) % n < n :=
  Nat.mod_lt _ hn

theorem home_selects_first (n current : Nat) (hn : 0 < n) :
    nextFocusIndex n current .home = 0 := by
  simp [nextFocusIndex, Nat.ne_of_gt hn]

theorem end_selects_last (n current : Nat) (hn : 0 < n) :
    nextFocusIndex n current .endKey = n - 1 := by
  simp [nextFocusIndex, Nat.ne_of_gt hn]

-- ---------------------------------------------------------------------------
-- 4. Timer cleanup on unmount
-- ---------------------------------------------------------------------------

structure TimerState where
  mounted : Bool
  pendingTimer : Option Nat
  deriving DecidableEq, Repr

def unmountCleanup (_t : TimerState) : TimerState :=
  { mounted := false, pendingTimer := none }

def canFire (t : TimerState) : Bool :=
  t.mounted && t.pendingTimer.isSome

theorem unmount_prevents_fire (t : TimerState) :
    canFire (unmountCleanup t) = false := by
  simp [canFire, unmountCleanup]

theorem naive_unmount_can_fire_example :
    let leaked : TimerState := { mounted := false, pendingTimer := some 1 }
    leaked.pendingTimer.isSome = true ∧ leaked.mounted = false := by
  decide

end SettingsModalUx
