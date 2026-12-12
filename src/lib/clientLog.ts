// Never forward exception objects, stack traces, URLs or free-form messages.
type ErrorCode =
  | 'service_worker_register'
  | 's3_settings_load'
  | 's3_collision_check'
  | 's3_connection_test'
  | 'share_app'
  | 'import_milestones'
  | 'import_parse'
  | 'import_entries'
  | 'render'
  | 'google_sign_in'
  | 'save_resume'
  | 'share_entry'
  | 's3_backfill_load'
  | 's3_backfill_advance'
  | 'milestones_save'
  | 'milestones_refresh'
  | 'milestones_open'
  | 's3_auto_retry'
  | 's3_retry'
  | 'drive_refresh'
  | 'entries_load'

export function logClientError(code: ErrorCode, error: unknown): void {
  const status = error && typeof error === 'object' && 'status' in error ? error.status : null
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
    console.error(code, status)
  } else {
    console.error(code)
  }
}
