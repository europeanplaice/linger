namespace S3UnverifiedOnSwitch

structure DriveMeta where
  fileId : Nat
  version : Nat
  deriving DecidableEq

structure S3Head where
  fileId : Nat
  version : Nat
  deriving DecidableEq

/-- True when Drive and S3 hold the exact same fileId and version. -/
def remoteSynced (d : DriveMeta) (s : S3Head) : Prop :=
  d.fileId = s.fileId ∧ d.version = s.version

inductive LookupStatus where
  | synced
  | pending
  | unconfirmed
  | unverified
  | unverifiedConflict
  | transientError
  deriving DecidableEq

/-- Models the core checkEntryStatus decision in src/api/s3Settings.ts:635-668
    for non-config-error, non-backfill paths. -/
def checkEntryStatus
    (reqVersion : Nat)
    (reqFileId : Option Nat)
    (driveResult : Option (Option DriveMeta))
    (s3Result : Option (Option S3Head)) : LookupStatus :=
  match s3Result with
  | none => .transientError
  | some head =>
    match driveResult with
    | none => .transientError
    | some none => .unverified
    | some (some dm) =>
      let idMismatch :=
        match reqFileId with
        | none => false
        | some fid => fid != dm.fileId
      if idMismatch || (reqVersion != dm.version) then
        .unverified
      else
        match head with
        | none => .unconfirmed
        | some h =>
          if h.fileId != dm.fileId || h.version > dm.version then
            .unverifiedConflict
          else if h.version == dm.version then
            .synced
          else
            .unconfirmed

/-- Models useEntryBackupStatus.ts:141-143 polling exhaustion. -/
def effectivePollStatus (lookup : LookupStatus) (exhausted : Bool) : LookupStatus :=
  match lookup with
  | .transientError => if exhausted then .unverified else .pending
  | .pending => if exhausted then .unverified else .pending
  | other => other

/-- 1. When the client passes a stale version (e.g. from useDiary memory cache),
       checkEntryStatus immediately returns `?` (unverified) even though Drive and S3 are synced. -/
theorem stale_client_version_yields_unverified
    (d : DriveMeta) (s : S3Head) (reqVersion : Nat) (reqFileId : Option Nat)
    (_hSync : remoteSynced d s)
    (hVerNe : reqVersion ≠ d.version) :
    checkEntryStatus reqVersion reqFileId (some (some d)) (some (some s)) = .unverified := by
  unfold checkEntryStatus
  simp [hVerNe]

/-- 2. When the client passes a stale fileId (e.g. entry was recreated/replaced),
       checkEntryStatus immediately returns `?` (unverified) even though Drive and S3 are synced. -/
theorem stale_client_file_id_yields_unverified
    (d : DriveMeta) (s : S3Head) (reqVersion reqFileId : Nat)
    (_hSync : remoteSynced d s)
    (hIdNe : reqFileId ≠ d.fileId) :
    checkEntryStatus reqVersion (some reqFileId) (some (some d)) (some (some s)) = .unverified := by
  unfold checkEntryStatus
  simp [hIdNe]

/-- 3. When Drive metadata lookup temporarily returns none (e.g. 404/eventual consistency),
       checkEntryStatus returns `?` (unverified) even though S3 holds the object. -/
theorem missing_drive_meta_yields_unverified
    (s : S3Head) (reqVersion : Nat) (reqFileId : Option Nat) :
    checkEntryStatus reqVersion reqFileId (some none) (some (some s)) = .unverified := by
  rfl

/-- 4. Models the EntryEditor date-switch race with useEntryBackupStatus's
       s3BackupEnabled effect (useEntryBackupStatus.ts:193-209).
       Before EntryEditor's load effect clears baseVersion, currentDateRef is already
       entry B while baseVersionRef is still entry A's version. -/
structure EditorCommitState where
  currentDate : Nat
  staleBaseVersion : Nat
  fileIdRef : Option Nat
  deriving DecidableEq

def s3EnabledEffectPoll (st : EditorCommitState) (driveOf : Nat → DriveMeta) (s3Of : Nat → S3Head) : LookupStatus :=
  checkEntryStatus st.staleBaseVersion st.fileIdRef (some (some (driveOf st.currentDate))) (some (some (s3Of st.currentDate)))

theorem entry_switch_cross_entry_poll_yields_unverified
    (dateB : Nat) (verA : Nat) (driveOf : Nat → DriveMeta) (s3Of : Nat → S3Head)
    (_hSyncB : remoteSynced (driveOf dateB) (s3Of dateB))
    (hCrossVer : verA ≠ (driveOf dateB).version) :
    s3EnabledEffectPoll ⟨dateB, verA, none⟩ driveOf s3Of = .unverified := by
  unfold s3EnabledEffectPoll checkEntryStatus
  simp [hCrossVer]

/-- Concrete witness of the entry-switch cross-entry race:
    moving from entry A (version 7) to entry B (version 3, synced on Drive & S3)
    while s3BackupEnabled flips null -> true emits `?` (unverified). -/
theorem entry_switch_concrete_counterexample :
    ∃ (dB : DriveMeta) (sB : S3Head) (verA : Nat),
      remoteSynced dB sB ∧
      checkEntryStatus verA none (some (some dB)) (some (some sB)) = .unverified := by
  refine ⟨⟨200, 3⟩, ⟨200, 3⟩, 7, ?_, ?_⟩
  · simp [remoteSynced]
  · decide

/-- 5. Transient lookup errors (STS/S3/Drive timeout, throttling, 5xx) turn into `?`
       once S3_POLL_DELAYS_MS is exhausted, even when Drive and S3 are synced. -/
theorem transient_error_exhausted_yields_unverified
    (d : DriveMeta) (s : S3Head) (reqVersion : Nat) (reqFileId : Option Nat) :
    effectivePollStatus (checkEntryStatus reqVersion reqFileId (some (some d)) none) true = .unverified ∧
    effectivePollStatus (checkEntryStatus reqVersion reqFileId none (some (some s))) true = .unverified := by
  simp [checkEntryStatus, effectivePollStatus]

/-- 6. When remote is synced and client identity/version match with successful lookups,
       checkEntryStatus always returns synced (never `?`). -/
theorem matching_client_always_synced
    (d : DriveMeta) (s : S3Head) (reqFileId : Option Nat)
    (hSync : remoteSynced d s)
    (hIdOk : reqFileId = none ∨ reqFileId = some d.fileId) :
    checkEntryStatus d.version reqFileId (some (some d)) (some (some s)) = .synced := by
  rcases hSync with ⟨hId, hVer⟩
  rcases hIdOk with hNone | hSome
  · subst hNone
    simp [checkEntryStatus, hId, hVer]
  · subst hSome
    simp [checkEntryStatus, hId, hVer]

/-- 7. Characterization: when remote is synced and both lookups succeed,
       `?` (unverified) occurs iff the client passed a mismatched version or fileId. -/
theorem unverified_iff_client_mismatch_when_synced
    (d : DriveMeta) (s : S3Head) (reqVersion : Nat) (reqFileId : Option Nat)
    (hSync : remoteSynced d s) :
    checkEntryStatus reqVersion reqFileId (some (some d)) (some (some s)) = .unverified ↔
      (reqVersion ≠ d.version ∨ ∃ fid, reqFileId = some fid ∧ fid ≠ d.fileId) := by
  rcases hSync with ⟨hId, hVer⟩
  cases reqFileId with
  | none =>
    by_cases hv : reqVersion = d.version
    · simp [checkEntryStatus, hId, hVer, hv]
    · simp [checkEntryStatus, hId, hVer]
  | some fid =>
    by_cases hf : fid = d.fileId
    · by_cases hv : reqVersion = d.version
      · simp [checkEntryStatus, hId, hVer, hf, hv]
      · simp [checkEntryStatus, hId, hVer, hf]
    · rw [hId] at hf
      simp [checkEntryStatus, hId, hVer, hf]

/-- 8. Secondary race in activeChecks (src/api/s3Settings.ts:543-562) during fast A -> B -> A:
       if A's aborted entry is still in activeChecks before its finally microtask runs,
       the second open of A reuses an aborted controller and stops polling in `pending`. -/
structure ActiveCheckEntry where
  refs : Nat
  controllerAborted : Bool
  finallyRan : Bool
  deriving DecidableEq

def onLeaveA (e : ActiveCheckEntry) : ActiveCheckEntry :=
  let refs' := e.refs - 1
  { refs := refs', controllerAborted := e.controllerAborted || (refs' == 0), finallyRan := false }

def onReenterA (e : ActiveCheckEntry) : ActiveCheckEntry :=
  { e with refs := e.refs + 1 }

theorem fast_aba_reuses_aborted_check :
    let e0 : ActiveCheckEntry := ⟨1, false, false⟩
    let e1 := onLeaveA e0
    let e2 := onReenterA e1
    e2.finallyRan = false ∧ e2.refs = 1 ∧ e2.controllerAborted = true := by
  decide

/-- Fixed guard in useEntryBackupStatus.ts: s3BackupEnabled === true only restarts
    when activeTarget matches both currentDate and baseVersion. -/
def guardedS3EnabledEffectPoll
    (activeTarget : Option (Nat × Nat))
    (st : EditorCommitState)
    (driveOf : Nat → DriveMeta)
    (s3Of : Nat → S3Head) : Option LookupStatus :=
  match activeTarget with
  | none => none
  | some (activeDate, activeVer) =>
    if activeDate == st.currentDate && activeVer == st.staleBaseVersion then
      some (s3EnabledEffectPoll st driveOf s3Of)
    else
      none

/-- During an A -> B switch before B is loaded, activeTarget still points at A,
    so the guarded effect never emits a cross-entry unverified poll for B. -/
theorem guarded_effect_blocks_cross_entry_switch
    (dateA dateB verA : Nat) (driveOf : Nat → DriveMeta) (s3Of : Nat → S3Head)
    (hDiff : dateA ≠ dateB) :
    guardedS3EnabledEffectPoll (some (dateA, verA)) ⟨dateB, verA, none⟩ driveOf s3Of = none := by
  unfold guardedS3EnabledEffectPoll
  simp [hDiff]

/-- Fixed activeChecks lifecycle in src/api/s3Settings.ts: when refs drops to 0,
    the entry is removed synchronously before aborting, so re-entering A starts
    a fresh, non-aborted check. -/
structure ActiveCheckMap where
  present : Bool
  entry : ActiveCheckEntry
  deriving DecidableEq

def onLeaveACleanup (m : ActiveCheckMap) : ActiveCheckMap :=
  let refs' := m.entry.refs - 1
  if refs' == 0 then
    { present := false, entry := { m.entry with refs := 0, controllerAborted := true } }
  else
    { m with entry := { m.entry with refs := refs' } }

def onReenterACleanup (m : ActiveCheckMap) : ActiveCheckMap :=
  if m.present && !m.entry.controllerAborted then
    { m with entry := { m.entry with refs := m.entry.refs + 1 } }
  else
    { present := true, entry := { refs := 1, controllerAborted := false, finallyRan := false } }

theorem fixed_aba_starts_fresh_non_aborted_check :
    let m0 : ActiveCheckMap := ⟨true, ⟨1, false, false⟩⟩
    let m1 := onLeaveACleanup m0
    let m2 := onReenterACleanup m1
    m1.present = false ∧ m2.present = true ∧ m2.entry.refs = 1 ∧ m2.entry.controllerAborted = false := by
  decide

/-- 9. handleS3Retry finally guard (useEntryBackupStatus.ts:235):
       without checking token === currentToken, an older retry finishing after
       A -> B -> A clears the spinner of A's new retry. -/
structure RetryState where
  currentDate : Nat
  currentToken : Nat
  retrying : Bool
  deriving DecidableEq

def finishRetryNaive (s : RetryState) (retryDate : Nat) : RetryState :=
  if s.currentDate == retryDate then { s with retrying := false } else s

def finishRetryGuarded (s : RetryState) (retryDate retryToken : Nat) : RetryState :=
  if retryToken == s.currentToken && s.currentDate == retryDate then
    { s with retrying := false }
  else
    s

theorem naive_retry_finally_clears_new_spinner :
    let s : RetryState := ⟨1, 3, true⟩
    (finishRetryNaive s 1).retrying = false := by
  decide

theorem fixed_retry_finally_preserves_new_spinner
    (s : RetryState) (retryDate retryToken : Nat)
    (hNew : retryToken ≠ s.currentToken)
    (hBusy : s.retrying = true) :
    (finishRetryGuarded s retryDate retryToken).retrying = true := by
  unfold finishRetryGuarded
  simp [hNew, hBusy]

/-- 10. resetBackup clears both status and issue so stale conflict/error labels
        never carry over to the next entry. -/
structure BackupBadgeState where
  status : Option LookupStatus
  issue : Option Nat
  retrying : Bool
  deriving DecidableEq

def resetBackupFixed (_s : BackupBadgeState) : BackupBadgeState :=
  { status := none, issue := none, retrying := false }

theorem reset_backup_clears_stale_issue (s : BackupBadgeState) :
    (resetBackupFixed s).status = none ∧ (resetBackupFixed s).issue = none ∧ (resetBackupFixed s).retrying = false := by
  simp [resetBackupFixed]

/-- 11. Extra debounce (400ms after the 300ms Drive prefetch) skips STS calls
        when the user pages away within 700ms. -/
def prefetchStsCalls (dwellMs : Nat) (aborted : Bool) : Nat :=
  if aborted || dwellMs < 700 then 0 else 1

theorem rapid_paging_skips_s3_prefetch_sts (dwellMs : Nat) (aborted : Bool)
    (h : aborted = true ∨ dwellMs < 700) :
    prefetchStsCalls dwellMs aborted = 0 := by
  rcases h with ha | hd
  · simp [prefetchStsCalls, ha]
  · simp [prefetchStsCalls, hd]

end S3UnverifiedOnSwitch
