import type { Env } from '../../_shared/session'
import { migrateVaultKeyDomain } from '../../_shared/passkeys'

export const onRequestPost: PagesFunction<Env> = ({ request, env }) => migrateVaultKeyDomain(request, env)
