import { ResponseTooLargeError } from './limitedResponse'
import { S3Error, type S3Failure } from '../../functions/_shared/s3'
import { DriveHttpError, SaveConflictError, TokenExpiredError } from './driveEntries'

export class S3TransferError extends Error {
  constructor(readonly reason: S3Failure) { super(reason) }
}

export class S3TransferBusyError extends Error {}

export function s3Failure(error: unknown): S3Failure {
  if (error instanceof ResponseTooLargeError) return 'too_large'
  if (error instanceof S3TransferError) return error.reason
  if (error instanceof TokenExpiredError) return 'auth'
  if (error instanceof S3TransferBusyError) return 'busy'
  if (error instanceof SaveConflictError) return 'conflict'
  if (error instanceof TypeError) return 'network'
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout'
  if (error instanceof S3Error) {
    if (['InvalidIdentityToken', 'ExpiredToken', 'ExpiredTokenException'].includes(error.message)) return 'auth'
    if (error.message === 'NoSuchBucket') return 'bucket'
    if (error.message === 'RequestTimeout') return 'timeout'
    if (['SlowDown', 'Throttling', 'ThrottlingException'].includes(error.message)) return 'throttled'
    if (error.status === 403 || error.message === 'AccessDenied') return 'denied'
    if (error.status === 409 || error.status === 412) return 'conflict'
  }
  if (error instanceof DriveHttpError && error.status === 409) {
    return error.busy ? 'busy' : 'conflict'
  }
  if (error instanceof S3Error || error instanceof DriveHttpError) {
    if (error.status === 404) return 'missing'
    if (error.status === 429) return 'throttled'
    if (error.status === 408 || error.status === 504) return 'timeout'
  }
  return 'unknown'
}
