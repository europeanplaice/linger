import Std

namespace EntrySwitchSync

structure EntryKey where
  account : Nat
  date : Nat
  fileId : Nat
  version : Nat
  deriving DecidableEq

structure RequestCost where
  settings : Nat
  sts : Nat
  s3Head : Nat
  driveMeta : Nat
  deriving DecidableEq

def totalCost (c : RequestCost) : Nat :=
  c.settings + c.sts + c.s3Head + c.driveMeta

inductive S3Badge where
  | hidden
  | checking
  | synced
  deriving DecidableEq

structure State where
  active : EntryKey
  s3Badge : S3Badge
  s3Verified : EntryKey → Bool
  settingsCached : Bool
  s3TtlFresh : EntryKey → Bool

-- Optimized switch policy implemented in useEntryBackupStatus and s3Settings.
-- STS credentials are intentionally never cached.
def cachedSwitch (s : State) (next : EntryKey) : State × RequestCost :=
  if s.s3Verified next && s.s3TtlFresh next then
    ({ s with active := next, s3Badge := .synced },
     { settings := 0, sts := 0, s3Head := 0, driveMeta := 0 })
  else
    let settingsCost := if s.settingsCached then 0 else 1
    ({ s with active := next, s3Badge := .checking },
     { settings := settingsCost, sts := 1, s3Head := 1, driveMeta := 1 })

-- Revisiting a freshly verified entry emits 0 network calls and keeps the synced badge.
theorem cached_revisit_zero_cost (s : State) (e : EntryKey)
    (hv : s.s3Verified e = true) (hf : s.s3TtlFresh e = true) :
    let (s', c) := cachedSwitch s e
    s'.s3Badge = .synced ∧ totalCost c = 0 := by
  simp [cachedSwitch, hv, hf, totalCost]

-- A cache miss with cached settings skips the settings GET (cost 3 instead of 4).
theorem cached_miss_skips_settings (s : State) (e : EntryKey)
    (hset : s.settingsCached = true) :
    totalCost (cachedSwitch s e).2 ≤ 3 := by
  unfold cachedSwitch totalCost
  by_cases h : (s.s3Verified e && s.s3TtlFresh e) = true
  · simp [h]
  · simp [h, hset]

-- Invalidating a date removes cached verification for that entry.
def invalidateEntry (s : State) (target : EntryKey) : State :=
  { s with s3Verified := fun k => if k = target then false else s.s3Verified k }

theorem save_invalidates_cached_status (s : State) (e : EntryKey) :
    totalCost (cachedSwitch (invalidateEntry s e) e).2 ≥ 3 := by
  unfold cachedSwitch invalidateEntry totalCost
  simp

structure RemoteWorld where
  driveFileId : Nat
  driveVersion : Nat
  s3FileId : Nat
  s3Version : Nat
  s3Present : Bool
  deriving DecidableEq

def remoteSynced (e : EntryKey) (w : RemoteWorld) : Prop :=
  w.driveFileId = e.fileId ∧ w.driveVersion = e.version ∧
  w.s3Present = true ∧ w.s3FileId = e.fileId ∧ w.s3Version = e.version

theorem cache_sound_when_unmodified (e : EntryKey) (w1 w2 : RemoteWorld)
    (hSynced : remoteSynced e w1) (hSame : w2 = w1) :
    remoteSynced e w2 := by
  subst hSame
  exact hSynced

theorem permanent_cache_unsound_on_external_s3_delete :
    ∃ (e : EntryKey) (w1 w2 : RemoteWorld),
      remoteSynced e w1 ∧ ¬ remoteSynced e w2 := by
  refine ⟨⟨1, 20260501, 10, 5⟩,
          ⟨10, 5, 10, 5, true⟩,
          ⟨10, 5, 10, 5, false⟩, ?_, ?_⟩
  · simp [remoteSynced]
  · simp [remoteSynced]

inductive Availability where
  | unknown | disabled | enabled
  deriving DecidableEq

inductive RecoveryAction where
  | none | showPending | restartPoll
  deriving DecidableEq

def startupEffect (avail : Availability) (hasVersion pollActive statusIsNull : Bool) : RecoveryAction :=
  if !hasVersion then .none
  else if !pollActive && (avail != .enabled || statusIsNull) then .restartPoll
  else if avail != .enabled && statusIsNull then .showPending
  else .none

theorem startup_recovers_null_badge (avail : Availability) (pollActive : Bool)
    (h : ¬(avail = .enabled ∧ pollActive = true)) :
    startupEffect avail true pollActive true ≠ .none := by
  cases avail <;> cases pollActive <;> simp [startupEffect] at h ⊢

theorem startup_never_duplicates_active_poll (avail : Availability) (statusIsNull : Bool) :
    startupEffect avail true true statusIsNull ≠ .restartPoll := by
  cases avail <;> cases statusIsNull <;> simp [startupEffect]

end EntrySwitchSync
