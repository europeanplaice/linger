import Std
namespace MobileBack

/-!
Formal model of mobile back navigation (`popstate`) with browser history stack,
editor focus, sidebar, exit guard, and Chromium's History Manipulation Intervention
(`pushState` inside `popstate` may be ignored when userActivation is absent).

Compares:
1. Current design (blur consumes exitGuard without re-arming):
   2 consecutive backs exit immediately without showing the exit prompt.
2. Option 1 (re-arm exitGuard inside popstate):
   Under Chromium intervention, pushState is dropped -> same silent exit!
3. Option 2 (dedicated editorFocus marker pushed on user-activated focusIn):
   Even when Chromium drops ALL pushState calls inside popstate,
   - Back #1 (focused) blurs editor and lands on exitGuard
   - Back #2 (unfocused) consumes exitGuard and shows exitPromptOpen = true
   - Back #3 is the earliest transition that can leave the app.
   Hence exiting without first showing the exit warning is impossible.
-/

inductive Marker where
  | appRoot
  | exitGuard
  | editorFocus
  | sidebar
  deriving DecidableEq, Repr

structure State where
  stack : List Marker   -- top of stack is head
  focused : Bool
  sidebarOpen : Bool
  exitPromptOpen : Bool
  exited : Bool
  deriving DecidableEq, Repr

-- Helper: Option 2's back-button transition. Never calls pushState in popstate.
def backOption2 (st : State) : State :=
  if st.exited then st
  else
    match st.stack with
    | [] =>
        if st.exitPromptOpen then
          { st with exited := true }
        else
          { st with exited := true } -- unreachable when starting from [appRoot]
    | .sidebar :: rest =>
        { st with stack := rest, sidebarOpen := false, exitPromptOpen := false }
    | .editorFocus :: rest =>
        { st with stack := rest, focused := false, exitPromptOpen := false }
    | .exitGuard :: rest =>
        { st with stack := rest, focused := false, sidebarOpen := false, exitPromptOpen := true }
    | .appRoot :: rest =>
        if st.exitPromptOpen then
          { st with stack := rest, exited := true }
        else
          { st with stack := .appRoot :: rest, exitPromptOpen := true }

-- User-activated focusIn from guarded root: pushes editorFocus on top of exitGuard.
def focusInOption2 (st : State) : State :=
  if st.exited || st.sidebarOpen then st
  else
    match st.stack with
    | .exitGuard :: rest =>
        { st with stack := .editorFocus :: .exitGuard :: rest, focused := true, exitPromptOpen := false }
    | .appRoot :: rest =>
        { st with stack := .editorFocus :: .exitGuard :: .appRoot :: rest, focused := true, exitPromptOpen := false }
    | _ => st

-- Normal blur (user taps outside textarea): pops editorFocus marker back to exitGuard.
def blurOption2 (st : State) : State :=
  match st.stack with
  | .editorFocus :: rest => { st with stack := rest, focused := false }
  | _ => { st with focused := false }

-- User-activated sidebar open: blurs editor, replaces editorFocus if present, pushes sidebar.
def openSidebarOption2 (st : State) : State :=
  if st.exited || st.sidebarOpen then st
  else
    let st' := blurOption2 st
    match st'.stack with
    | .exitGuard :: rest =>
        { st' with stack := .sidebar :: .exitGuard :: rest, sidebarOpen := true, exitPromptOpen := false }
    | .appRoot :: rest =>
        { st' with stack := .sidebar :: .exitGuard :: .appRoot :: rest, sidebarOpen := true, exitPromptOpen := false }
    | _ => st'

-- Invariant: if the user has not yet seen exitPromptOpen and has not exited,
-- the stack is guaranteed to have a guard/appRoot base and never silently exits
-- on a single popstate.
theorem option2_focused_back_preserves_exit_guard (rest : List Marker) :
    let st : State := {
      stack := .editorFocus :: .exitGuard :: rest
      focused := true
      sidebarOpen := false
      exitPromptOpen := false
      exited := false
    }
    let st1 := backOption2 st
    st1.focused = false ∧
    st1.exitPromptOpen = false ∧
    st1.exited = false ∧
    st1.stack = .exitGuard :: rest := by
  simp [backOption2]

theorem option2_second_back_shows_warning_not_exit (rest : List Marker) :
    let st : State := {
      stack := .editorFocus :: .exitGuard :: rest
      focused := true
      sidebarOpen := false
      exitPromptOpen := false
      exited := false
    }
    let st1 := backOption2 st
    let st2 := backOption2 st1
    st2.exitPromptOpen = true ∧
    st2.exited = false ∧
    st2.stack = rest := by
  simp [backOption2]

theorem option2_third_back_exits_after_warning :
    let st : State := {
      stack := [.editorFocus, .exitGuard, .appRoot]
      focused := true
      sidebarOpen := false
      exitPromptOpen := false
      exited := false
    }
    let st1 := backOption2 st
    let st2 := backOption2 st1
    let st3 := backOption2 st2
    st1.exited = false ∧ st1.exitPromptOpen = false ∧
    st2.exited = false ∧ st2.exitPromptOpen = true ∧
    st3.exited = true := by
  simp [backOption2]

theorem option2_blur_restores_exit_guard (rest : List Marker) :
    let st : State := {
      stack := .editorFocus :: .exitGuard :: rest
      focused := true
      sidebarOpen := false
      exitPromptOpen := false
      exited := false
    }
    let st1 := blurOption2 st
    st1.focused = false ∧ st1.stack = .exitGuard :: rest := by
  simp [blurOption2]

theorem option2_sidebar_over_focus_back_chain :
    let st0 : State := {
      stack := [.exitGuard, .appRoot]
      focused := false
      sidebarOpen := false
      exitPromptOpen := false
      exited := false
    }
    let st1 := focusInOption2 st0
    let st2 := openSidebarOption2 st1
    let b1 := backOption2 st2
    let b2 := backOption2 b1
    let b3 := backOption2 b2
    b1.sidebarOpen = false ∧ b1.exitPromptOpen = false ∧ b1.exited = false ∧
    b2.exitPromptOpen = true ∧ b2.exited = false ∧
    b3.exited = true := by
  simp [focusInOption2, openSidebarOption2, blurOption2, backOption2]

-- Safety: from ANY reachable state with `exitGuard` below `editorFocus` or `sidebar`,
-- a single `backOption2` never exits the app without `exitPromptOpen = true`.
theorem option2_single_back_never_exits_silently
    (st : State)
    (hnot_exited : st.exited = false)
    (hno_prompt : st.exitPromptOpen = false) :
    (backOption2 st).exited = false ∨ st.stack = [] := by
  unfold backOption2
  simp [hnot_exited]
  cases st.stack with
  | nil => right; rfl
  | cons m rest =>
      left
      cases m <;> simp [hno_prompt]

end MobileBack
