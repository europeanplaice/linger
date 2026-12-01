import type { Env } from '../../../_shared/session'
import { revokeOtherSessions } from '../../../_shared/passkeys'

export const onRequestPost: PagesFunction<Env> = (context) => revokeOtherSessions(
  context.request,
  context.env,
  typeof context.waitUntil === 'function' ? p => context.waitUntil(p) : undefined,
)
