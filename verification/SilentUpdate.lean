-- Model the browser's waiting rule for an existing controlled release.
-- Availability assumes retained cache storage and an intact initial release.
structure Release where
  ready : Bool
  generation : Nat

def switchRelease (old candidate : Release) (windows : Nat) : Release :=
  if candidate.ready && windows == 0 then candidate else old

theorem retainWhileOpen (old candidate : Release) (n : Nat) :
    switchRelease old candidate (n + 1) = old := by
  simp [switchRelease]

theorem failedInstall (old candidate : Release) (n : Nat) (h : candidate.ready = false) :
    switchRelease old candidate n = old := by
  simp [switchRelease, h]

theorem activateWhenClosed (old candidate : Release) (h : candidate.ready = true) :
    switchRelease old candidate 0 = candidate := by
  simp [switchRelease, h]

theorem alwaysReady (old candidate : Release) (n : Nat) (h : old.ready = true) :
    (switchRelease old candidate n).ready = true := by
  unfold switchRelease
  split
  · rename_i guard
    simp at guard
    exact guard.1
  · exact h
