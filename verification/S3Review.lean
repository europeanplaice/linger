import Std
namespace S3Review
structure Entry where
  id : Nat
  version : Nat
  deriving DecidableEq
def old (loaded drive head : Entry) : Prop :=
  head.id = drive.id ∧ loaded.version ≤ head.version
example : old ⟨1,2⟩ ⟨2,3⟩ ⟨2,2⟩ := by simp [old]
def verified (loaded drive head : Entry) : Prop :=
  head.id = loaded.id ∧ head.version = loaded.version ∧ loaded = drive
theorem agrees (l d s : Entry) (h : verified l d s) : s = d := by
  rcases h with ⟨hi,hv,hd⟩
  subst d
  cases s
  cases l
  simp_all
def repair (d : Entry) (s : Option Entry) : Option Entry :=
  match s with
  | none => some d
  | some current => if current.id = d.id ∧ current.version < d.version then some d else s
theorem foreignKept (d s : Entry) (h : s.id ≠ d.id) : repair d (some s) = some s := by
  simp [repair,h]
theorem idempotent (d : Entry) (s : Option Entry) : repair d (repair d s) = repair d s := by
  cases s with
  | none => simp [repair]
  | some s =>
    by_cases h : s.id = d.id ∧ s.version < d.version <;> simp [repair,h]
end S3Review
