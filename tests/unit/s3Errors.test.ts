import { expect, it } from 'vitest'
import { S3Error } from '../../functions/_shared/s3'
import { DriveHttpError, TokenExpiredError } from '../../src/api/driveEntries'
import { s3Failure, S3TransferBusyError, S3TransferError } from '../../src/api/s3Errors'

it.each([
  [new S3Error(403, 'AccessDenied'), 'denied'],
  [new S3Error(400, 'ExpiredToken'), 'auth'],
  [new TokenExpiredError(), 'auth'],
  [new TypeError('fetch failed'), 'network'],
  [new DOMException('timeout', 'TimeoutError'), 'timeout'],
  [new S3TransferBusyError(), 'busy'],
  [new S3TransferError('denied'), 'denied'],
  [new DriveHttpError(409, 'Duplicate entries'), 'conflict'],
  [new Error('private content'), 'unknown'],
] as const)('classifies failure %s without passing exception text through', (error, code) => {
  expect(s3Failure(error)).toBe(code)
})
