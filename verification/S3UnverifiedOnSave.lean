namespace S3UnverifiedOnSave

structure DriveMeta where
  fileId : Nat
  version : Nat
  deriving DecidableEq

structure S3Head where
  fileId : Nat
  version : Nat
  deriving DecidableEq

inductive BackfillState where
  | none
  | failed
  | active
  | inactive
  deriving DecidableEq

inductive LookupStatus where
  | synced
  | pending
  | unconfirmed
  | unverified
  | unverifiedConflict
  | failed
  | backfilling
  | transientError
  deriving DecidableEq

/-- Total delay of S3_POLL_DELAYS_MS = [1000, 2000, 3000, 5000, 7000, 9000] in ms. -/
def pollBudgetMs : Nat := 1000 + 2000 + 3000 + 5000 + 7000 + 9000

/-- Grace window in checkEntryStatus (src/api/s3Settings.ts:690). -/
def pendingGraceMs : Int := 20000

/-- Models the client-clock grace check: Date.now() - Date.parse(since) < 20_000,
    where `skewMs = serverClockMs - clientClockMs` (positive means client clock is behind). -/
def clientClockGraceActive (elapsedMs : Nat) (skewMs : Int) : Bool :=
  decide ((elapsedMs : Int) - skewMs < pendingGraceMs)

/-- Models checkEntryStatus in src/api/s3Settings.ts:634-691 after an entry update (hasSince = true). -/
def checkEntryStatusOnSave
    (savedVersion : Nat)
    (savedFileId : Nat)
    (hasSince : Bool)
    (graceActive : Bool)
    (backfill : BackfillState)
    (driveResult : Option (Option DriveMeta))
    (s3Result : Option (Option S3Head)) : LookupStatus :=
  match s3Result with
  | none => .transientError
  | some head =>
    match driveResult with
    | none => .transientError
    | some none => .unverified
    | some (some dm) =>
      if dm.fileId != savedFileId || dm.version != savedVersion then
        .unverified
      else
        match head with
        | some h =>
          if h.fileId != dm.fileId || h.version > dm.version then
            .unverifiedConflict
          else if h.version == dm.version then
            .synced
          else
            match backfill with
            | .failed => .failed
            | .active => .backfilling
            | .inactive => .unverified
            | .none => if hasSince && graceActive then .pending else .unconfirmed
        | none =>
          match backfill with
          | .failed => .failed
          | .active => .backfilling
          | .inactive => .unverified
          | .none => if hasSince && graceActive then .pending else .unconfirmed

/-- Models useEntryBackupStatus.ts:120, 145-147 polling exhaustion. -/
def effectivePollStatus (lookup : LookupStatus) (exhausted : Bool) : LookupStatus :=
  match lookup with
  | .transientError => if exhausted then .unverified else .pending
  | .pending => if exhausted then .unverified else .pending
  | other => other

-- =========================================================================
-- Part 1: Exact proofs of why `?` (unverified) happens after an entry update
-- =========================================================================

/-- Cause 1a: If Drive metadata lookup temporarily returns a stale version
    (e.g. replication lag) after saving, checkEntryStatusOnSave returns `?`
    immediately even when S3 already holds the new version and grace is active. -/
theorem stale_drive_version_after_save_yields_unverified
    (savedFileId savedVer staleVer : Nat)
    (hStale : staleVer ≠ savedVer)
    (head : Option S3Head)
    (backfill : BackfillState) :
    effectivePollStatus
      (checkEntryStatusOnSave savedVer savedFileId true true backfill
        (some (some ⟨savedFileId, staleVer⟩)) (some head))
      false = .unverified := by
  unfold checkEntryStatusOnSave effectivePollStatus
  simp [hStale]

/-- Cause 1b: If Drive metadata lookup returns none (e.g. list index lag)
    after saving, checkEntryStatusOnSave returns `?` immediately. -/
theorem missing_drive_meta_after_save_yields_unverified
    (savedFileId savedVer : Nat)
    (head : Option S3Head)
    (backfill : BackfillState) :
    effectivePollStatus
      (checkEntryStatusOnSave savedVer savedFileId true true backfill
        (some none) (some head))
      false = .unverified := by
  rfl

/-- Cause 1c: If a newer version lands on Drive before the poll completes,
    the old save's poll immediately returns `?`. -/
theorem newer_drive_version_yields_unverified
    (savedFileId savedVer : Nat)
    (head : Option S3Head)
    (backfill : BackfillState) :
    checkEntryStatusOnSave savedVer savedFileId true true backfill
      (some (some ⟨savedFileId, savedVer + 1⟩)) (some head) = .unverified := by
  unfold checkEntryStatusOnSave
  simp

/-- Cause 2: Transient lookup error on the final poll attempt exhausts retries into `?`. -/
theorem transient_error_exhausted_after_save_yields_unverified
    (savedFileId savedVer : Nat)
    (backfill : BackfillState)
    (driveResult : Option (Option DriveMeta))
    (head : Option S3Head) :
    effectivePollStatus
      (checkEntryStatusOnSave savedVer savedFileId true true backfill driveResult none)
      true = .unverified ∧
    effectivePollStatus
      (checkEntryStatusOnSave savedVer savedFileId true true backfill none (some head))
      true = .unverified := by
  simp [checkEntryStatusOnSave, effectivePollStatus]

/-- Cause 3: When the browser clock lags Drive's server clock by > 7000 ms,
    the 20s grace check is still true at the final poll (27000 ms), so a missing
    S3 mirror returns `pending` and exhaustion turns it into `?` (unverified)
    instead of `unconfirmed` (which triggers automatic repair retry). -/
theorem clock_skew_suppresses_unconfirmed_and_yields_unverified
    (savedFileId savedVer : Nat)
    (skewMs : Int)
    (hSkew : skewMs > 7000) :
    clientClockGraceActive pollBudgetMs skewMs = true ∧
    effectivePollStatus
      (checkEntryStatusOnSave savedVer savedFileId true
        (clientClockGraceActive pollBudgetMs skewMs)
        .none
        (some (some ⟨savedFileId, savedVer⟩))
        (some none))
      true = .unverified := by
  have hGrace : clientClockGraceActive pollBudgetMs skewMs = true := by
    unfold clientClockGraceActive pollBudgetMs pendingGraceMs
    simp
    omega
  refine ⟨hGrace, ?_⟩
  simp [checkEntryStatusOnSave, effectivePollStatus, hGrace]

/-- Concrete witness: a client clock 8 seconds behind Drive turns a slow mirror
    at t = 27s into `?` (unverified) instead of `unconfirmed`. -/
theorem clock_skew_8s_concrete_witness :
    clientClockGraceActive pollBudgetMs 8000 = true ∧
    effectivePollStatus
      (checkEntryStatusOnSave 6 100 true
        (clientClockGraceActive pollBudgetMs 8000)
        .none
        (some (some ⟨100, 6⟩))
        (some none))
      true = .unverified := by
  decide

/-- Cause 4: An inactive unfinished backfillProgress containing the date
    turns an unsynced post-save check into `?` (unverified). -/
theorem inactive_backfill_after_save_yields_unverified
    (savedFileId savedVer : Nat)
    (graceActive : Bool) :
    checkEntryStatusOnSave savedVer savedFileId true graceActive
      .inactive
      (some (some ⟨savedFileId, savedVer⟩))
      (some none) = .unverified := by
  simp [checkEntryStatusOnSave]

-- =========================================================================
-- Part 2: Verification of proposed fixes
-- =========================================================================

/-- Fix A: During the save grace window (hasSince && graceActive),
    a missing or stale Drive metadata read retries as `pending` instead of
    immediately terminating in `?` (unverified). -/
def checkEntryStatusFixed
    (savedVersion : Nat)
    (savedFileId : Nat)
    (hasSince : Bool)
    (graceActive : Bool)
    (backfill : BackfillState)
    (driveResult : Option (Option DriveMeta))
    (s3Result : Option (Option S3Head)) : LookupStatus :=
  match s3Result with
  | none => .transientError
  | some head =>
    match driveResult with
    | none => .transientError
    | some none =>
      if hasSince && graceActive then .pending else .unverified
    | some (some dm) =>
      if dm.fileId != savedFileId || dm.version != savedVersion then
        if hasSince && graceActive then .pending else .unverified
      else
        match head with
        | some h =>
          if h.fileId != dm.fileId || h.version > dm.version then
            .unverifiedConflict
          else if h.version == dm.version then
            .synced
          else
            match backfill with
            | .failed => .failed
            | .active => .backfilling
            | .inactive => .unverified
            | .none => if hasSince && graceActive then .pending else .unconfirmed
        | none =>
          match backfill with
          | .failed => .failed
          | .active => .backfilling
          | .inactive => .unverified
          | .none => if hasSince && graceActive then .pending else .unconfirmed

/-- Fix A prevents stale Drive metadata from immediately terminating in `?`
    while within the save grace window. -/
theorem fix_a_stale_drive_retries_during_grace
    (savedFileId savedVer staleVer : Nat)
    (hStale : staleVer ≠ savedVer)
    (head : Option S3Head)
    (backfill : BackfillState) :
    effectivePollStatus
      (checkEntryStatusFixed savedVer savedFileId true true backfill
        (some (some ⟨savedFileId, staleVer⟩)) (some head))
      false = .pending := by
  unfold checkEntryStatusFixed effectivePollStatus
  simp [hStale]

/-- Fix B: Local monotonic elapsed time eliminates clock skew completely. -/
def monotonicGraceActive (elapsedMs : Nat) : Bool :=
  decide ((elapsedMs : Int) < pendingGraceMs)

/-- With monotonic elapsed time, at the final poll (27000 ms) the grace window
    is always expired regardless of any server/client clock skew, so a missing
    mirror yields `unconfirmed` (allowing auto-retry) instead of `?`. -/
theorem fix_b_monotonic_always_reaches_unconfirmed
    (savedFileId savedVer : Nat) :
    monotonicGraceActive pollBudgetMs = false ∧
    effectivePollStatus
      (checkEntryStatusFixed savedVer savedFileId true
        (monotonicGraceActive pollBudgetMs)
        .none
        (some (some ⟨savedFileId, savedVer⟩))
        (some none))
      true = .unconfirmed := by
  have hGrace : monotonicGraceActive pollBudgetMs = false := by
    decide
  refine ⟨hGrace, ?_⟩
  simp [checkEntryStatusFixed, effectivePollStatus, hGrace]

/-- Monotonic grace matches the poll budget: 20000 < 27000. -/
theorem poll_budget_exceeds_grace : (pollBudgetMs : Int) > pendingGraceMs := by
  decide

end S3UnverifiedOnSave
