import Std

namespace Recollection

-- Dates are ordered day numbers. Matches are already ranked and deduplicated.
def randomPool (dates fixed : List Nat) (today : Nat) :=
  dates.filter fun d => decide (d < today ∧ d ∉ fixed)

theorem pastOnly {dates fixed : List Nat} {today d : Nat}
    (h : d ∈ randomPool dates fixed today) : d < today ∧ d ∉ fixed := by
  simpa [randomPool] using (List.mem_filter.mp h).2

theorem fourthAvailable {dates anniversaries : List Nat} {today a b c d : Nat}
    (tail : List Nat) (entry : d ∈ dates) (past : d < today)
    (other : d ∉ anniversaries) (unique : d ∉ [a, b, c]) :
    d ∈ randomPool dates (anniversaries ++ (a :: b :: c :: d :: tail).take 3) today := by
  simp [randomPool, entry, past, other, List.take] at unique ⊢
  exact unique

-- Search the recorded months in oldest-first order.
theorem recordedStart (months : List Nat) (dense : Nat → Bool) (start : Nat)
    (h : months.find? dense = some start) : start ∈ months :=
  List.mem_of_find?_eq_some h

end Recollection
