-- Formal model of silent PWA updates:
--   1. Native waiting activates when all controlled windows close.
--   2. A single clean window resuming after `hiddenDuration >= threshold`
--      may request `linger-skip-waiting` and reload once.
--   3. Models the two async races that require cache retention and a
--      cleanliness recheck on `controllerchange`.

structure Release where
  ready : Bool
  generation : Nat
deriving DecidableEq

structure ClientState where
  windows : Nat             -- controlled windows (tabs + PWAs)
  hiddenDuration : Nat      -- elapsed hidden duration before resume
  threshold : Nat           -- minimum away duration to reload (e.g. 30 min)
  dirtyOrSyncing : Bool     -- unsaved draft, IME composing, or local mode
  alreadyRefreshing : Bool  -- reload-loop guard
deriving DecidableEq

structure UpdateResult where
  active : Release
  reloaded : Bool
deriving DecidableEq

def canSilentSkip (candidate : Release) (s : ClientState) : Bool :=
  candidate.ready
    && s.windows == 1
    && s.hiddenDuration >= s.threshold
    && !s.dirtyOrSyncing
    && !s.alreadyRefreshing

def step (old candidate : Release) (s : ClientState) : UpdateResult :=
  if candidate.ready && s.windows == 0 then
    { active := candidate, reloaded := false }
  else if canSilentSkip candidate s then
    { active := candidate, reloaded := true }
  else
    { active := old, reloaded := false }

-- Failed install never activates.
theorem failedInstall (old candidate : Release) (s : ClientState)
    (h : candidate.ready = false) :
    (step old candidate s).active = old := by
  simp [step, canSilentSkip, h]

-- Active release is always ready (availability invariant).
theorem alwaysReady (old candidate : Release) (s : ClientState)
    (h : old.ready = true) :
    (step old candidate s).active.ready = true := by
  unfold step
  split
  · rename_i hc
    simp at hc
    exact hc.1
  · split
    · rename_i hs
      simp [canSilentSkip] at hs
      exact hs.1.1.1.1
    · exact h

-- Never reloads when the user has unsaved edits or local mode is active.
theorem neverReloadWhenDirty (old candidate : Release) (s : ClientState)
    (h : s.dirtyOrSyncing = true) :
    (step old candidate s).reloaded = false := by
  simp [step, canSilentSkip, h]
  split <;> rfl

-- Never reloads on quick app switching (hiddenDuration < threshold).
theorem neverReloadWhenShortAway (old candidate : Release) (s : ClientState)
    (h : s.hiddenDuration < s.threshold) :
    (step old candidate s).reloaded = false := by
  have hge : ¬ (s.hiddenDuration >= s.threshold) := Nat.not_le.mpr h
  simp [step, canSilentSkip, hge]
  split <;> rfl

-- Never triggers a second reload in the same page lifecycle.
theorem neverReloadLoop (old candidate : Release) (s : ClientState)
    (h : s.alreadyRefreshing = true) :
    (step old candidate s).reloaded = false := by
  simp [step, canSilentSkip, h]
  split <;> rfl

-- Assuming atomic window check, >= 2 controlled windows never switch or reload.
theorem retainWhileMultipleWindows (old candidate : Release) (s : ClientState)
    (h : s.windows >= 2) :
    step old candidate s = { active := old, reloaded := false } := by
  have h0 : ¬ (s.windows == 0) = true := by
    simp only [beq_iff_eq]
    omega
  have h1 : ¬ (s.windows == 1) = true := by
    simp only [beq_iff_eq]
    omega
  simp [step, canSilentSkip, h0, h1]

-- Native fallback activates when all controlled windows close.
theorem activateWhenAllClosed (old candidate : Release) (s : ClientState)
    (hr : candidate.ready = true) (hw : s.windows = 0) :
    step old candidate s = { active := candidate, reloaded := false } := by
  simp [step, hr, hw]

-- Liveness: when all safety guards hold on a single resumed window,
-- the candidate activates and triggers exactly one reload.
theorem activateAndReloadWhenSafe (old candidate : Release) (s : ClientState)
    (hr : candidate.ready = true)
    (hw : s.windows = 1)
    (hdur : s.hiddenDuration >= s.threshold)
    (hclean : s.dirtyOrSyncing = false)
    (hguard : s.alreadyRefreshing = false) :
    step old candidate s = { active := candidate, reloaded := true } := by
  simp [step, canSilentSkip, hr, hw, hdur, hclean, hguard]

-- Race 1: deleting the previous release cache immediately during `activate`
-- can break a second window that opened between `matchAll` and `skipWaiting`.
structure CacheWorld where
  oldGen : Nat
  newGen : Nat
  keepOldCache : Bool
  otherWindowOnOld : Bool
  otherWindowChunkOk : Bool

def afterActivateDelete (keepOldCache otherWindowOnOld : Bool) (oldGen newGen : Nat) : CacheWorld :=
  { oldGen := oldGen
    newGen := newGen
    keepOldCache := keepOldCache
    otherWindowOnOld := otherWindowOnOld
    otherWindowChunkOk := !otherWindowOnOld || keepOldCache }

theorem raceBreaksOtherWindowWithoutCacheRetention :
    ∃ oldGen newGen,
      (afterActivateDelete false true oldGen newGen).otherWindowChunkOk = false := by
  exact ⟨1, 2, rfl⟩

theorem cacheRetentionProtectsRacedWindow (oldGen newGen : Nat) (otherWindowOnOld : Bool) :
    (afterActivateDelete true otherWindowOnOld oldGen newGen).otherWindowChunkOk = true := by
  simp [afterActivateDelete]

-- Race 2: a late `controllerchange` arriving after the user starts editing
-- must recheck `dirtyOrSyncing` before calling `window.location.reload()`.
def onControllerChangeNoRecheck (alreadyRefreshing : Bool) : Bool :=
  !alreadyRefreshing

def onControllerChangeWithRecheck (dirtyOrSyncing alreadyRefreshing : Bool) : Bool :=
  !dirtyOrSyncing && !alreadyRefreshing

theorem lateControllerChangeWithoutRecheckIsUnsafe :
    ∃ dirty alreadyRefreshing,
      dirty = true ∧ onControllerChangeNoRecheck alreadyRefreshing = true := by
  exact ⟨true, false, rfl, rfl⟩

theorem controllerChangeWithRecheckProtectsDirty (alreadyRefreshing : Bool) :
    onControllerChangeWithRecheck true alreadyRefreshing = false := by
  simp [onControllerChangeWithRecheck]
