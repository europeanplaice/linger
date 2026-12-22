import { ENTRY_BYTES, ERROR_BYTES, readLimitedText } from './limitedResponse'
import { AwsClient } from 'aws4fetch'

import { S3Error, safeProviderCode, isAtLeast, compareNumericVersions } from '../../functions/_shared/s3'
export { S3Error, describeError, isAtLeast, compareNumericVersions } from '../../functions/_shared/s3'

const privateRequest = { credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' } as const

async function s3ResponseError(operation: string, response: Response): Promise<S3Error> {
  const { status } = response
  const body = await readLimitedText(response, ERROR_BYTES).catch(() => '')
  const code = safeProviderCode(body)
  return new S3Error(status, code ?? `S3 ${operation} failed (HTTP ${status})`)
}

// `expiresAt` is used only during the current request to avoid starting work with
// nearly expired STS credentials. Credentials are never cached or persisted.
export interface AssumedCredentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken: string
  expiresAt: number
  assertCurrent?: () => void
}

const S3_FETCH_TIMEOUT_MS = 20_000
const STS_DURATION_SECONDS = 900

// sts:AssumeRoleWithWebIdentity is unauthenticated (that's the point of web
// identity federation) — no request signing needed for this call itself, only
// for the S3 requests made afterwards with the credentials it returns.
export async function assumeRoleWithWebIdentity(idToken: string, roleArn: string, region: string): Promise<AssumedCredentials> {
  if (!/^[a-z]{2}-[a-z]+-\d$/.test(region) || !/^arn:aws:iam::\d{12}:role\/[\w+=,.@-]{1,64}$/.test(roleArn)) {
    throw new Error('Invalid AWS target')
  }
  const params = new URLSearchParams({
    Action: 'AssumeRoleWithWebIdentity',
    Version: '2011-06-15',
    RoleArn: roleArn,
    RoleSessionName: 'linger',
    WebIdentityToken: idToken,
    DurationSeconds: String(STS_DURATION_SECONDS),
  })

  // Keep the identity token out of URLs captured by request logs and traces.
  const resp = await fetch(`https://sts.${region}.amazonaws.com/`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
    ...privateRequest, signal: AbortSignal.timeout(S3_FETCH_TIMEOUT_MS),
  })

  if (!resp.ok) {
    throw await s3ResponseError('AssumeRoleWithWebIdentity', resp)
  }

  const data = JSON.parse(await readLimitedText(resp, 64_000)) as {
    AssumeRoleWithWebIdentityResponse: {
      AssumeRoleWithWebIdentityResult: {
        Credentials: {
          AccessKeyId: string
          SecretAccessKey: string
          SessionToken: string
          Expiration: string
        }
      }
    }
  }
  const raw = data.AssumeRoleWithWebIdentityResponse.AssumeRoleWithWebIdentityResult.Credentials
  // Falls back to a conservative estimate (DurationSeconds requested above) if STS ever
  // returns an unparseable Expiration — the fixed 15m (900s) duration was requested, so
  // this is exact in practice, just defensive against an unexpected format ever making a
  // caller cache/persist a NaN expiry and treat these credentials as eternally valid.
  const parsedExpiration = Date.parse(raw.Expiration)
  const creds: AssumedCredentials = {
    accessKeyId: raw.AccessKeyId,
    secretAccessKey: raw.SecretAccessKey,
    sessionToken: raw.SessionToken,
    expiresAt: isNaN(parsedExpiration) ? Date.now() + STS_DURATION_SECONDS * 1000 : parsedExpiration,
  }

  return creds
}

function s3Client(creds: AssumedCredentials, region: string): AwsClient {
  creds.assertCurrent?.()
  return new AwsClient({
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    sessionToken: creds.sessionToken,
    region,
    service: 's3', retries: 2,
  })
}

function objectUrl(bucket: string, region: string, key: string): string {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) || !/^[a-z]{2}-[a-z]+-\d$/.test(region)) throw new Error('Invalid S3 endpoint')
  return `https://${bucket}.s3.${region}.amazonaws.com/${key.split('/').map(encodeURIComponent).join('/')}`
}

// S3 conditional-write headers (see putObjectIfNewer's comment for why they make
// the create/update atomic): If-Match pins an update to the exact etag a preceding
// HEAD just read, and If-None-Match: * lets at most one concurrent create win.
// These preconditions also apply to versioned buckets: If-None-Match checks the
// current version and succeeds only if it is absent or is a delete marker.
export interface PutObjectOptions {
  fileId?: string
  ifMatch?: string
  ifNoneMatch?: string
  sha256?: string
}

// `version` (Drive's monotonically increasing per-file version string) is stamped as
// object metadata so a later write can tell whether it would clobber a newer one.
export async function putObject(
  creds: AssumedCredentials,
  bucket: string,
  region: string,
  key: string,
  body: string,
  contentType = 'text/plain; charset=UTF-8',
  version?: string,
  options?: PutObjectOptions,
): Promise<void> {
  const client = s3Client(creds, region)
  const headers: Record<string, string> = { 'Content-Type': contentType }
  if (version) headers['x-amz-meta-linger-version'] = version
  if (options?.fileId) headers['x-amz-meta-linger-file-id'] = options.fileId
  if (options?.sha256) headers['x-amz-meta-linger-sha256'] = options.sha256.toLowerCase()
  if (options?.ifMatch) headers['If-Match'] = options.ifMatch
  if (options?.ifNoneMatch) headers['If-None-Match'] = options.ifNoneMatch
  const resp = await client.fetch(objectUrl(bucket, region, key), {
    method: 'PUT',
    headers,
    body,
    ...privateRequest, signal: AbortSignal.timeout(S3_FETCH_TIMEOUT_MS),
  })
  if (!resp.ok) {
    throw await s3ResponseError('PutObject', resp)
  }
}

export interface HeadObjectResult {
  fileId: string | null
  etag: string
  version: string | null
  sha256?: string | null
}

// Shared by headObjectVersion (below) and putObjectIfNewer's update path, which
// also needs the etag so its If-Match PUT can be atomic. Same miss/error
// semantics as headObjectVersion: only a 404 means "no object".
export async function headObject(creds: AssumedCredentials, bucket: string, region: string, key: string, signal?: AbortSignal): Promise<HeadObjectResult | null> {
  const client = s3Client(creds, region)
  const timeout = AbortSignal.timeout(S3_FETCH_TIMEOUT_MS)
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const head = await client.fetch(objectUrl(bucket, region, key), { method: 'HEAD', ...privateRequest, signal: combinedSignal })
  if (head.status === 404) return null
  if (!head.ok) {
    throw await s3ResponseError('HeadObject', head)
  }
  return {
    etag: head.headers.get('etag') ?? '',
    version: head.headers.get('x-amz-meta-linger-version'),
    fileId: head.headers.get('x-amz-meta-linger-file-id'),
    sha256: head.headers.get('x-amz-meta-linger-sha256'),
  }
}

// Reads the linger-stamped version off an object without fetching its body, or
// null if the object doesn't exist (or carries no version metadata). Only a 404
// means "no object" — any other error (403, network failure, …) is thrown rather
// than treated as a miss, so a caller can't mistake "can't tell" for "absent"
// and clobber an object it actually can't read.
export async function headObjectVersion(creds: AssumedCredentials, bucket: string, region: string, key: string): Promise<string | null> {
  return (await headObject(creds, bucket, region, key))?.version ?? null
}

// Guards against out-of-order mirror writes (e.g. two rapid saves of the same date from
// autosave + Ctrl+S, or two open tabs) leaving a stale version as the bucket's "current"
// object. Compares against the version already stored in the object's metadata rather
// than relying on request arrival order, which is not guaranteed under concurrent waitUntil
// calls.
//
// S3 conditional writes (If-None-Match / If-Match) replace the old pre-write HEAD + PUT +
// post-write HEAD sequence. That sequence needed the trailing HEAD because S3 has no
// compare-and-swap: two concurrent callers could both pass the pre-write HEAD and whichever
// PUT physically landed second would become "current" — even if it carried an older version.
// A conditional PUT closes the same window atomically, so no post-write confirmation is
// needed:
//
//   - expectExisting=false (a first mirror of a key, per the caller's DO index): an
//     If-None-Match: * PUT means at most one concurrent create can win; the loser gets a
//     412 and re-reads instead of blindly clobbering.
//   - expectExisting=true (an update): HEAD once, then an If-Match <etag> PUT that only
//     lands on the exact object state just validated — a newer write landing in between
//     surfaces as a 412 and the loop re-reads.
//
// A 412 switches a create to the update path; a missing object switches an
// update to the create path. This applies equally to versioned buckets.
const PUT_IF_NEWER_MAX_ATTEMPTS = 3

export interface PutObjectIfNewerOptions {
  // Drive versions are comparable only within the same file. A recreated date
  // has a new ID and may restart at a lower version.
  fileId?: string
  // True when the caller believes the key already exists (an update to an object it
  // previously mirrored); false when it knows the key can't exist yet (a first mirror
  // of a date that has never been synced). Defaults to true: both a first mirror and an
  // update resolve in two requests that way (update: HEAD + If-Match PUT; first mirror:
  // HEAD 404 then If-None-Match PUT), while false collapses the first-mirror happy path
  // to a single If-None-Match PUT. The hint only changes the request count, never the
  // outcome — a 412/404 flips the path the other way.
  expectExisting?: boolean
  initialHead?: HeadObjectResult
  repairOnly?: boolean
  sha256?: string
}

export async function putObjectIfNewer(
  creds: AssumedCredentials,
  bucket: string,
  region: string,
  key: string,
  body: string,
  version?: string,
  contentType?: string,
  options?: PutObjectIfNewerOptions,
): Promise<void> {
  let expectExisting = options?.expectExisting ?? true
  for (let attempt = 0; attempt < PUT_IF_NEWER_MAX_ATTEMPTS; attempt++) {
    if (!version) {
      // No version, no ordering to guard — a plain PUT is enough.
      await putObject(creds, bucket, region, key, body, contentType, undefined, { fileId: options?.fileId, sha256: options?.sha256 })
      return
    }
    if (expectExisting) {
      // Update path: read the current state once, then reassert our version with
      // If-Match so a concurrent write can't slip in between the read and the write.
      const head = attempt === 0 && options?.initialHead ? options.initialHead : await headObject(creds, bucket, region, key)
      if (head) {
        if (options?.repairOnly) {
          const cmp = head.version ? compareNumericVersions(head.version, version) : null
          if (cmp === null || head.fileId !== options.fileId || cmp > 0) {
            throw new S3Error(409, 'Backup identity changed')
          }
        }
        if (head.version && (!options?.fileId || head.fileId === options.fileId) && isAtLeast(head.version, version)) return
        if (!head.etag) throw new S3Error(409, 'Missing ETag. Check S3 CORS settings.')
        try {
          await putObject(creds, bucket, region, key, body, contentType, version, { ifMatch: head.etag, fileId: options?.fileId, sha256: options?.sha256 })
          return
        } catch (error) {
          // 412: another writer moved the object after our HEAD — re-read and retry.
          if (error instanceof S3Error && (error.status === 412 || error.status === 409)) continue
          // 404: the object was deleted between our HEAD and PUT — re-create it.
          if (error instanceof S3Error && error.status === 404) { expectExisting = false; continue }
          throw error
        }
      }
      // Object doesn't exist yet — fall through to the create path.
      expectExisting = false
      continue
    }
    // Create path: If-None-Match: * makes the create atomic — only one concurrent
    // caller can win, the loser gets a 412 and re-reads.
    try {
      await putObject(creds, bucket, region, key, body, contentType, version, { ifNoneMatch: '*', fileId: options?.fileId, sha256: options?.sha256 })
      return
    } catch (error) {
      // 412: a concurrent writer created the object between our check and now — switch
      // to the update path and re-read its version rather than clobbering blindly.
      if (error instanceof S3Error && (error.status === 412 || error.status === 409)) { expectExisting = true; continue }
      throw error
    }
  }
  // Every attempt failed its conditional write (a persistently-losing race against
  // another concurrent writer) — callers must not treat this as success: markSynced on
  // a version the bucket doesn't actually hold would make the DO index permanently claim
  // "synced" for content that was never written, and nothing would ever revisit it since
  // entryStatusForAuth short-circuits on a synced record.
  throw new S3Error(409, `S3 PutObjectIfNewer: write did not land as version ${version} after ${PUT_IF_NEWER_MAX_ATTEMPTS} attempts`)
}

function unescapeXmlEntities(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos);/g, (_m, entity: string) => {
    switch (entity) {
      case 'amp': return '&'
      case 'lt': return '<'
      case 'gt': return '>'
      case 'quot': return '"'
      case 'apos': return "'"
      default: return _m
    }
  })
}

// Caps ListObjectsV2 pagination — diary buckets hold at most one object per saved
// date, so real accounts never come close to this; it just bounds worst-case latency
// against a bucket stuffed with unrelated objects sharing the "diary-" prefix.
const MAX_LIST_PAGES = 10

// Lists object keys under `prefix`. S3's XML response is parsed with regexes (like
// describeError does for error bodies below) rather than a full XML parser, which
// the Workers runtime doesn't provide and this simple flat structure doesn't need.
export async function listObjectKeys(creds: AssumedCredentials, bucket: string, region: string, prefix: string): Promise<string[]> {
  const client = s3Client(creds, region)
  const keys: string[] = []
  let continuationToken: string | undefined
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const params = new URLSearchParams({ 'list-type': '2', prefix, 'max-keys': '1000' })
    if (continuationToken) params.set('continuation-token', continuationToken)
    const resp = await client.fetch(`${objectUrl(bucket, region, '')}?${params.toString()}`, { method: 'GET', ...privateRequest, signal: AbortSignal.timeout(S3_FETCH_TIMEOUT_MS) })
    if (!resp.ok) {
      throw await s3ResponseError('ListObjectsV2', resp)
    }
    const xml = await readLimitedText(resp, 8_000_000)
    for (const match of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) {
      keys.push(unescapeXmlEntities(match[1]))
    }
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) break
    const tokenMatch = xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/)
    if (!tokenMatch || page === MAX_LIST_PAGES - 1) throw new S3Error(409, 'Incomplete S3 listing')
    continuationToken = unescapeXmlEntities(tokenMatch[1])
  }
  return keys
}

// Reads an object's body as text (used by the restore-from-backup path). Returns
// null when the object doesn't exist; any other error (403, network failure, …) is
// thrown rather than treated as a miss, so a caller can't mistake "can't tell" for
// "absent".
export async function getObjectContent(creds: AssumedCredentials, bucket: string, region: string, key: string, versionId?: string): Promise<string | null> {
  const client = s3Client(creds, region)
  const url = new URL(objectUrl(bucket, region, key))
  if (versionId) url.searchParams.set('versionId', versionId)
  const resp = await client.fetch(url.href, { method: 'GET', ...privateRequest, signal: AbortSignal.timeout(S3_FETCH_TIMEOUT_MS) })
  if (resp.status === 404) return null
  if (!resp.ok) {
    throw await s3ResponseError('GetObject', resp)
  }
  return readLimitedText(resp, ENTRY_BYTES)
}

export async function deleteObject(creds: AssumedCredentials, bucket: string, region: string, key: string, etag?: string): Promise<void> {
  const client = s3Client(creds, region)
  const resp = await client.fetch(objectUrl(bucket, region, key), { method: 'DELETE', headers: etag ? { 'If-Match': etag } : {}, ...privateRequest, signal: AbortSignal.timeout(S3_FETCH_TIMEOUT_MS) })
  if (!resp.ok && resp.status !== 404) {
    throw await s3ResponseError('DeleteObject', resp)
  }
}

export interface S3Version {
  key: string
  versionId: string
  modified: string
  latest: boolean
  deleted: boolean
}

// A page may split the versions of one key. Both markers are opaque and must
// be passed back together. Never present a partial history as complete.
export async function listObjectVersions(creds: AssumedCredentials, bucket: string, region: string): Promise<S3Version[]> {
  const client = s3Client(creds, region)
  const result: S3Version[] = []
  const params = new URLSearchParams({ versions: '', prefix: 'diary-' })
  const invalid = () => new S3Error(502, 'Incomplete version listing')
  const seen = new Set<string>()
  while (true) {
    creds.assertCurrent?.()
    const res = await client.fetch(`${objectUrl(bucket, region, '')}?${params}`, {
      method: 'GET', ...privateRequest, signal: AbortSignal.timeout(S3_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) throw await s3ResponseError('ListObjectVersions', res)
    const root = new DOMParser().parseFromString(await readLimitedText(res, 8_000_000), 'application/xml').documentElement
    if (root.localName !== 'ListVersionsResult') throw invalid()
    for (const row of root.children) {
      if (row.localName !== 'Version' && row.localName !== 'DeleteMarker') continue
      const key = row.querySelector('Key')?.textContent
      const versionId = row.querySelector('VersionId')?.textContent
      const modified = row.querySelector('LastModified')?.textContent
      const latest = row.querySelector('IsLatest')?.textContent
      if (!key || !versionId || !modified || !Number.isFinite(Date.parse(modified)) ||
          (latest !== 'true' && latest !== 'false')) throw invalid()
      if (/^diary-\d{4}-\d{2}-\d{2}\.txt$/.test(key)) {
        result.push({ key, versionId, modified, latest: latest === 'true', deleted: row.localName === 'DeleteMarker' })
      }
    }
    const truncated = root.querySelector('IsTruncated')?.textContent
    if (truncated === 'false') return result
    const key = root.querySelector('NextKeyMarker')?.textContent
    const version = root.querySelector('NextVersionIdMarker')?.textContent
    if (truncated !== 'true' || !key || !version) throw invalid()
    params.set('key-marker', key)
    params.set('version-id-marker', version)
    if (seen.has(params.toString())) throw invalid()
    seen.add(params.toString())
  }
}
