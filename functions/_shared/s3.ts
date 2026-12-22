export class S3Error extends Error {
  constructor(public readonly status: number, message: string) {
    super(message)
    this.name = 'S3Error'
  }
}

export function isAtLeast(existing: string, incoming: string): boolean {
  try {
    return BigInt(existing) >= BigInt(incoming)
  } catch {
    return false // unexpected (non-numeric) version format — don't block the write
  }
}

export function compareNumericVersions(a: string, b: string): -1 | 0 | 1 | null {
  if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) return null
  const left = BigInt(a)
  const right = BigInt(b)
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

export function isSha256Hex(value: string | null | undefined): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value)
}

// Summarizes failures without exposing provider response bodies or arbitrary messages,
// which can contain credentials or diary content and may be persisted in sync status.
export function describeError(e: unknown): string {
  if (e instanceof S3Error && Number.isInteger(e.status) && e.status >= 100 && e.status <= 599) {
    const code = safeProviderCode(e.message)
    return code ?? `Request failed (HTTP ${e.status})`
  }
  if (e instanceof Error) {
    const code = safeProviderCode(e.message)
    if (code) return code
    if (e.message === 'No Google ID token in this session — sign out and sign in again') return e.message
    return 'Error occurred'
  }
  return 'Unknown error'
}

// AWS error codes are a fixed machine vocabulary, unlike response messages and
// arbitrary exceptions which may echo request data or diary content.
export function safeProviderCode(message: string): string | null {
  const match = message.match(/<Code>([^<]+)<\/Code>/i)
    ?? message.match(/"Code"\s*:\s*"([A-Za-z0-9]+)"/i)
    ?? message.match(/^([A-Za-z][A-Za-z0-9]+)$/)
  const code = match?.[1]
  const safeCodes = new Set([
    'AccessDenied', 'InvalidIdentityToken', 'ExpiredToken', 'ExpiredTokenException',
    'Throttling', 'ThrottlingException', 'SlowDown', 'RequestTimeout',
    'SignatureDoesNotMatch', 'NoSuchBucket', 'NoSuchKey', 'InternalError',
  ])
  return code && safeCodes.has(code) ? code : null
}

// The only diagnostics accepted from browsers. Never persist exception text.
const failureCodes = ['auth', 'denied', 'network', 'timeout', 'busy', 'conflict', 'missing', 'bucket', 'throttled', 'too_large', 'unknown'] as const
export type S3Failure = typeof failureCodes[number]
export function isS3Failure(value: unknown): value is S3Failure {
  return failureCodes.some(code => code === value)
}

export const driveDiaryName = /^diary-(\d{4}-\d{2}-\d{2})\.(?:txt|md)$/

const STALE_BACKFILL_MS = 10 * 60 * 1000

export function isBackfillRunActive(progress: { finishedAt?: string; updatedAt?: string } | undefined): boolean {
  if (!progress || progress.finishedAt) return false
  if (!progress.updatedAt) return false
  return Date.now() - Date.parse(progress.updatedAt) < STALE_BACKFILL_MS
}
