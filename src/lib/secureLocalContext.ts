import { getAccountSnapshot } from './accountSession'
import { verifyDraftKey } from './encryptedLocalStore'
import type { DraftKeyGuard } from './encryptedLocalStore'
import { getVaultRevision, getVaultUserId } from './passkeyVault'

export function sameLocalOwner(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

/** Capture a verified account and fail if it or the unlocked key changes. */
export function captureLocalContext(owner?: string) {
  const account = getAccountSnapshot()
  const userId = getVaultUserId()
  const revision = getVaultRevision()
  const verifiedOwner = account.verifiedEmail
  if (!verifiedOwner || !account.account || !userId || (owner && !sameLocalOwner(owner, verifiedOwner))) {
    throw new Error('A verified account and unlocked passkey are required for local data')
  }
  return {
    userId,
    owner: verifiedOwner,
    assertCurrent: () => {
      if (getAccountSnapshot() !== account || getVaultUserId() !== userId || getVaultRevision() !== revision) {
        throw new Error('Account or passkey changed during local data operation')
      }
    },
  }
}

type LocalContext = ReturnType<typeof captureLocalContext>
export type PreparedLocalContext = LocalContext & { guard: DraftKeyGuard }

// Verifying the draft-key marker costs a SHA-256, two HKDF derivations, an
// IndexedDB read and an AES-GCM decrypt. The guard only depends on the unlocked
// vault key and authenticated account, so reuse it for the many small
// reads/writes within one session (for example decrypting each on-demand search
// snippet) instead of re-verifying every record access. The caller's captured
// context is still asserted per call so an account or vault change surfaces.
let verified: { key: string; promise: Promise<DraftKeyGuard> } | null = null

export async function prepareLocalContext(owner?: string): Promise<PreparedLocalContext> {
  const state = captureLocalContext(owner)
  const key = JSON.stringify([state.userId, state.owner.toLowerCase(), getVaultRevision(), getAccountSnapshot().account])
  let entry = verified
  if (entry?.key !== key) {
    const promise = verifyDraftKey(state.owner, state.userId, state.assertCurrent)
    entry = { key, promise }
    verified = entry
    promise.catch(() => { if (verified?.promise === promise) verified = null })
  }
  const guard = await entry.promise
  state.assertCurrent()
  return { ...state, guard }
}
