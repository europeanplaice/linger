import { copyPrfOutput, createWrappedMasterKey, getVaultKey, parseWrappedMasterKey, serializeWrappedMasterKey, setVaultHeadersForKey, setVaultKeyHeader, unlockWrappedMasterKey, wrapExistingMasterKey } from '../lib/passkeyVault'
import { openPasskeyName, sealPasskeyName } from '../lib/passkeyNameCrypto'
import type { WrappedMasterKeyPayload } from '../lib/passkeyVault'
import { AuthFlowError } from '../lib/authFeedback'
import { hasRegisteredPasskey, rememberPasskeyRegistration } from '../lib/passkeyRegistrationHistory'
import type { PasskeyPhase } from '../lib/authFeedback'

export interface PasskeyCredentialSummary {
  credentialId: string
  createdAt: number
  name?: string | null
  lastUsedAt?: number | null
}

export interface PasskeyCredentialList {
  credentials: PasskeyCredentialSummary[]
  currentCredentialId: string | null
}

type JsonObject = Record<string, unknown>
interface OptionsEnvelope { options: JsonObject; wrapOptions?: JsonObject; prfInput?: string; prfSalt?: string; userId?: string }
interface VerifyEnvelope { userId: string; credentialId?: string; wrapper?: WrappedMasterKeyPayload }

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4)
  const binary = atob(padded)
  return Uint8Array.from(binary, char => char.charCodeAt(0))
}

function encodeBase64Url(value: ArrayBuffer | ArrayBufferView): string {
  const bytes = copyPrfOutput(value)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function decodeOptions(input: JsonObject, prfInput?: string): Record<string, unknown> {
  const result: Record<string, unknown> = { ...input }
  if (typeof input.challenge === 'string') result.challenge = decodeBase64Url(input.challenge)
  const user = input.user as JsonObject | undefined
  if (user && typeof user.id === 'string') result.user = { ...user, id: decodeBase64Url(user.id) }
  for (const key of ['allowCredentials', 'excludeCredentials'] as const) {
    const list = input[key]
    if (Array.isArray(list)) result[key] = list.map(item => {
      const descriptor = item as JsonObject
      return { ...descriptor, id: typeof descriptor.id === 'string' ? decodeBase64Url(descriptor.id) : descriptor.id }
    })
  }
  const extensions = input.extensions as JsonObject | undefined
  if (prfInput) result.extensions = { ...extensions, prf: { ...((extensions?.prf as JsonObject | undefined) ?? {}), eval: { first: decodeBase64Url(prfInput) } } }
  return result
}

function prepareJsonOptions(input: JsonObject, prfInput?: string): JsonObject {
  if (!prfInput) return input
  const extensions = input.extensions as JsonObject | undefined
  return { ...input, extensions: { ...extensions, prf: { ...((extensions?.prf as JsonObject | undefined) ?? {}), eval: { first: prfInput } } } }
}

function creationOptions(envelope: OptionsEnvelope): PublicKeyCredentialCreationOptions {
  const json = prepareJsonOptions(envelope.options, envelope.prfInput)
  const browser = PublicKeyCredential as unknown as { parseCreationOptionsFromJSON?: (options: JsonObject) => PublicKeyCredentialCreationOptions }
  if (browser.parseCreationOptionsFromJSON) return browser.parseCreationOptionsFromJSON(json)
  return decodeOptions(json, envelope.prfInput) as unknown as PublicKeyCredentialCreationOptions
}

function requestOptions(envelope: OptionsEnvelope): PublicKeyCredentialRequestOptions {
  const json = prepareJsonOptions(envelope.options, envelope.prfInput)
  const browser = PublicKeyCredential as unknown as { parseRequestOptionsFromJSON?: (options: JsonObject) => PublicKeyCredentialRequestOptions }
  if (browser.parseRequestOptionsFromJSON) return browser.parseRequestOptionsFromJSON(json)
  return decodeOptions(json, envelope.prfInput) as unknown as PublicKeyCredentialRequestOptions
}

async function post<T>(path: string, body?: unknown, userId?: string, signal?: AbortSignal): Promise<T> {
  const headers = new Headers()
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  if (userId) setVaultKeyHeader(headers, userId)
  const response = await fetch(`/auth/passkey/${path}`, {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
    signal,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new AuthFlowError(response.status === 408 || response.status === 429 || response.status >= 500 ? 'network' : 'verification_failed', `Passkey request failed (${response.status})`)
  }
  return response.json() as Promise<T>
}

function extensionResults(credential: PublicKeyCredential, registration = false): { prfOutput?: Uint8Array; clientExtensionResults: JsonObject } {
  const results = credential.getClientExtensionResults() as JsonObject & { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer | ArrayBufferView } } }
  const output = results.prf?.results?.first
  if (registration && results.prf?.enabled !== true) {
    throw new Error('This passkey provider does not support the PRF feature required to protect your data')
  }
  if (!registration && !output) throw new Error('This passkey provider cannot unlock the PRF-protected vault')
  // Only the boolean capability signal is sent to the server. PRF bytes never leave this module.
  return { prfOutput: output ? copyPrfOutput(output) : undefined, clientExtensionResults: { ...results, prf: { enabled: true } } }
}

function serializeCredential(credential: PublicKeyCredential, clientExtensionResults: JsonObject): JsonObject {
  const json = (credential as PublicKeyCredential & { toJSON?: () => JsonObject }).toJSON?.()
  if (json) return { ...json, clientExtensionResults }
  const response = credential.response
  const serialized: JsonObject = {
    id: credential.id,
    rawId: encodeBase64Url(credential.rawId),
    type: credential.type,
    clientExtensionResults,
  }
  if (response instanceof AuthenticatorAttestationResponse) {
    serialized.response = {
      attestationObject: encodeBase64Url(response.attestationObject),
      clientDataJSON: encodeBase64Url(response.clientDataJSON),
      transports: typeof response.getTransports === 'function' ? response.getTransports() : [],
    }
  } else if (response instanceof AuthenticatorAssertionResponse) {
    serialized.response = {
      authenticatorData: encodeBase64Url(response.authenticatorData),
      clientDataJSON: encodeBase64Url(response.clientDataJSON),
      signature: encodeBase64Url(response.signature),
      userHandle: response.userHandle ? encodeBase64Url(response.userHandle) : null,
    }
  } else {
    throw new Error('The browser returned an unsupported passkey response')
  }
  return serialized
}

function requireWebAuthn(): void {
  if (!window.isSecureContext || !navigator.credentials || !window.PublicKeyCredential) {
    throw new Error('Passkeys require a supported browser on a secure connection')
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Passkey operation cancelled', 'AbortError')
}

async function createCredential(envelope: OptionsEnvelope, signal?: AbortSignal, onPhase?: (phase: PasskeyPhase) => void): Promise<{ credential: PublicKeyCredential; prfOutput: Uint8Array; serialized: JsonObject; assertion: JsonObject }> {
  onPhase?.('create')
  const options = creationOptions(envelope)
  const credential = await navigator.credentials.create({ publicKey: options, signal })
  throwIfAborted(signal)
  if (!(credential instanceof PublicKeyCredential)) throw new Error('Passkey registration was cancelled')
  const prf = extensionResults(credential, true)
  if (!envelope.wrapOptions) throw new Error('Passkey registration did not include PRF verification options')
  const wrapOptions = requestOptions({ ...envelope, options: envelope.wrapOptions })
  wrapOptions.allowCredentials = [{ type: 'public-key', id: credential.rawId }]
  onPhase?.('verify')
  const prfAssertion = await navigator.credentials.get({ publicKey: wrapOptions, signal })
  throwIfAborted(signal)
  if (!(prfAssertion instanceof PublicKeyCredential) || prfAssertion.id !== credential.id) throw new Error('The new passkey could not be checked for vault support')
  const assertionPrf = extensionResults(prfAssertion)
  if (!assertionPrf.prfOutput) throw new Error('The new passkey did not return a PRF result')
  try {
    return {
      credential,
      prfOutput: assertionPrf.prfOutput,
      serialized: serializeCredential(credential, prf.clientExtensionResults),
      assertion: serializeCredential(prfAssertion, assertionPrf.clientExtensionResults),
    }
  } catch (error) {
    assertionPrf.prfOutput.fill(0)
    throw error
  }
}

async function supportsImmediateSignIn(): Promise<boolean> {
  try {
    const browser = PublicKeyCredential as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>> }
    return (await browser.getClientCapabilities?.())?.immediateGet === true
  } catch { return false }
}

async function getCredential(envelope: OptionsEnvelope, signal?: AbortSignal, immediate = false): Promise<{ credential: PublicKeyCredential; prfOutput: Uint8Array; serialized: JsonObject }> {
  const options = requestOptions(envelope)
  throwIfAborted(signal)
  // Immediate UI cannot be dismissed programmatically. Still discard any late
  // result after cancellation before reading PRF bytes or verifying it.
  const request: CredentialRequestOptions & { uiMode?: 'immediate' } = immediate
    ? { publicKey: options, uiMode: 'immediate' }
    : { publicKey: options, signal }
  const credential = await navigator.credentials.get(request)
  throwIfAborted(signal)
  if (!(credential instanceof PublicKeyCredential)) throw new Error('Passkey sign-in was cancelled')
  const prf = extensionResults(credential)
  try { return { credential, prfOutput: prf.prfOutput!, serialized: serializeCredential(credential, prf.clientExtensionResults) } }
  catch (error) { prf.prfOutput?.fill(0); throw error }
}

export async function registerPasskey(signal?: AbortSignal, email?: string, onPhase?: (phase: PasskeyPhase) => void, recovery = false, turnstileToken?: string, rememberDays?: 1 | 7): Promise<{ userId: string }> {
  requireWebAuthn()
  if (!recovery && email && await hasRegisteredPasskey(email)) {
    throw new AuthFlowError('already_registered', 'A Linger passkey was already registered in this browser for this email')
  }
  throwIfAborted(signal)
  const envelope = await post<OptionsEnvelope>('register/options', { 'cf-turnstile-response': turnstileToken }, undefined, signal)
  if (email) envelope.options.user = { ...(envelope.options.user as JsonObject), name: email, displayName: email }
  throwIfAborted(signal)
  if (!envelope.userId) throw new Error('Passkey registration did not include an internal account identifier')
  const { credential, prfOutput, serialized, assertion } = await createCredential(envelope, signal, onPhase)
  try {
    throwIfAborted(signal)
    if (!envelope.prfSalt) throw new Error('Passkey registration did not include a wrapping salt')
    const wrappedMasterKey = serializeWrappedMasterKey(await createWrappedMasterKey(prfOutput, envelope.userId, encodeBase64Url(credential.rawId), decodeBase64Url(envelope.prfSalt), () => !signal?.aborted))
    const verified = await post<VerifyEnvelope>('register/verify', {
      response: serialized,
      assertion,
      rememberDays,
      keyDomainVersion: 2,
      ...wrappedMasterKey,
    }, envelope.userId, signal)
    if (verified.userId !== envelope.userId) throw new Error('Passkey registration returned a mismatched account')
    // Remember a committed registration even if the user cancelled while the
    // server response was in flight. Retrying must not create another vault.
    if (email) await rememberPasskeyRegistration(email)
    throwIfAborted(signal)
    return { userId: verified.userId }
  } finally { prfOutput.fill(0) }
}

export async function migrateLegacyVaultKey(userId: string, rawMasterKey: Uint8Array, signal?: AbortSignal): Promise<void> {
  // A 409 means a concurrent login won the migration race; retrying once
  // lets the (now idempotent) server endpoint confirm completion instead
  // of failing this login.
  for (let attempt = 0; attempt < 2; attempt++) {
    const headers = new Headers({ 'Content-Type': 'application/json' })
    await setVaultHeadersForKey(headers, userId, rawMasterKey)
    const response = await fetch('/auth/passkey/migrate-vault-key', {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      headers,
      body: JSON.stringify({ legacyVaultKey: encodeBase64Url(rawMasterKey) }),
      signal,
    })
    if (response.ok) return
    await response.body?.cancel()
    if (response.status === 409 && attempt === 0) continue
    throw new Error('Could not upgrade passkey vault key')
  }
}

// Best-effort repair detection for the rare v2 row still sealed with the
// legacy key. Unlike the mandatory v1 migration, a failed check here does
// not fail the login: most v2 rows are healthy, and a genuinely mis-sealed
// row is retried on the next login or tab restore. Cancellation is the one
// failure that must propagate instead of being swallowed as "not needed".
async function vaultKeyNeedsMigration(userId: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const headers = new Headers()
    setVaultKeyHeader(headers, userId)
    if (!headers.has('X-Linger-Vault-Key')) return false
    const response = await fetch('/auth/passkey/session', {
      headers,
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      signal,
    })
    if (response.ok) return false
    const payload = await response.json().catch(() => null) as { code?: unknown } | null
    return payload?.code === 'vault_key_migration_required' || payload?.code === 'vault_key_mismatch'
  } catch {
    if (signal?.aborted) throw new DOMException('Passkey operation cancelled', 'AbortError')
    return false
  }
}

export async function loginWithPasskey(signal?: AbortSignal, preferImmediate = false, turnstileToken?: string | Promise<string>, rememberDays?: 1 | 7): Promise<{ userId: string }> {
  requireWebAuthn()
  const immediate = preferImmediate && await supportsImmediateSignIn()
  throwIfAborted(signal)
  const envelope = await post<OptionsEnvelope>('login/options', undefined, undefined, signal)
  throwIfAborted(signal)
  const { prfOutput, serialized } = await getCredential(envelope, signal, immediate)
  try {
    const token = await turnstileToken
    throwIfAborted(signal)
    const verified = await post<VerifyEnvelope & { credentialId?: string; wrapper?: WrappedMasterKeyPayload; vaultKeyDomain?: number }>('login/verify', { response: serialized, 'cf-turnstile-response': token, rememberDays }, undefined, signal)
    throwIfAborted(signal)
    if (!verified.userId || !verified.credentialId || !verified.wrapper) throw new Error('Passkey sign-in returned an incomplete vault record')
    await unlockWrappedMasterKey(prfOutput, verified.userId, parseWrappedMasterKey(verified.wrapper, verified.credentialId), () => !signal?.aborted)
    // The extra session check runs only when the server explicitly
    // reported v2, so ordinary logins keep their previous request shape;
    // it repairs the rare v2 row that is still sealed with the legacy key.
    if (verified.vaultKeyDomain === 1 || (verified.vaultKeyDomain === 2 && await vaultKeyNeedsMigration(verified.userId, signal))) {
      const masterKey = getVaultKey(verified.userId)
      if (masterKey) {
        try {
          await migrateLegacyVaultKey(verified.userId, masterKey, signal)
        } finally {
          masterKey.fill(0)
        }
      }
    }
    return { userId: verified.userId }
  } finally { prfOutput.fill(0) }
}

async function verifyExistingPasskey(userId: string, verification: { managementAction: 'add' | 'delete' | 'revoke_sessions' } | { deviceUnlockDays: 1 | 7 }, signal?: AbortSignal): Promise<void> {
  requireWebAuthn()
  const forDeviceUnlock = 'deviceUnlockDays' in verification
  const envelope = await post<OptionsEnvelope>('login/options', forDeviceUnlock ? verification : undefined, userId, signal)
  const options = requestOptions(envelope)
  // This assertion proves presence only; no PRF output is needed for the key.
  delete options.extensions
  const credential = await navigator.credentials.get({ publicKey: options, signal })
  throwIfAborted(signal)
  if (!(credential instanceof PublicKeyCredential)) throw new Error('Passkey verification was cancelled')
  const results = credential.getClientExtensionResults() as JsonObject
  const { prf: _prf, ...safeResults } = results
  await post('login/verify', { response: serializeCredential(credential, safeResults), ...(forDeviceUnlock ? { deviceUnlock: true } : verification) }, userId, signal)
}

export async function verifyDeviceUnlock(userId: string, days: 1 | 7, signal?: AbortSignal): Promise<void> {
  const timeout = AbortSignal.timeout(90_000)
  await verifyExistingPasskey(userId, { deviceUnlockDays: days }, signal ? AbortSignal.any([signal, timeout]) : timeout)
}

export async function addPasskey(userId: string, signal?: AbortSignal, email?: string | null, onPhase?: (phase: PasskeyPhase) => void): Promise<void> {
  requireWebAuthn()
  await verifyExistingPasskey(userId, { managementAction: 'add' }, signal)
  const existingKey = getVaultKey(userId)
  if (!existingKey) throw new Error('Unlock the passkey vault before adding another passkey')
  let prfOutput: Uint8Array | null = null
  try {
    const envelope = await post<OptionsEnvelope>('add/options', undefined, userId, signal)
    if (email) envelope.options.user = { ...(envelope.options.user as JsonObject), name: email, displayName: email }
    throwIfAborted(signal)
    const created = await createCredential(envelope, signal, onPhase)
    prfOutput = created.prfOutput
    throwIfAborted(signal)
    if (!envelope.prfSalt) throw new Error('Passkey registration did not include a wrapping salt')
    const wrappedMasterKey = serializeWrappedMasterKey(await wrapExistingMasterKey(prfOutput, userId, encodeBase64Url(created.credential.rawId), existingKey, decodeBase64Url(envelope.prfSalt)))
    await post('add/verify', { response: created.serialized, assertion: created.assertion, ...wrappedMasterKey }, userId, signal)
  } finally {
    existingKey.fill(0)
    prfOutput?.fill(0)
  }
}

export async function listPasskeys(userId: string, signal?: AbortSignal): Promise<PasskeyCredentialList> {
  const response = await post<{
    credentials: Array<PasskeyCredentialList['credentials'][number] & { nameEnvelope?: string }>
    currentCredentialId: string | null
  }>('credentials/list', {}, userId, signal)
  const credentials = await Promise.all(response.credentials.map(async ({ nameEnvelope, ...credential }) => {
    if (nameEnvelope) {
      const name = await openPasskeyName(userId, credential.credentialId, nameEnvelope)
      return name ? { ...credential, name } : credential
    }
    return credential
  }))
  return { credentials, currentCredentialId: response.currentCredentialId }
}

export async function renamePasskey(userId: string, credentialId: string, name: string, signal?: AbortSignal): Promise<void> {
  const nameEnvelope = await sealPasskeyName(userId, credentialId, name)
  await post('credentials/rename', { credentialId, nameEnvelope }, userId, signal)
}

export async function deletePasskey(userId: string, credentialId: string, signal?: AbortSignal): Promise<void> {
  await verifyExistingPasskey(userId, { managementAction: 'delete' }, signal)
  await post<{ ok: true }>('credentials/delete', { credentialId }, userId, signal)
}

export async function revokeOtherSessions(userId: string, signal?: AbortSignal): Promise<{ ok: boolean; revoked: number }> {
  await verifyExistingPasskey(userId, { managementAction: 'revoke_sessions' }, signal)
  return post<{ ok: boolean; revoked: number }>('sessions/revoke-others', {}, userId, signal)
}
