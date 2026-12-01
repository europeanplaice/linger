import type { Env } from '../../../_shared/session'
import { deleteCredential } from '../../../_shared/passkeys'

export const onRequestPost: PagesFunction<Env> = (context) => deleteCredential(
  context.request,
  context.env,
  typeof context.waitUntil === 'function' ? p => context.waitUntil(p) : undefined,
)
