import Std

namespace EditorTimestamp

-- Mobile viewport. "available" includes the onGoToToday callback.
def clock (focus readOnly : Bool) := focus && !readOnly
def today (focus readOnly current available : Bool) :=
  !current && available && !(focus && !readOnly)

theorem exclusive : ∀ f r c a : Bool,
    (clock f r && today f r c a) = false := by decide

theorem editing : ∀ c a : Bool,
    clock true false = true ∧ today true false c a = false := by decide

theorem afterBlur : ∀ r c a : Bool,
    clock false r = false ∧ today false r c a = (!c && a) := by decide

theorem locked : ∀ f c a : Bool,
    clock f true = false ∧ today f true c a = today false true c a := by decide

-- UTF-16 units split at selectionEnd, including the selection in the left part.
-- The supplied stamp includes the trailing space. LF is code unit 10.
def insert (left stamp right : List Nat) : List Nat :=
  left ++ (if left = [] ∨ left.getLast? = some 10 then [] else [10]) ++ stamp ++ right

theorem preservesSelection (before selected stamp right : List Nat) :
    ∃ middle, insert (before ++ selected) stamp right =
      before ++ selected ++ middle ++ stamp ++ right := by
  unfold insert
  exact ⟨_, rfl⟩

theorem emptyLine (stamp right : List Nat) :
    insert [] stamp right = stamp ++ right := by simp [insert]

theorem afterLF (left stamp right : List Nat) :
    insert (left ++ [10]) stamp right = left ++ [10] ++ stamp ++ right := by
  simp [insert]

theorem afterText (left stamp right : List Nat) (x : Nat) (h : x ≠ 10) :
    insert (left ++ [x]) stamp right = left ++ [x, 10] ++ stamp ++ right := by
  simp [insert, h]

end EditorTimestamp
