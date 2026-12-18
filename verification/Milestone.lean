/- Fixed month/day, id and label. Compare the same anniversary in a later year.
   src/types.ts normalizeMilestone and src/utils/date.ts milestoneProximity.
   none represents a legacy monthDay with no known year. -/
namespace Milestone

/-- Year stored after normalization. -/
def stored (year : Option Nat) := year.getD 2000

/-- Badge counter in the current editor, for valid positive years. -/
def badge (flag : Option Bool) (year entry : Nat) : Option Nat :=
  if flag == some true && year != 2000 && entry > year then some (entry - year) else none

/-- Omission changes the counter despite the yearly default in the type contract. -/
theorem defaultMismatch (y e : Nat) (h : y < e) (known : y ≠ 2000) :
    badge none y e ≠ badge (some true) y e := by
  simp [badge, known, h]

/-- No decoder of the normalized year can recover both histories. -/
theorem lostOrigin :
    ¬ ∃ decode : Nat → Option Nat,
      decode (stored none) = none ∧ decode (stored (some 2000)) = some 2000 := by
  simp [stored]
  intro f h
  simp [h]

/-- Proposed counter with year provenance retained separately from the calendar date. -/
def revised (flag : Option Bool) (origin : Option Nat) (entry : Nat) : Option Nat :=
  match origin with
  | none => none
  | some y => if flag.getD true && entry > y then some (entry - y) else none

/-- The default agrees with explicit recurrence for every origin. -/
theorem defaultAgrees (y : Option Nat) (e : Nat) :
    revised none y e = revised (some true) y e := by
  cases y <;> rfl

/-- Includes genuine dates in 2000, while legacy records still omit the count. -/
theorem knownYear (y e : Nat) (h : y < e) :
    revised none (some y) e = some (e - y) ∧ revised none none e = none := by
  simp [revised, h]

#print axioms defaultMismatch
#print axioms lostOrigin
#print axioms defaultAgrees
#print axioms knownYear
end Milestone
