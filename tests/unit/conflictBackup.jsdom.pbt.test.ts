import 'fake-indexeddb/auto'
import { act, renderHook } from '@testing-library/react'
import * as fc from 'fast-check'
import { afterEach, expect, it } from 'vitest'
import { useConflictBackup } from '../../src/hooks/useConflictBackup'
import { setActiveAccount } from '../../src/lib/accountSession'
import { conflictBackups, preserveConflict } from '../../src/lib/conflictBackup'
import { clearVaultKey, unlockVaultWithKey } from '../../src/lib/passkeyVault'
import { pbtParams } from './_helpers/pbt'

afterEach(() => {
  setActiveAccount(null)
  clearVaultKey()
})

it('protects a replacement backup until the user reviews it, even at the same timestamp', async () => {
  const owner = 'backup@example.com'
  const date = '2026-05-01'
  await unlockVaultWithKey('backup-test', new Uint8Array(32).fill(7))
  setActiveAccount(`email:${owner}`, false, owner)
  const store = conflictBackups(owner)
  await fc.assert(fc.asyncProperty(fc.string(), fc.option(fc.string()), async (local, remote) => {
    const hook = renderHook(() => useConflictBackup(owner, date))
    try {
      await act(async () => preserveConflict(owner, date, local, remote))
      const original = hook.result.current.backup!
      const replacements = [
        { ...original, local: local + '!' },
        { ...original, local: local + '!', remote: remote === null ? '' : null },
      ]
      replacements.push({ ...replacements[1], savedAt: original.savedAt + 1 })
      for (const next of replacements) {
        // Another tab writes without notifying this tab's in-memory listeners.
        await store.update(date, () => next)
        await act(async () => { await hook.result.current.forget() })
        expect(await store.get(date)).toEqual(next)
        expect(hook.result.current.backup).toEqual(next)
      }
      await act(async () => { await hook.result.current.forget() })
      expect(await store.get(date)).toBeNull()
      expect(hook.result.current.backup).toBeNull()
    } finally {
      hook.unmount()
    }
  }), pbtParams(20))
})
