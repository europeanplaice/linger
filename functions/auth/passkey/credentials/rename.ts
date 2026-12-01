import type { Env } from '../../../_shared/session'
import { renameCredential } from '../../../_shared/passkeys'

export const onRequestPost: PagesFunction<Env> = (context) => renameCredential(
  context.request,
  context.env,
  typeof context.waitUntil === 'function' ? p => context.waitUntil(p) : undefined,
)
