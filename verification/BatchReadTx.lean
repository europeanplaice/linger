namespace BatchReadTx

/-- A read result records the store version observed when a key was read. -/
structure ReadOutcome where
  date : Nat
  version : Nat
  deriving DecidableEq

/-- Transaction cost model comparing `N` independent read transactions against
    one batched read transaction for `dates`. -/
def perKeyTxCount (dates : List Nat) : Nat := dates.length

def batchedTxCount (dates : List Nat) : Nat :=
  if dates.isEmpty then 0 else 1

/-- All read outcomes came from a single consistent store version. -/
def snapshotConsistent (outcomes : List ReadOutcome) : Prop :=
  ∀ a b, a ∈ outcomes → b ∈ outcomes → a.version = b.version

/-- Reading every key in a single IndexedDB readonly transaction observes a
    single version `v` for all requested dates. -/
def batchedRead (v : Nat) (dates : List Nat) : List ReadOutcome :=
  dates.map (fun d => { date := d, version := v })

/-- Empty reads open zero transactions in the batched model. -/
theorem batched_empty_zero_tx : batchedTxCount [] = 0 := by
  rfl

/-- Any non-empty batch opens exactly one transaction. -/
theorem batched_nonempty_one_tx (dates : List Nat) (h : dates ≠ []) :
    batchedTxCount dates = 1 := by
  cases dates with
  | nil => contradiction
  | cons _ _ => rfl

/-- For 2 or more search candidates, batching strictly reduces IndexedDB
    transaction count compared to per-key `getCached(date)` calls. -/
theorem batched_strictly_fewer_tx (dates : List Nat) (h : 2 ≤ dates.length) :
    batchedTxCount dates < perKeyTxCount dates := by
  cases dates with
  | nil => simp at h
  | cons _ _ =>
    simp only [batchedTxCount, List.isEmpty_cons, Bool.false_eq_true, ite_false, perKeyTxCount]
    omega

/-- A batched readonly transaction is always snapshot-consistent across all keys. -/
theorem batched_read_snapshot_consistent (v : Nat) (dates : List Nat) :
    snapshotConsistent (batchedRead v dates) := by
  intro a b ha hb
  simp only [batchedRead, List.mem_map] at ha hb
  rcases ha with ⟨_, _, rfl⟩
  rcases hb with ⟨_, _, rfl⟩
  rfl

/-- Counterexample witness: two separate `getCached` transactions with a write
    in between can observe different store versions for two search candidates. -/
theorem per_key_reads_can_skew (d1 d2 v1 v2 : Nat) (hne : v1 ≠ v2) :
    ¬ snapshotConsistent [{ date := d1, version := v1 }, { date := d2, version := v2 }] := by
  intro hcons
  have heq := hcons { date := d1, version := v1 } { date := d2, version := v2 }
    (by simp) (by simp)
  exact hne heq

end BatchReadTx
