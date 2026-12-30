namespace S3UnverifiedOnCreate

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

/-- Pre-fix lookup: resolveEntryMetaDirect(date, undefined, current=true) ignores caller `fileId`. -/
def currentEntryIgnoringFileId
    (hint : Option Nat)
    (_callerFileId : Option Nat)
    (directGet : Nat → Option DriveMeta)
    (listQuery : Option DriveMeta) : Option DriveMeta :=
  match hint with
  | some hid =>
      match directGet hid with
      | some dm => some dm
      | none => listQuery
  | none => listQuery

/-- Fixed lookup: try DO `hint` first, then caller `fileId` if missing/404, then Drive list query. -/
def currentEntryWithFileIdFallback
    (hint : Option Nat)
    (callerFileId : Option Nat)
    (directGet : Nat → Option DriveMeta)
    (listQuery : Option DriveMeta) : Option DriveMeta :=
  match hint with
  | some hid =>
      match directGet hid with
      | some dm => some dm
      | none =>
          match callerFileId with
          | some fid =>
              if fid == hid then listQuery
              else
                match directGet fid with
                | some dm => some dm
                | none => listQuery
          | none => listQuery
  | none =>
      match callerFileId with
      | some fid =>
          match directGet fid with
          | some dm => some dm
          | none => listQuery
      | none => listQuery

def checkEntryStatusWith
    (lookup : Option Nat → Option Nat → (Nat → Option DriveMeta) → Option DriveMeta → Option DriveMeta)
    (reqVersion : Nat)
    (reqFileId : Option Nat)
    (hasSince : Bool)
    (graceActive : Bool)
    (backfill : BackfillState)
    (hint : Option Nat)
    (directGet : Nat → Option DriveMeta)
    (listQuery : Option DriveMeta)
    (s3Result : Option (Option S3Head)) : LookupStatus :=
  match s3Result with
  | none => .transientError
  | some head =>
      match lookup hint reqFileId directGet listQuery with
      | none => if hasSince && graceActive then .pending else .unverified
      | some dm =>
          let idMismatch :=
            match reqFileId with
            | none => false
            | some fid => fid != dm.fileId
          if idMismatch || (reqVersion != dm.version) then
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

/-- Models silent refresh (e.g. S3_STATUS_UPDATED) in EntryEditor.tsx:
    when `recentSaveSince` is active, `s3Status` is `pending`, and version/fileId are unchanged,
    the active save-scoped poll is preserved instead of resetting `since` to "". -/
def shouldResetOnSilentRefresh
    (hasRecentSaveSince : Bool)
    (isPending : Bool)
    (sameVersion : Bool)
    (sameFileId : Bool) : Bool :=
  !(hasRecentSaveSince && isPending && sameVersion && sameFileId)

-- =========================================================================
-- Part 1: Pre-fix counterexamples
-- =========================================================================

theorem prefix_hint_miss_plus_since_drop_yields_unverified
    (fid ver : Nat)
    (directGet : Nat → Option DriveMeta)
    (_hDirectExists : directGet fid = some ⟨fid, ver⟩)
    (backfill : BackfillState) :
    checkEntryStatusWith currentEntryIgnoringFileId
      ver (some fid) false true backfill none directGet none (some (some ⟨fid, ver⟩)) = .unverified := by
  rfl

theorem prefix_hint_miss_after_grace_yields_unverified
    (fid ver : Nat)
    (directGet : Nat → Option DriveMeta)
    (_hDirectExists : directGet fid = some ⟨fid, ver⟩)
    (backfill : BackfillState) :
    checkEntryStatusWith currentEntryIgnoringFileId
      ver (some fid) true false backfill none directGet none (some (some ⟨fid, ver⟩)) = .unverified := by
  rfl

theorem prefix_version_drift_yields_persistent_unverified
    (fid savedVer liveVer : Nat)
    (hDrift : savedVer ≠ liveVer)
    (backfill : BackfillState) :
    let dm : DriveMeta := ⟨fid, liveVer⟩
    let directGet := fun id => if id == fid then some dm else none
    checkEntryStatusWith currentEntryIgnoringFileId
      savedVer (some fid) true false backfill (some fid) directGet none (some (some ⟨fid, liveVer⟩)) = .unverified ∧
    checkEntryStatusWith currentEntryIgnoringFileId
      savedVer (some fid) false false backfill (some fid) directGet none (some (some ⟨fid, liveVer⟩)) = .unverified := by
  intro dm directGet
  constructor <;> simp [checkEntryStatusWith, currentEntryIgnoringFileId, directGet, dm, hDrift]

theorem inactive_backfill_forces_unverified_during_grace
    (fid ver : Nat) :
    let dm : DriveMeta := ⟨fid, ver⟩
    let directGet := fun id => if id == fid then some dm else none
    checkEntryStatusWith currentEntryIgnoringFileId
      ver (some fid) true true .inactive (some fid) directGet none (some none) = .unverified := by
  intro dm directGet
  simp [checkEntryStatusWith, currentEntryIgnoringFileId, directGet, dm]

-- =========================================================================
-- Part 2: Verified fixes
-- =========================================================================

theorem fixed_hint_miss_with_caller_file_id_is_synced
    (fid ver : Nat)
    (directGet : Nat → Option DriveMeta)
    (hDirectExists : directGet fid = some ⟨fid, ver⟩)
    (hasSince graceActive : Bool)
    (backfill : BackfillState) :
    checkEntryStatusWith currentEntryWithFileIdFallback
      ver (some fid) hasSince graceActive backfill none directGet none (some (some ⟨fid, ver⟩)) = .synced := by
  simp [checkEntryStatusWith, currentEntryWithFileIdFallback, hDirectExists]

theorem fixed_stale_404_hint_falls_back_to_caller_file_id
    (hintId fid ver : Nat)
    (hDiff : fid ≠ hintId)
    (directGet : Nat → Option DriveMeta)
    (hHintMissing : directGet hintId = none)
    (hDirectExists : directGet fid = some ⟨fid, ver⟩)
    (hasSince graceActive : Bool)
    (backfill : BackfillState) :
    checkEntryStatusWith currentEntryWithFileIdFallback
      ver (some fid) hasSince graceActive backfill (some hintId) directGet none (some (some ⟨fid, ver⟩)) = .synced := by
  simp [checkEntryStatusWith, currentEntryWithFileIdFallback, hHintMissing, hDiff, hDirectExists]

theorem fixed_live_hint_still_takes_precedence_over_stale_caller_file_id
    (hintId callerId hintVer callerVer : Nat)
    (hIdNe : callerId ≠ hintId)
    (directGet : Nat → Option DriveMeta)
    (hHintLive : directGet hintId = some ⟨hintId, hintVer⟩) :
    currentEntryWithFileIdFallback (some hintId) (some callerId) directGet none = some ⟨hintId, hintVer⟩ := by
  have _ := hIdNe
  have _ := callerVer
  simp [currentEntryWithFileIdFallback, hHintLive]

theorem fixed_silent_refresh_keeps_active_save_poll :
    shouldResetOnSilentRefresh true true true true = false := by
  rfl

theorem fixed_silent_refresh_still_rechecks_terminal_or_changed_entry :
    shouldResetOnSilentRefresh true false true true = true ∧
    shouldResetOnSilentRefresh true true false true = true ∧
    shouldResetOnSilentRefresh true true true false = true ∧
    shouldResetOnSilentRefresh false true true true = true := by
  decide

/-- Models notifySyncEvent session exclusion:
    callers already pass a hashed handle; hashing twice breaks self-exclusion. -/
def notifyReceivesDoubleHashed (hash : Nat → Nat) (socketHandle sourceRaw : Nat) : Bool :=
  socketHandle != hash (hash sourceRaw)

def notifyReceivesSingleHashed (hash : Nat → Nat) (socketHandle sourceRaw : Nat) : Bool :=
  socketHandle != hash sourceRaw

theorem double_hash_self_notification_counterexample :
    let hash := fun x => x + 1
    notifyReceivesDoubleHashed hash (hash 42) 42 = true := by
  decide

theorem single_hash_excludes_originating_session (hash : Nat → Nat) (sourceRaw : Nat) :
    notifyReceivesSingleHashed hash (hash sourceRaw) sourceRaw = false := by
  simp [notifyReceivesSingleHashed]

/-- Models clean auto-reload guard for same-file Drive version drift (`staleVersion`). -/
def shouldAutoReloadStaleVersion
    (isUnverified : Bool)
    (isStaleVersion : Bool)
    (isClean : Bool)
    (notBusy : Bool)
    (alreadyAttempted : Bool) : Bool :=
  isUnverified && isStaleVersion && isClean && notBusy && !alreadyAttempted

theorem stale_version_auto_reloads_once_when_clean :
    shouldAutoReloadStaleVersion true true true true false = true ∧
    shouldAutoReloadStaleVersion true true true true true = false ∧
    shouldAutoReloadStaleVersion true true false true false = false := by
  decide

end S3UnverifiedOnCreate
