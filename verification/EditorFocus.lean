import Std
namespace EditorFocus

/-!
Formal model of mobile editor focus-in / focus-out chrome transitions
and blur-flush / focus-steal policy for Linger's EntryEditor.

Design goals:
1. Urgent attention (manual save, action/retry, offline, conflict) is never
   hidden while focused.
2. Routine auto-save status updates do not expand/collapse .editor-meta mid-focus.
3. Once .editor-meta expands during a focus session (e.g. offline/error), it
   stays pinned until blur, so there is at most one height change per session
   and never a true -> false bounce while typing.
4. Blurring restores all chrome and resets the latch for the next focus session.
5. The aria-live status region stays mounted regardless of visual collapse.
6. Blur flush never runs during IME composition or KeepEditing toolbar taps.
-/

structure Signals where
  autoSave : Bool
  saveAction : Bool
  transientStatus : Bool
  isOnline : Bool
  hasConflict : Bool
  deriving DecidableEq, Repr

def urgent (s : Signals) : Bool :=
  (!s.autoSave) || s.saveAction || (!s.isOnline) || s.hasConflict

structure State where
  focused : Bool
  metaPinned : Bool
  deriving DecidableEq, Repr

def init : State := { focused := false, metaPinned := false }

-- Visible state derived from State.
-- The meta row is collapsed only while focused and not pinned.
def metaExpanded (st : State) : Bool :=
  (!st.focused) || st.metaPinned

def footerMetaVisible (st : State) : Bool :=
  !st.focused

def statusMounted (_ : State) : Bool :=
  true

-- Improved transition function.
inductive Event where
  | focusIn (s : Signals)
  | tick (s : Signals)
  | focusOut
  deriving DecidableEq, Repr

def step (st : State) : Event → State
  | .focusIn s  => { focused := true, metaPinned := urgent s }
  | .tick s     =>
      if st.focused then
        { focused := true, metaPinned := st.metaPinned || urgent s }
      else
        { focused := false, metaPinned := false }
  | .focusOut   => { focused := false, metaPinned := false }

-- Helper: run a sequence of signal updates while remaining focused.
def runTicks (st : State) : List Signals → State
  | [] => st
  | s :: rest => runTicks (step st (.tick s)) rest

-- 1. Urgent visibility: after focusIn or any focused tick with urgent = true,
--    .editor-meta is expanded.
theorem focusIn_urgent_visible (st : State) (s : Signals) (h : urgent s = true) :
    metaExpanded (step st (.focusIn s)) = true := by
  simp [step, metaExpanded, h]

theorem tick_urgent_visible (st : State) (s : Signals) (h : urgent s = true) :
    metaExpanded (step st (.tick s)) = true := by
  cases hf : st.focused <;> simp [step, metaExpanded, hf, h]

-- 2. Calm start: on normal auto-save focus-in, routine transient status does
--    NOT expand .editor-meta.
theorem calm_focusIn_stays_collapsed (st : State) (s : Signals)
    (h : urgent s = false) :
    metaExpanded (step st (.focusIn s)) = false := by
  simp [step, metaExpanded, h]

-- 3. Monotonicity during a focus session: once metaExpanded is true while
--    focused, no sequence of ticks can collapse it back to false.
theorem no_collapse_while_focused (st : State) (s : Signals)
    (hf : st.focused = true) (hexp : metaExpanded st = true) :
    metaExpanded (step st (.tick s)) = true ∧ (step st (.tick s)).focused = true := by
  simp [step, metaExpanded, hf] at hexp ⊢
  simp [hexp]

theorem no_collapse_across_ticks (st : State) (events : List Signals)
    (hf : st.focused = true) (hexp : metaExpanded st = true) :
    metaExpanded (runTicks st events) = true ∧ (runTicks st events).focused = true := by
  induction events generalizing st with
  | nil => exact ⟨hexp, hf⟩
  | cons s rest ih =>
      have ⟨h1, h2⟩ := no_collapse_while_focused st s hf hexp
      exact ih (step st (.tick s)) h2 h1

-- 4. Full restoration and clean latch reset on focusOut.
theorem focusOut_restores_all (st : State) :
    let st' := step st .focusOut
    metaExpanded st' = true ∧ footerMetaVisible st' = true ∧ st'.metaPinned = false := by
  simp [step, metaExpanded, footerMetaVisible]

-- 5. No sticky leftover from a previous session's urgent state.
theorem next_session_clean (st : State) (s : Signals) (h : urgent s = false) :
    metaExpanded (step (step st .focusOut) (.focusIn s)) = false := by
  simp [step, metaExpanded, h]

-- 6. Routine transient status never flips metaPinned while focused.
theorem transient_does_not_pin (st : State) (s1 s2 : Signals)
    (hauto : s1.autoSave = s2.autoSave)
    (hact : s1.saveAction = s2.saveAction)
    (hon : s1.isOnline = s2.isOnline)
    (hconf : s1.hasConflict = s2.hasConflict) :
    step st (.tick s1) = step st (.tick s2) := by
  simp [step, urgent, hauto, hact, hon, hconf]

-- 7. Accessibility: aria-live status region stays mounted in all states.
theorem status_always_mounted (st : State) : statusMounted st = true := rfl

-- 8. Focus-steal / blur-flush classification.
inductive ControlIntent where
  | keepEditing
  | switchContext
  | dismissOnly
  deriving DecidableEq, Repr

def preventFocusSteal : ControlIntent → Bool
  | .keepEditing => true
  | .switchContext => false
  | .dismissOnly => false

def shouldBlurFlush (intent : ControlIntent) (isComposing isDirty : Bool) : Bool :=
  (!preventFocusSteal intent) && (!isComposing) && isDirty

theorem keepEditing_never_blur_flushes (isComposing isDirty : Bool) :
    shouldBlurFlush .keepEditing isComposing isDirty = false := rfl

theorem composing_never_blur_flushes (intent : ControlIntent) (isDirty : Bool) :
    shouldBlurFlush intent true isDirty = false := by
  cases intent <;> rfl

theorem switch_or_dismiss_flushes_when_ready (intent : ControlIntent)
    (h : intent ≠ .keepEditing) :
    shouldBlurFlush intent false true = true := by
  cases intent <;> simp_all [shouldBlurFlush, preventFocusSteal]

-- 9. Inline header save indicator while mobile .editor-meta is collapsed.
def headerSaveIndicatorVisible (st : State) (hasSaveFeedback : Bool) : Bool :=
  st.focused && (!metaExpanded st) && hasSaveFeedback

theorem save_feedback_always_visible (st : State) :
    metaExpanded st = true ∨ headerSaveIndicatorVisible st true = true := by
  cases st with
  | mk f p => cases f <;> cases p <;> simp [metaExpanded, headerSaveIndicatorVisible]

theorem header_indicator_excludes_meta (st : State) (fb : Bool) :
    !(metaExpanded st && headerSaveIndicatorVisible st fb) = true := by
  cases st with
  | mk f p => cases f <;> cases p <;> cases fb <;> simp [metaExpanded, headerSaveIndicatorVisible]

end EditorFocus
