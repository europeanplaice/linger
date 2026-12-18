/- One account, date and file. B's autosave failed offline and B released its lock.
   A is online, has no local save in flight and passed the draft re-read checks.
   Natural numbers represent distinct text values, not ordered versions. -/
namespace OfflineReplay

structure State where
  cache : Nat
  drive : Nat
  draft : Option Nat

/-- Shortcut in useDiary.replayDrafts, before the normal conditional save path. -/
def cleanup (s : State) (observed : Nat) : State :=
  if s.draft == some observed then { s with draft := none } else s

/-- A completed cleanup must leave the submitted text on Drive or in recovery. -/
def retained (s : State) (body : Nat) : Prop :=
  s.drive = body ∨ s.draft = some body

/-- Tab B reverts a newer remote edit to the text still cached by tab A. -/
theorem revertLost (old latest : Nat) (h : latest ≠ old) :
    ¬ retained (cleanup ⟨old, latest, some old⟩ old) old := by
  simp [retained, cleanup, h]

/-- A proposed shortcut using the authoritative text at the observation point. -/
theorem confirmedSafe (cache drive body : Nat) :
    retained (cleanup ⟨cache, drive, some body⟩ drive) body := by
  by_cases h : body = drive <;> simp_all [retained, cleanup, Ne.symm]

/-- Conditional deletion on acknowledgement preserves a different later draft. -/
theorem differentEditSurvives (cache drive pending ack : Nat) (h : pending ≠ ack) :
    (cleanup ⟨cache, drive, some pending⟩ ack).draft = some pending := by
  simp [cleanup, h]

#print axioms revertLost
#print axioms confirmedSafe
#print axioms differentEditSurvives
end OfflineReplay
