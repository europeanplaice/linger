import type { Env, Data } from '../../_shared/session'
import { jsonResponse } from '../../_shared/session'

export const onRequestPost: PagesFunction<Env, string, Data> = async (context) => {
  if (!context.data.session) return jsonResponse({ error: 'Unauthorized' }, 401)
  return jsonResponse({ error: 'Direct Google Drive revisions access is required; please reload the app.' }, 410)
}
