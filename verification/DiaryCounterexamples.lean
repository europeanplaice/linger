import Std
namespace DiaryCounterexamples
-- useDiary.ts:1204. For one date and file, tag each body by its source revision.
structure Cache where
  version : Nat
  body : Option Nat
  deriving Repr, DecidableEq

def searchReply (c : Cache) (v : Nat) : Cache := { c with body := some v }
def consistent (c : Cache) := c.body = none ∨ c.body = some c.version

theorem mismatch (c : Cache) (v : Nat) (h : v ≠ c.version) :
    ¬ consistent (searchReply c v) := by simp [consistent, searchReply, h]

example : searchReply ⟨2, some 2⟩ 1 = ⟨2, some 1⟩ := rfl
example : searchReply ⟨1, none⟩ 2 = ⟨1, some 2⟩ := rfl

-- Possible guard: only warm an empty slot for the same revision.
def warm (c : Cache) (v : Nat) : Cache :=
  if c.version = v ∧ c.body = none then searchReply c v else c

theorem safeWarm (c : Cache) (v : Nat) (h : consistent c) :
    consistent (warm c v) := by
  unfold warm
  split
  · rename_i hv
    simp [consistent, searchReply, hv.1]
  · exact h

-- conflictDiff.ts:401. Added lines after the common base, nonempty
-- and no trailing newlines. Drop only the shared leading lines.
def appendMerge : List Nat → List Nat → List Nat
  | [], r => r
  | l, [] => l
  | x::xs, y::ys => if x = y then x :: appendMerge xs ys else (y::ys) ++ (x::xs)

theorem duplicate (x y : Nat) (h : x ≠ y) :
    appendMerge [x] (appendMerge [x] [y]) = [y,x,x] := by
  simp [appendMerge, h]

-- tfidf.ts: two distinct one-unit matches with no sentence breaks.
-- Candidate windows start 35 units before a match. Equal scores keep first.
def covers (start a b : Nat) : Bool :=
  start <= a && b < start + 120

def candidates (a b : Nat) := [a-35, b-35]
#eval (List.range 120).filter fun gap =>
  covers 60 60 (60+gap) && !(candidates 60 (60+gap)).any (fun s => covers s 60 (60+gap))

example : covers 60 60 150 = true ∧
    (candidates 60 150).any (fun s => covers s 60 150) = false := by decide

-- The cache theorem applies per file. Reject other files before warming.
def warmFile (current incoming : Nat) (c : Cache) (v : Nat) :=
  if current = incoming then warm c v else c

theorem safeFile (f g v : Nat) (c : Cache) (h : consistent c) :
    consistent (warmFile f g c v) ∧ (f ≠ g → warmFile f g c v = c) := by
  by_cases e : f = g
  · simp [warmFile, e, safeWarm c v h]
  · simp [warmFile, e, h]

-- After the common prefix, the local block is a list of complete lines.
def appendOnce (localLines remote : List Nat) :=
  if remote.drop (remote.length - localLines.length) = localLines then remote else remote ++ localLines

theorem replay (l r : List Nat) :
    appendOnce l (appendOnce l r) = appendOnce l r := by
  unfold appendOnce
  split
  · simp_all
  · simp

-- For two one-unit hits, any snapped start inside the permitted interval works.
theorem fullWindow (a b s : Nat) (lo : b+1-120 ≤ s) (hi : s ≤ a) :
    covers s a b = true := by
  simp [covers]
  omega
end DiaryCounterexamples
