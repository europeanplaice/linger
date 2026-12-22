import * as fc from 'fast-check'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { compareNumericVersions } from '../../functions/_shared/s3'
import { executeS3Backup, type BrowserTransfer } from '../../functions/_shared/s3Backup'
import { recordBrowserResult, type S3SettingsRecord, type S3SyncStatus } from '../../functions/_shared/s3Settings'
import * as drive from '../../functions/_shared/drive'
import {
  canReplaceConflict,
  classifyBackup,
  classifyBackupDetail,
  isReplaceableConflictReason,
  type BackupConflictReason,
} from '../../src/api/s3Settings'

vi.mock('../../functions/_shared/drive', async original => ({
  ...await original<typeof import('../../functions/_shared/drive')>(),
  ensureFolder: vi.fn(async () => 'folder'),
  findJsonFile: vi.fn(),
  readJsonFile: vi.fn(),
  writeJsonFile: vi.fn(),
  listEntries: vi.fn(),
  getEntryMeta: vi.fn(async () => ({ id: 'settings', name: 'settings', trashed: false })),
}))

vi.mock('../../functions/_shared/session', async original => ({
  ...await original<typeof import('../../functions/_shared/session')>(),
  saveSession: vi.fn(),
}))

const config = {
  enabled: true,
  roleArn: 'arn:aws:iam::123456789012:role/linger',
  bucket: 'my-bucket',
  region: 'us-east-1',
}

const target = {
  folderId: 'folder',
  bucket: config.bucket,
  region: config.region,
  roleArn: config.roleArn,
}

const arbDate = fc.integer({ min: 1, max: 28 }).map(d => `2026-01-${String(d).padStart(2, '0')}`)
const arbNonNegInt = fc.bigInt({ min: 0n, max: 10n ** 24n })
const arbLeadingZeros = fc.integer({ min: 0, max: 5 }).map(n => '0'.repeat(n))

describe('S3/Drive consistency property-based tests', () => {
  let files: Map<string, unknown>
  let lease: BrowserTransfer | null
  const store = {
    read: async () => lease,
    write: async (value: BrowserTransfer | null) => { lease = value },
  }

  beforeEach(() => {
    vi.clearAllMocks()
    lease = null
    files = new Map([['s3_settings.json', config]])
    vi.mocked(drive.findJsonFile).mockImplementation(async (_t, _f, name) => files.has(name) ? name : null)
    vi.mocked(drive.readJsonFile).mockImplementation(async (_t, id) => structuredClone(files.get(id)))
    vi.mocked(drive.writeJsonFile).mockImplementation(async (_t, _f, name, value) => {
      files.set(name, structuredClone(value))
      return { id: name, name }
    })
    vi.mocked(drive.listEntries).mockResolvedValue([])
  })

  it('compareNumericVersions satisfies numeric ordering and ignores leading zeros', () => {
    fc.assert(
      fc.property(arbNonNegInt, arbNonNegInt, arbLeadingZeros, arbLeadingZeros, (a, b, padA, padB) => {
        const sa = `${padA}${a.toString()}`
        const sb = `${padB}${b.toString()}`
        const expected = a < b ? -1 : a > b ? 1 : 0
        expect(compareNumericVersions(sa, sb)).toBe(expected)
        expect(compareNumericVersions(sb, sa)).toBe(expected === 0 ? 0 : -expected)
      }),
    )
  })

  it('classifyBackup classifies strictly by numeric version order regardless of leading zeros', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 12 }),
        arbNonNegInt,
        arbNonNegInt,
        arbLeadingZeros,
        arbLeadingZeros,
        (fileId, driveNum, s3Num, padDrive, padS3) => {
          const result = classifyBackup(
            { id: fileId, version: `${padDrive}${driveNum.toString()}` },
            { fileId, etag: '"e"', version: `${padS3}${s3Num.toString()}` },
          )
          if (s3Num === driveNum) expect(result).toBe('synced')
          else if (s3Num < driveNum) expect(result).toBe('stale')
          else expect(result).toBe('conflict')
        },
      ),
    )
  })

  it('beginBackfill with empty scoped repair preserves all prior failed dates without duplicates', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(arbDate, { minLength: 1, maxLength: 8 }),
        async prevFailed => {
          lease = null
          const initialStatus: S3SyncStatus = {
            backfillProgress: {
              total: prevFailed.length,
              done: prevFailed.length,
              failed: prevFailed,
              finishedAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
            lastSyncError: 'Backfill failed',
            lastSyncErrorAt: '2026-01-01T00:00:00.000Z',
          }
          files = new Map<string, unknown>([
            ['s3_settings.json', config],
            ['s3_sync_status.json', initialStatus],
          ])
          const res = await executeS3Backup(
            'token',
            'session',
            { user_id: 'account' },
            {} as never,
            { kind: 'start', dates: [], expected: target },
            store,
          )
          expect(res.status).toBe(200)
          const saved = files.get('s3_sync_status.json') as S3SyncStatus
          const failed = saved.backfillProgress?.failed ?? []
          expect(new Set(failed)).toEqual(new Set(prevFailed))
          expect(failed.length).toBe(new Set(failed).size)
          expect(saved.backfillProgress?.total).toBe(failed.length)
          expect(saved.lastSyncError).toBeTruthy()
        },
      ),
    )
  })

  it('clearing the last failed date removes lastSyncErrorDate along with lastSyncError', async () => {
    await fc.assert(
      fc.asyncProperty(arbDate, async date => {
        const initialStatus: S3SyncStatus = {
          backfillProgress: {
            total: 1,
            done: 1,
            failed: [date],
            finishedAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          lastSyncError: 'network',
          lastSyncErrorAt: '2026-01-01T00:00:00.000Z',
          lastSyncErrorDate: date,
        }
        files = new Map<string, unknown>([
          ['s3_settings.json', config],
          ['s3_sync_status.json', initialStatus],
        ])
        const record: S3SettingsRecord = {
          config,
          status: structuredClone(initialStatus),
          folderId: 'folder',
          configFileId: 's3_settings.json',
          statusFileId: 's3_sync_status.json',
        }
        await recordBrowserResult('token', record, date, true)
        const saved = files.get('s3_sync_status.json') as S3SyncStatus
        expect(saved.lastSyncError).toBeUndefined()
        expect(saved.lastSyncErrorAt).toBeUndefined()
        expect(saved.lastSyncErrorDate).toBeUndefined()
        expect(saved.backfillProgress).toBeUndefined()
      }),
    )
  })

  it('classifyBackup detects SHA-256 digest mismatches while staying backward compatible when absent', () => {
    const arbHex64 = fc.string({
      unit: fc.constantFrom(...'0123456789abcdefABCDEF'.split('')),
      minLength: 64,
      maxLength: 64,
    })
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 12 }),
        arbNonNegInt,
        arbHex64,
        arbHex64,
        (fileId, ver, driveHash, s3Hash) => {
          const version = ver.toString()
          const matched = classifyBackup(
            { id: fileId, version, sha256Checksum: driveHash },
            { fileId, etag: '"e"', version, sha256: driveHash.toLowerCase() },
          )
          expect(matched).toBe('synced')

          const compared = classifyBackup(
            { id: fileId, version, sha256Checksum: driveHash },
            { fileId, etag: '"e"', version, sha256: s3Hash },
          )
          if (driveHash.toLowerCase() === s3Hash.toLowerCase()) expect(compared).toBe('synced')
          else expect(compared).toBe('conflict')

          const legacyS3 = classifyBackup(
            { id: fileId, version, sha256Checksum: driveHash },
            { fileId, etag: '"e"', version, sha256: null },
          )
          expect(legacyS3).toBe('synced')
        },
      ),
    )
  })

  it('classifyBackupDetail reports the exact conflict reason for every conflict branch', () => {
    const arbHex64 = fc.string({
      unit: fc.constantFrom(...'0123456789abcdef'.split('')),
      minLength: 64,
      maxLength: 64,
    })
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 12 }),
        fc.string({ minLength: 1, maxLength: 12 }),
        arbNonNegInt,
        arbHex64,
        arbHex64,
        (fileId, otherId, ver, h1, h2) => {
          fc.pre(fileId !== otherId)
          const v = ver.toString()
          const newer = (ver + 1n).toString()

          expect(classifyBackupDetail({ id: fileId, version: 'not-a-number' }, null))
            .toEqual({ state: 'conflict', reason: 'invalid_drive_meta' })

          expect(classifyBackupDetail({ id: fileId, version: v }, { fileId: null, etag: '"e"', version: v }))
            .toEqual({ state: 'conflict', reason: 'invalid_s3_meta' })

          expect(classifyBackupDetail({ id: fileId, version: v }, { fileId, etag: '"e"', version: 'bad' }))
            .toEqual({ state: 'conflict', reason: 'invalid_s3_meta' })

          expect(classifyBackupDetail({ id: fileId, version: v }, { fileId: otherId, etag: '"e"', version: v }))
            .toEqual({ state: 'conflict', reason: 'file_id_mismatch' })

          expect(classifyBackupDetail({ id: fileId, version: v }, { fileId, etag: '"e"', version: newer }))
            .toEqual({ state: 'conflict', reason: 's3_newer' })

          if (h1 !== h2) {
            expect(classifyBackupDetail(
              { id: fileId, version: v, sha256Checksum: h1 },
              { fileId, etag: '"e"', version: v, sha256: h2 },
            )).toEqual({ state: 'conflict', reason: 'digest_mismatch' })
          }
        },
      ),
    )
  })

  it('canReplaceConflict rejects non-replaceable reasons and stale Drive or S3 snapshots', () => {
    const arbReason = fc.constantFrom<BackupConflictReason>(
      'duplicate_drive',
      'invalid_drive_meta',
      'file_id_mismatch',
      'invalid_s3_meta',
      's3_newer',
      'digest_mismatch',
    )
    const arbNonEmpty = fc.string({ minLength: 1, maxLength: 16 })
    fc.assert(
      fc.property(
        arbReason,
        arbNonEmpty,
        arbNonEmpty,
        arbNonNegInt,
        arbNonNegInt,
        arbNonEmpty,
        arbNonEmpty,
        (reason, id1, id2, v1, v2, etag1, etag2) => {
          const snap = {
            reason,
            driveFileId: id1,
            driveVersion: v1.toString(),
            s3Etag: etag1,
          }
          const exact = canReplaceConflict(
            snap,
            { id: id1, version: v1.toString() },
            { etag: etag1 },
          )
          const replaceable = isReplaceableConflictReason(reason)
          expect(exact).toBe(replaceable)
          if (reason === 'duplicate_drive' || reason === 'invalid_drive_meta') {
            expect(exact).toBe(false)
          }

          if (id1 !== id2) {
            expect(canReplaceConflict(snap, { id: id2, version: v1.toString() }, { etag: etag1 })).toBe(false)
          }
          if (v1 !== v2) {
            expect(canReplaceConflict(snap, { id: id1, version: v2.toString() }, { etag: etag1 })).toBe(false)
          }
          if (etag1 !== etag2) {
            expect(canReplaceConflict(snap, { id: id1, version: v1.toString() }, { etag: etag2 })).toBe(false)
          }
          expect(canReplaceConflict(snap, null, { etag: etag1 })).toBe(false)
          expect(canReplaceConflict(snap, { id: id1, version: v1.toString() }, null)).toBe(false)
        },
      ),
    )
  })
})
