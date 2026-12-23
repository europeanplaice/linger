namespace S3ConflictResolution

inductive ConflictReason where
  | duplicateDrive
  | invalidDriveMeta
  | fileIdMismatch
  | invalidS3Meta
  | s3Newer
  | digestMismatch
deriving DecidableEq, Repr

inductive Classification where
  | missing
  | synced
  | stale
  | conflict (reason : ConflictReason)
deriving DecidableEq, Repr

def isReplaceable : ConflictReason → Bool
  | .duplicateDrive => false
  | .invalidDriveMeta => false
  | .fileIdMismatch => true
  | .invalidS3Meta => true
  | .s3Newer => true
  | .digestMismatch => true

structure DriveState where
  fileId : Nat
  version : Nat
  content : Nat
  valid : Bool
deriving DecidableEq, Repr

structure S3State where
  present : Bool
  fileId : Nat
  version : Nat
  etag : Nat
  content : Nat
  metaValid : Bool
  digestMatches : Bool
deriving DecidableEq, Repr

structure Snapshot where
  reason : ConflictReason
  driveFileId : Nat
  driveVersion : Nat
  s3Etag : Nat
deriving DecidableEq, Repr

def classify (d : DriveState) (s : S3State) : Classification :=
  if !d.valid then .conflict .invalidDriveMeta
  else if !s.present then .missing
  else if !s.metaValid then .conflict .invalidS3Meta
  else if s.fileId != d.fileId then .conflict .fileIdMismatch
  else if s.version == d.version then
    if s.digestMatches then .synced else .conflict .digestMismatch
  else if s.version > d.version then .conflict .s3Newer
  else .stale

def canReplace (snap : Snapshot) (d : DriveState) (s : S3State) : Bool :=
  isReplaceable snap.reason &&
  d.valid &&
  d.fileId == snap.driveFileId &&
  d.version == snap.driveVersion &&
  s.present &&
  s.etag == snap.s3Etag

def writeFromDrive (d : DriveState) (newEtag : Nat) : S3State :=
  { present := true
    fileId := d.fileId
    version := d.version
    etag := newEtag
    content := d.content
    metaValid := d.valid
    digestMatches := true }

def resolveIdenticalStep (snap : Snapshot) (d : DriveState) (s : S3State) (newEtag : Nat) : S3State :=
  if canReplace snap d s && d.content == s.content then
    writeFromDrive d newEtag
  else
    s

theorem duplicate_drive_never_replaceable :
    isReplaceable .duplicateDrive = false := rfl

theorem invalid_drive_meta_never_replaceable :
    isReplaceable .invalidDriveMeta = false := rfl

theorem non_replaceable_never_overwritten (snap : Snapshot) (d : DriveState) (s : S3State)
    (h : isReplaceable snap.reason = false) :
    canReplace snap d s = false := by
  simp [canReplace, h]

theorem stale_s3_etag_blocks_replace (snap : Snapshot) (d : DriveState) (s : S3State)
    (h : s.etag ≠ snap.s3Etag) :
    canReplace snap d s = false := by
  have heq : (s.etag == snap.s3Etag) = false := beq_false_of_ne h
  simp [canReplace, heq]

theorem stale_drive_file_blocks_replace (snap : Snapshot) (d : DriveState) (s : S3State)
    (h : d.fileId ≠ snap.driveFileId) :
    canReplace snap d s = false := by
  have heq : (d.fileId == snap.driveFileId) = false := beq_false_of_ne h
  simp [canReplace, heq]

theorem stale_drive_version_blocks_replace (snap : Snapshot) (d : DriveState) (s : S3State)
    (h : d.version ≠ snap.driveVersion) :
    canReplace snap d s = false := by
  have heq : (d.version == snap.driveVersion) = false := beq_false_of_ne h
  simp [canReplace, heq]

theorem differing_content_never_auto_resolved (snap : Snapshot) (d : DriveState) (s : S3State)
    (newEtag : Nat) (h : d.content ≠ s.content) :
    resolveIdenticalStep snap d s newEtag = s := by
  have heq : (d.content == s.content) = false := beq_false_of_ne h
  simp [resolveIdenticalStep, heq]

theorem auto_resolve_preserves_s3_content (snap : Snapshot) (d : DriveState) (s : S3State)
    (newEtag : Nat) :
    (resolveIdenticalStep snap d s newEtag).content = s.content := by
  unfold resolveIdenticalStep
  by_cases h : (canReplace snap d s && d.content == s.content) = true
  · simp [h, writeFromDrive]
    simp only [Bool.and_eq_true, beq_iff_eq] at h
    exact h.2
  · simp [h]

theorem auto_resolve_eliminates_conflict (snap : Snapshot) (d : DriveState) (s : S3State)
    (newEtag : Nat)
    (hRep : canReplace snap d s = true)
    (hSame : d.content = s.content) :
    classify d (resolveIdenticalStep snap d s newEtag) = .synced := by
  have hValid : d.valid = true := by
    simp [canReplace] at hRep
    exact hRep.1.1.1.1.2
  simp [resolveIdenticalStep, hRep, hSame, writeFromDrive, classify, hValid]

theorem replace_produces_synced (d : DriveState) (newEtag : Nat) (hValid : d.valid = true) :
    classify d (writeFromDrive d newEtag) = .synced := by
  simp [classify, writeFromDrive, hValid]

def canRestoreFromS3 (baseId baseVer : Nat) (d : DriveState) : Bool :=
  d.valid && d.fileId == baseId && d.version == baseVer

theorem concurrent_drive_change_blocks_restore (baseId baseVer : Nat) (d : DriveState)
    (h : d.fileId ≠ baseId ∨ d.version ≠ baseVer) :
    canRestoreFromS3 baseId baseVer d = false := by
  rcases h with hid | hver
  · simp [canRestoreFromS3, beq_false_of_ne hid]
  · simp [canRestoreFromS3, beq_false_of_ne hver]

#print axioms non_replaceable_never_overwritten
#print axioms stale_s3_etag_blocks_replace
#print axioms auto_resolve_preserves_s3_content
#print axioms auto_resolve_eliminates_conflict
#print axioms concurrent_drive_change_blocks_restore

end S3ConflictResolution
