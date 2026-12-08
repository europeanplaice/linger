-- Allow 'revoke_sessions' action in passkey_management_grants.
CREATE TABLE passkey_management_grants_next (
  session_id TEXT PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN ('add', 'delete', 'revoke_sessions')),
  expires_at INTEGER NOT NULL
);
INSERT INTO passkey_management_grants_next (session_id, action, expires_at)
SELECT session_id, action, expires_at FROM passkey_management_grants;
DROP TABLE passkey_management_grants;
ALTER TABLE passkey_management_grants_next RENAME TO passkey_management_grants;
CREATE INDEX passkey_management_grants_expiry ON passkey_management_grants(expires_at);
