# OAuth privacy boundary

The current passkey design is described in [PASSKEY-PRIVACY.md](PASSKEY-PRIVACY.md).
Google identifiers and Drive metadata are sealed with a user key instead of
stored as plaintext session fields. Google authorization still uses the backend
authorization-code flow. Diary files remain plaintext.
The legacy credential cleanup requirements below are retained for historical
deployments and must not be mistaken for operations already performed.

Google refresh tokens are encrypted with the passkey-protected account key before
being stored in D1. Plaintext OAuth credentials and AWS temporary credentials must
not be persisted in D1, KV, Durable Objects, Workflow state, logs, or browser storage.
The server handles the key and tokens in request memory, and a compromised server
or maliciously modified application can capture them while the vault is unlocked.

Short-lived Google credentials are kept in browser memory. A request may pass them
to the backend for an operation the user authorizes. The backend may use them in
request memory and synchronous service calls, but may persist only session and
sync metadata and the encrypted refresh token. A session cookie or a database dump
alone cannot unlock the token and authorize a Drive operation.

Session storage does not retain Google email addresses. The session endpoint reads
the email for display from the verified request-scoped identity token. When
`RISC_INDEX_PEPPER` is configured, `passkey_users` stores a keyed HMAC-SHA-256
blind index of the Google subject so RISC events with a `sub` revoke only the
matching indexed accounts while clearing their encrypted refresh credentials.
The handler returns a retryable error for actionable events without the pepper
and for email-only events. D1 commits revocation with the SET `jti` digest, which
is retained until expiry to prevent replay. Migration 0004
clears existing D1 emails; scheduled cleanup removes legacy KV email index keys.
Historical backups and logs require separate retention and deletion review.

Reloading or closing the page discards its plaintext Google credentials and unlocked
passkey key; see PASSKEY-PRIVACY.md. After
unlock, the saved refresh credential can renew access without another Google
authorization. Revocation or expiry requires reconnecting Google. S3 work advances while the app is open and the
user's authorization remains valid; progress metadata can survive a pause, but
credentials cannot be placed in a durable job to keep it running unattended.

## Diary writes and live sync

For ordinary reads, saves, revisions, and deletions, the browser looks up files,
checks the reviewed file ID and version, and talks directly to Google Drive.
It requests the resumable upload URL, sends the text, and checks the receipt.
Deletion moves the reviewed file to Drive trash. The browser queues optional
S3 reconciliation after a confirmed save.

Pages authenticates the account and still handles the server metadata subkey.
The write endpoint does not request a Google token. It routes a narrow command
and a session digest to the account's DiaryWriter. The object coordinates
per-entry leases and relays notifications. It receives no Drive credentials,
vault key, plaintext date, file ID, version, byte count, or readable upload URL
through this protocol. The Worker service handles encrypted folder pointers
and preference reservations separately. OAuth, session and S3 operations
still process credentials. DiaryWriter shares a Worker deployment with S3,
so these changes do not isolate an attacker who controls the entire deployment.

The browser derives separate HMAC and AES-GCM keys from the unlocked vault.
The HMAC identifies the same date across devices. Encrypted records bind to
the account and purpose, and pending writes and file hints also bind to the
entry key. The browser stages recovery data before sending the body or moving
a file to trash. After 60 seconds another authorized device can take over a
lease. The pending record survives expiry, disconnects, and object eviction.
Before issuing another upload, the browser verifies completion or expiry
with Drive. If incomplete, it attempts cancellation and checks again. A
missing confirmation keeps the record pending. An ambiguous trash operation
blocks further writes to the same date until Drive shows the target gone or
the same reviewed deletion succeeds. If the target file is still intact at the
same or a newer version, the user can review it in Drive and choose to keep it.
Under a new lease the browser rechecks the exact pending envelope, file ID and
reviewed version before retiring the old request without writing to Drive and
advancing the per-entry deletion generation so older offline deletion requests
for that entry are cancelled. This cannot recall
an already dispatched Drive request. Changes made outside cooperating Linger
clients can still race the version check.

Socket presence, sharing append notifications and diary updates carry
browser-encrypted payloads. The S3 service seals backup events with the server
metadata subkey. Timing, record sizes, active sessions, repeated access to
the same entry and bulk activity remain visible.

### Release checks

Deploy the Worker and Pages changes together, updating the Worker first.
Old write requests fail closed and clients need to reload. Do not roll back to
a writer unaware of outstanding leases. The first authenticated folder lookup
clears obsolete file caches and reservations. Old pending uploads are handled
separately. An unlocked browser checks each old session with Drive before
replacing it with an encrypted file hint. Historical copies are unaffected.

Verify with a disposable account on staging that browser CORS permits reading
the Location header, status probes and cancellation. Test simultaneous first
saves, lost PUT responses, interrupted trash requests, folder changes, socket
reconnection and S3 restore on separate devices.

Diary files are plaintext in Drive and in the optional S3 backup. The browser
exchanges the Google ID token directly with regional AWS STS. Temporary AWS
credentials stay in memory for the operation. The browser reads and writes
S3 objects directly, including during restore. Cloudflare still receives a Drive
access token for metadata, coordinates batches, and records progress. It receives
neither the diary body nor AWS credentials for these transfers. Legacy S3
proxy routes return 410. An operator who can alter the running backend or frontend can use
the Google credentials available during an authorized operation to access diary
contents. Protecting against a malicious code publisher also requires an
independently trusted client distribution mechanism.

## Diagnostics and deployment checks

Application logs and persisted error summaries must not contain diary text,
OAuth credentials, AWS temporary credentials, request bodies, or raw provider
errors. Search requests carry their query in the request body rather than the
application URL. Authentication and API responses containing private data must
not be cached. Do not add sensitive values to logs, traces, error reports, or
Workflow step outputs. Keep error summaries to fixed text or bounded HTTP status.

CI's `npm run test:privacy` exercises selected D1, KV, Durable Object, browser,
request and diagnostic boundaries with sentinel values. It is a regression check,
not proof that all code paths or provider configurations comply. Before release,
review Pages and Workers invocation logs, query-string and header capture,
traces, Logpush, Tail Workers, analytics, and any third-party error reporting in
the actual Cloudflare account. In particular the OAuth callback URL carries an
authorization code and state: verify that URLs and credentials are not retained
or exported by those settings. Do not use real user tokens or diary text in the
review. Audit and remediate any historical logs, backups, or deployments separately;
source changes cannot erase them. Document the settings and repeat this review
when observability or hosting configuration changes.

## Existing credentials and rollout

Removing a token from a live database does not revoke its Google authorization.
Previously stored tokens can remain in KV, exported backups, D1 Time Travel,
old deployments, or other historical copies. A deployment must not claim those
credentials are inaccessible merely because a migration cleared live rows.

The production release remains gated on real Google and S3 staging acceptance.
The staging deployment is a rehearsal; it does not establish that production
credentials have been invalidated.

Before declaring the production migration complete:

1. Rehearse Google authorization, access to preexisting diary files and the folder,
   two tabs, saves, account switching, logout, and S3 pause/resume on staging. Use a
   dedicated account and isolated S3 target. Check the existing S3 role's Google
   audience and subject binding; changing OAuth clients can change that audience.
2. Freeze the old Pages/Worker deployments, scheduled jobs, and Workflow consumers
   and producers during the cutover. Prevent automatic or manual rollback to code
   that can use or write persistent credentials.
3. **Before applying migration 0002 to production**, invalidate the old Google
   grants. Prefer revoking the existing grants while retaining the current OAuth
   client and project. A controlled one-time process must read legacy D1 session
   payloads and legacy KV `session:*` records in memory, extract the refresh tokens
   (or access tokens where no refresh token exists), and POST each credential to
   `https://oauth2.googleapis.com/revoke`. Do not export the database or write
   credentials, response bodies, or request bodies to a file, log, trace, or CI
   artifact. Record aggregate counts and sanitized outcomes only. Stop on unresolved
   failures; do not silently discard the only live records needed for revocation.
4. Allow for Google's revocation propagation, and verify representative old refresh
   tokens fail to refresh and old access tokens fail a Drive request. Google says
   revocation applies to that user's grants for the **Google Cloud project**, across
   its OAuth clients; rehearse without revoking a production user's grant from a
   staging test. Clearing a session or rotating a client secret is not revocation.
5. Apply migration 0002 to tombstone old D1 sessions, deploy the metadata-only code,
   disable legacy imports, and remove credential-bearing KV records and exports.
   Reauthorize with the existing client and verify access to preexisting Drive
   content plus S3. A new client/project must not be substituted without verifying
   existing Drive file access and updating the user's S3 audience configuration.
6. Treat D1 Time Travel and exports as historical credential-bearing copies. Restrict
   access and never use them as a credential rollback. Keep them restricted until
   expiry/deletion, and reapply the metadata-only migration before serving a restored
   database. KV deletion can propagate asynchronously; it is cleanup, not an instant
   credential-invalidation boundary.

Do not use OAuth-client deletion as the default revocation method. Retiring a client
has broader consequences and is not evidence that every previously issued access
token has become unusable. Verify invalidation through the applicable Google OAuth
service and preserve the existing client unless its replacement has been rehearsed.

If migration 0002 already ran before revocation, do not restore Time Travel over
production to recover the lost credential payloads. Use an authorized isolated copy
if one exists, or have account owners revoke access in Google Account permissions.
Block legacy runtimes throughout; access-token expiry alone does not invalidate a
still-valid refresh token. Never claim a historical copy is safe merely because the
live database has been scrubbed.

Google sign-in and consent must be completed by the account owner. Operators must
not request passwords or copied OAuth tokens for the acceptance test. Production
revocation and rollout proceed only after staging acceptance and a verified
revocation mechanism; this document does not mean those operations have run.

### Historical S3 credentials

Google OAuth grant revocation must not be treated as revoking already-issued Google
identity JWTs or AWS STS credentials. Treat an old identity JWT as potentially usable
at AWS until its signed expiry. The app requests STS sessions of 900 seconds (15 minutes;
historical deployments requested up to 12 hours).
Stop legacy issuance and account for the last possible session issuance before
waiting out that duration. If immediate invalidation is required, the AWS role
owner must use the documented role-session revocation or permissions controls;
this affects other active users of the role and requires separate coordination.
Changing only the role's maximum future session duration does not shorten an
already-issued session. No AWS role or session is changed by this source release.

References: [Google OAuth grant revocation](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke),
[Drive authorization scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth),
[KV deletion](https://developers.cloudflare.com/kv/api/delete-key-value-pairs/),
[Google ID-token claims](https://developers.google.com/identity/openid-connect/openid-connect),
[AWS STS session duration](https://docs.aws.amazon.com/STS/latest/APIReference/API_AssumeRoleWithWebIdentity.html),
[AWS role-session revocation](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_revoke-sessions.html),
[Google's browser token model](https://developers.google.com/identity/oauth2/web/guides/use-token-model),
[D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/),
[D1 retention limits](https://developers.cloudflare.com/d1/platform/limits/).
