-- A serialized Drive commit updates text and receipts together.
structure Diary where
  body : Nat
  receipts : List Nat

def submit (s : Diary) (online : Bool) (op text : Nat) : Diary :=
  if !online || s.receipts.contains op then s
  else ⟨text, (op :: s.receipts).take 24⟩

theorem offline (s : Diary) (op text : Nat) : submit s false op text = s := by
  simp [submit]

theorem retained (s : Diary) (op text : Nat) (h : op ∈ s.receipts) :
    submit s true op text = s := by
  simp [submit, h]

-- A's response was lost. A goes offline, B writes, A reconnects.
theorem reconnect (s : Diary) (a b x y : Nat) (fresh : a ∉ s.receipts) (different : a ≠ b) :
    let committed := submit s true a x
    let afterB := submit (submit committed false a x) true b y
    submit afterB true a x = afterB := by
  dsimp
  rw [offline]
  apply retained
  simp [submit, fresh, Ne.symm different]
  split <;> simp

-- A complete block between other lines must be reviewed.
def overlaps (left right : List Nat) : Prop := ∃ p q, right = p ++ left ++ q
theorem interior (p x q : List Nat) : overlaps x (p ++ x ++ q) :=
  ⟨p, q, rfl⟩

-- Each intervening commit increases the Drive version by at least one.
-- After eviction, a non-forced retry must fail the version-window check.
theorem evicted (base committed current later : Nat)
    (first : base < committed) (writes : committed + later ≤ current) (gone : 24 ≤ later) :
    24 < current - base := by
  omega
