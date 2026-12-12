import { expect, it, vi } from 'vitest'
import { onRequestPost } from '../../functions/api/s3/finish'

const id = crypto.randomUUID()
function send(body: unknown, backup = vi.fn()) {
  return onRequestPost({
    request: new Request('https://example.test/api/s3/finish', { method: 'POST', body: JSON.stringify(body) }),
    data: { accessToken: 'drive', idToken: 'google-id', sessionId: 'sid', session: { user_id: 'account', vault_key: 'key', expires_at: 123 } },
    env: { S3_WORKFLOW_SERVICE: { backup } },
  } as never)
}

it('forwards only the lease id and success flags with the Drive metadata authorization', async () => {
  const backup = vi.fn(async () => Response.json({ ok: true }))
  expect((await send({ id, outcomes: [true, false] }, backup)).ok).toBe(true)
  expect(backup).toHaveBeenCalledExactlyOnceWith({
    sessionId: 'sid', accountKey: 'account', vaultKey: 'key', accessToken: 'drive', expiresAt: 123,
    operation: { kind: 'finish', id, outcomes: [true, false] },
  })
})

it.each([
  { id, outcomes: [true], content: 'private diary' },
  { id, outcomes: ['raw error'] },
  { id, outcomes: [] },
  { id, outcomes: Array(7).fill(true) },
  { id: 'wrong', outcomes: [true] },
])('rejects invalid or sensitive acknowledgement payloads', async body => {
  const backup = vi.fn()
  expect((await send(body, backup)).status).toBe(400)
  expect(backup).not.toHaveBeenCalled()
})

it('accepts only known failure categories for unsuccessful dates', async () => {
  const backup = vi.fn(async () => Response.json({ ok: true }))
  expect((await send({ id, outcomes: [true, false], reasons: [null, 'denied'] }, backup)).ok).toBe(true)
  for (const reasons of [['auth', null], [null], [null, 'Private text'], [null, { code: 'timeout' }]]) {
    expect((await send({ id, outcomes: [true, false], reasons }, backup)).status).toBe(400)
  }
  expect(backup).toHaveBeenCalledTimes(1)
})
