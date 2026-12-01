import type { Env, Data } from '../../_shared/session'
import { forwardS3Backup } from '../../_shared/s3BackupRequest'

export const onRequestPost: PagesFunction<Env, string, Data> = context => {
  const params = new URL(context.request.url).searchParams
  const done = params.get('done')
  const updatedAt = params.get('updatedAt')
  const checkpoint = done !== null && /^\d{1,12}$/.test(done) && updatedAt && updatedAt.length <= 32
    ? { done: Number(done), updatedAt }
    : undefined
  return forwardS3Backup(context, { kind: 'continue', ...(checkpoint ? { checkpoint } : {}) })
}
