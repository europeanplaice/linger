-- The wrapping secret stays in the browser. Only the grant ID, digest and
-- deadline are stored on the session that issued it.
ALTER TABLE auth_sessions ADD COLUMN device_unlock_id TEXT;
ALTER TABLE auth_sessions ADD COLUMN device_unlock_digest TEXT;
ALTER TABLE auth_sessions ADD COLUMN device_unlock_expires_at INTEGER;
ALTER TABLE auth_sessions ADD COLUMN device_unlock_confirmed_days INTEGER;
ALTER TABLE auth_sessions ADD COLUMN device_unlock_confirmed_until INTEGER;
CREATE INDEX auth_sessions_device_unlock_id ON auth_sessions(device_unlock_id) WHERE device_unlock_id IS NOT NULL;

ALTER TABLE passkey_challenges ADD COLUMN device_unlock_session_id TEXT;
ALTER TABLE passkey_challenges ADD COLUMN device_unlock_days INTEGER;
