import Std

namespace ConflictBackup

-- Fixed owner and date. Model the match predicate in useConflictBackup.forget.
structure Copy where
  savedAt : Nat
  localText : String
  remote : Option String

def forget (shown stored : Copy) : Option Copy :=
  if shown.savedAt = stored.savedAt ∧ shown.localText = stored.localText ∧
      shown.remote = stored.remote then none else some stored

theorem onlyShown (shown stored : Copy) :
    forget shown stored = none ↔ shown = stored := by
  cases shown
  cases stored
  simp [forget]

theorem changedSurvives (shown stored : Copy) (h : shown ≠ stored) :
    forget shown stored = some stored := by
  have keep := mt (onlyShown shown stored).mp h
  unfold forget at *
  split <;> simp_all

end ConflictBackup
