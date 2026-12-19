import Std

namespace GoogleInterruption
-- src/api/auth.ts googlePopup, src/hooks/useAuth.ts beginSetup and
-- PasskeyGate.tsx. One attempt, unchanged auth revision, timers run on time.
-- Each tick is 250 ms. No callback after interruption. A denial page
-- without a completion message is indistinguishable from an open popup.
inductive State where
  | waiting (ticks : Nat)
  | ready
  deriving DecidableEq, Repr

def start (blocked : Bool) : State := if blocked then .ready else .waiting 0

def tick (channel closed : Bool) : State → State
  | .ready => .ready
  | .waiting n =>
    if (!channel && closed) || (n + 1 >= 1200) then .ready else .waiting (n+1)

def run (channel closed : Bool) (s : State) : Nat → State
  | 0 => s
  | n+1 => tick channel closed (run channel closed s n)

def backOrRetry : State → Bool
  | .ready => true
  | .waiting _ => false

theorem blocked : backOrRetry (start true) = true := rfl

theorem fallback (n : Nat) : tick false true (.waiting n) = .ready := by
  simp [tick]

-- k polls elapsed before interruption. Covers both closure and denial.
theorem waitingWithoutCancel (closed : Bool) (k n : Nat) (h : k+n < 1200) :
    run true closed (.waiting k) n = .waiting (k+n) := by
  induction n with
  | zero => rfl
  | succ n ih =>
    rw [run, ih (by omega)]
    simp [tick, Nat.add_assoc, h]

example : backOrRetry (run true true (start false) 1199) = false := by
  rw [show start false = .waiting 0 from rfl, waitingWithoutCancel true 0 1199 (by decide)]
  rfl

theorem deadline (closed : Bool) (k : Nat) (h : k < 1200) :
    run true closed (.waiting k) (1200-k) = .ready := by
  rw [show 1200-k = (1199-k)+1 by omega, run, waitingWithoutCancel closed k (1199-k) (by omega)]
  rw [show k+(1199-k) = 1199 by omega]
  simp [tick]

-- Explicit cancellation in PasskeyGate invalidates the current auth revision.
structure Attempt where
  revision : Nat
  state : State
  deriving DecidableEq

def cancel (a : Attempt) : Attempt :=
  match a.state with
  | .waiting _ => ⟨a.revision + 1, .ready⟩
  | .ready => a

def retry (a : Attempt) : Attempt := ⟨a.revision + 1, .waiting 0⟩

def complete (source : Nat) (a : Attempt) : Attempt :=
  if source = a.revision then ⟨source, .ready⟩ else a

theorem cancelRestoresControls (a : Attempt) :
    backOrRetry (cancel a).state = true := by
  cases a with
  | mk rev state => cases state <;> rfl

theorem staleResultIgnored (rev ticks : Nat) :
    let stopped := cancel ⟨rev, .waiting ticks⟩
    complete rev stopped = stopped ∧
    complete rev (retry stopped) = retry stopped := by
  have stale : rev ≠ rev + 1 + 1 := by omega
  simp [cancel, complete, retry, stale]

end GoogleInterruption
