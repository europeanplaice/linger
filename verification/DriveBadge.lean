import Std
namespace DriveBadge
-- Render decisions for one account. "waiting" includes the first frame
-- after date changes, even if the old version is still available.
inductive Badge where
  | hidden | logo | synced | pending | failed
  deriving DecidableEq
open Badge

def render (prev waiting : Bool) (resolved : Badge) :=
  if waiting then (if prev then logo else hidden) else resolved

def memory (prev : Bool) (b : Badge) :=
  if b = logo then prev else decide (b = synced)

theorem noStaleCheck (p : Bool) (old : Badge) :
    render p true old ≠ synced := by cases p <;> simp [render]

theorem noStartupLogo (old : Badge) : render false true old = hidden := rfl

theorem settled (p : Bool) (b : Badge) : render p false b = b := rfl

-- Any number of pending frames, including direction reversals.
def stable : Bool → List Badge → Bool
  | prev, [] => decide (render prev false synced = synced) && prev
  | prev, old :: rest =>
    let b := render prev true old
    decide (b = logo) && stable (memory prev b) rest

theorem savedPath (frames : List Badge) : stable true frames = true := by
  induction frames with
  | nil => rfl
  | cons _ _ ih => exact ih
end DriveBadge
