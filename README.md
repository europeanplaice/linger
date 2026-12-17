# Linger

A private daily diary that saves plain-text entries to your Google Drive or a local folder on your computer.

**[Open Linger](https://linger.europeanplaice.com/)** · [Blog](https://linger.europeanplaice.com/blog/) · [Privacy](public/privacy.html) · [Terms](public/terms-of-service.html)

## Features

- Daily writing with autosave, offline drafts, and cross-device edit conflict handling
- Calendar navigation, past-entry recollections, milestones, and public holidays
- Search, revision history, and restore
- Receive shared text and links in the installed app, then choose whether to add them to a diary entry
- ZIP import/export, including a standalone offline viewer
- Themes, fonts, keyboard shortcuts, English and Japanese UI, and mobile support
- Optional S3 backup to a bucket in your own AWS account
- Passkey-protected account metadata and Google authorization
- Optional offline local folder mode on desktop Chromium browsers (no Google account or sign-in required)

## Your data

Diary entries are stored as one `.txt` file per day in the `linger_diary/` folder in Google Drive. A Google refresh token is encrypted using the passkey-protected key and saved in D1 so Google authorization can be restored after passkey unlock. Short-lived Google tokens accompany authorized requests and are used in memory. The unlocked key is kept in memory; authenticated requests send a domain-separated server metadata subkey derived from it. Reopening or reloading requires a passkey unless an eligible same-origin tab shares its in-memory key or you have enabled "Open my diary automatically next time on this browser". Automatic unlock lasts for 1 or 7 days and uses an encrypted IndexedDB record, an `HttpOnly` cookie, and a grant bound to the session that issued it. New account-scoped drafts, conflict backups, diary caches, local mirrors, milestones, and sync queues are encrypted in browser storage using keys derived from the unlocked passkey-protected key. Account-owned legacy drafts and caches migrate when possible. Unattributed legacy caches, milestones, local mirrors, and old shared sync queues require explicit import; unattributed or conflicting records may remain plaintext for recovery. Some local usage hints, including recently surfaced diary dates, are not encrypted. Google Drive remains the primary copy. See [OAuth privacy and migration](OAUTH-PRIVACY.md) for the security boundary and treatment of previously stored credentials.

When you change a display preference, Linger saves your theme, accent, font, text size and writing language in `settings.json` in the diary folder. Explicit changes to the interface language and holiday calendar also sync across devices. Autosave and automatic unlock remain browser preferences.

S3 backup is optional and requires an AWS account and Terraform setup. AWS verifies your Google identity and issues short-lived credentials for the IAM role you configure; Linger does not need long-lived AWS access keys. It backs up diary entries, not milestones or other settings. Backup work advances while the app is open and authorized. Turning it off does not delete existing objects or versions. See the [S3 setup guide](self-hosted/aws-s3/README.md).

A compatible passkey with WebAuthn PRF support protects the metadata key. If all passkeys are lost, you can create a new Linger account and reconnect to accessible files with the same Google account; old encrypted metadata and local encrypted data, including unsynced drafts and pending changes, cannot be recovered. If old encrypted data remains on this browser, use another browser to continue without deleting it, or clear this site's data only if you accept losing its unsynced data. Ordinary diary saves and reads transfer the entry body directly between the browser and Google Drive. Files in Drive and S3 are plaintext. The browser transfers backups and restores directly between Drive and S3. The backend still handles Google credentials capable of reading Drive files and coordinates backup metadata. See the [Privacy Policy](public/privacy.html) for the host administrator's access and the [passkey notes](PASSKEY-PRIVACY.md) for recovery details.

With autosave off, typing creates a recovery draft on this browser. Open its date in the sidebar and choose Save to send it to Drive, or Discard to remove the local draft. Linger retries submitted saves when connectivity returns. Older drafts without a recorded save preference stay local for review when autosave is off.

Recovery drafts are saved after a short typing delay. Abrupt termination can lose the most recent edits. On the first upgrade from an older storage format, save work and close other Linger tabs before continuing.

### Local folder mode (offline)

On desktop Chromium browsers (Chrome, Edge, Brave, etc.), you can choose **Use a local folder** on the start screen to keep a diary completely offline without a Google account or passkey. It uses the browser's File System Access API to read and write files directly in a folder you choose on your computer:

- `diary-YYYY-MM-DD.txt` — one plain-text file per day (`.txt` only; `.md` entries are not supported in local folder mode)
- `milestones.json` — your milestones and badges
- `settings.json` — theme, accent color, font, language, and auto-save settings for that folder

Local folder mode is completely separate from Google Drive: nothing is uploaded, synced with Google, or backed up to S3, and no Linger account is created. You can move entries between Google Drive and a local folder manually using ZIP export and import. Your browser remembers the selected folder handle in IndexedDB (`linger_local_folder`), and for security will ask you to re-confirm folder permission after restarting the browser. Unlinking a folder removes the browser's saved reference while keeping the folder and all diary files on your device. Local folder mode is disabled on mobile and tablet browsers.

## Development

Requires Node.js 26 and npm 12 (see `.nvmrc` and `package.json`).

```bash
npm ci
npm run dev       # Vite UI only at http://127.0.0.1:5173 (mocked/UI development)
```

For full-stack local development (Google OAuth, WebAuthn PRF passkeys, D1, and `DiaryWriter` Durable Objects):

1. Copy `.dev.vars.example` to `.dev.vars` and fill in `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `SESSION_DOMAIN=http://localhost:5173`, `TURNSTILE_SECRET`, and `RISC_INDEX_PEPPER`.
2. Register `http://localhost:5173/auth/callback` as an authorized redirect URI in your Google Cloud OAuth client, and ensure your Turnstile widget authorizes `localhost` (or set `VITE_TURNSTILE_SITE_KEY` in `.env.local` for a dedicated dev widget).
3. Validate and launch all three local processes (`s3-workflows` Worker, Pages Functions, and Vite) under the single `localhost:5173` origin:

```bash
npm run dev:local:check   # optional: validate .dev.vars and TLS certs
npm run dev:local         # applies local D1 migrations and serves http://localhost:5173
```

Always open `http://localhost:5173` (or `https://localhost:5173` when HTTPS is enabled) — never `127.0.0.1` or `:8788`, because WebAuthn `rpID` forbids IP addresses and OAuth popups target `SESSION_DOMAIN`.

- **Optional local HTTPS (`__Host-` / `__Secure-` cookies)**: generate trusted certificates with `mkcert`:
  ```bash
  mkdir -p .certs && mkcert -cert-file .certs/localhost.pem -key-file .certs/localhost-key.pem localhost
  ```
  Set `SESSION_DOMAIN=https://localhost:5173` in `.dev.vars` and register `https://localhost:5173/auth/callback` in Google Cloud Console. `npm run dev:local` automatically switches to HTTPS when `.certs/localhost.pem` and `.certs/localhost-key.pem` exist (pass `--http` to override).
- **Passkey debugging**: use Chrome DevTools → **WebAuthn** → **Enable virtual authenticator environment** with **Supports PRF** checked so test credentials stay out of your personal password manager. On Android over USB, run `adb reverse tcp:5173 tcp:5173` and open `http://localhost:5173` on the device.
- **Production-like preview & reset**: run `npm run build && npm run preview:local` to test the built `dist/` bundle (including `_headers`, CSP nonces, and the service worker) on `localhost:5173`. Run `npm run dev:reset` to wipe `.wrangler/local-state` and re-apply D1 migrations (also clear browser Site Data and DevTools Virtual Authenticator credentials if resetting passkey state).

See [D1 setup](D1-MIGRATION.md) for migration details.

Useful commands:

```bash
npm run build
npm run ci:local     # build, lint, audit, unit, bundle, deployment, CI, privacy, Worker, and end-to-end checks
npm run ci:local -- --quick   # lint + changed unit tests
```

### Testing

Put state transitions, validation, and UI branches in Vitest (`tests/unit`). Use
React Testing Library for components and Hooks. For behavior spanning a Hook,
API client, and persistent cache, keep those modules real and replace only HTTP;
`useDiary.integration.test.ts` uses fake-indexeddb this way. Control concurrent
responses with deferred promises and debounce time with fake timers.

Keep Playwright for browser behavior (native input constraints, focus, layout,
reloads, cross-tab messaging) and representative App journeys. SearchBar's branch
coverage runs in Vitest; Playwright checks native length enforcement and selecting
a search result in the App. When moving a case, verify its replacement before
removing the browser test.

```bash
npm run test:unit -- tests/unit/searchBar.test.tsx tests/unit/useDiary.integration.test.ts
npm test -- tests/searchBar.test.ts tests/useDiary.test.ts --project=chromium
```

## Deployment and self-hosting

GitHub Actions validates pull requests to `main` and `staging`. Pushes to those branches deploy production (`linger`) and staging (`linger-staging`); the workflow applies D1 migrations, deploys the Workflows Worker, then deploys Pages and checks the public endpoints.

The E2E job resolves its official Playwright container from the exact version in
`package-lock.json` and verifies the registry manifest's SHA256 before using it.
Dependency updates automatically select the matching container; no image version
or digest needs to be updated by hand. An unavailable image fails the preparation
job before browser tests start. Run `npm run test:ci` to check the resolver locally.

To deploy your own fork, configure a Google Cloud OAuth web client with the Drive API enabled and your `/auth/callback` URL registered. Provision Cloudflare Pages, D1, KV, and the `s3-workflows` Worker (see [infra/README.md](infra/README.md) for the Terraform setup used for Pages, D1, KV, and DNS); configure the bindings in the Wrangler files (forks can start from `wrangler.toml.example`) and set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `SESSION_DOMAIN` for both Pages and the Worker. Apply the auth migrations as described in [D1-MIGRATION.md](D1-MIGRATION.md), add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as GitHub Actions secrets, and update the project names and domains in the deployment workflow for your fork.

Passkey sign-in and registration also require the Turnstile widget secret as the Pages secret `TURNSTILE_SECRET` in each deployed environment. The default site key is configured in `src/components/Turnstile.tsx` (overridable via `VITE_TURNSTILE_SITE_KEY` for local dev widgets); by default, use a widget registered for the frontend hostname in `SESSION_DOMAIN`. For local Pages development, add the secret to the ignored `.dev.vars` file and register `localhost` on the widget. Requests fail closed if the secret or verification is unavailable.

Set the Pages secret `RISC_INDEX_PEPPER` to a stable random value of at least 32 characters in each environment. Passkey recovery and Google security notifications use it to match the linked accounts without storing a readable Google identifier. See [D1 setup](D1-MIGRATION.md) for migration and legacy account behavior.

For staging, set `TURNSTILE_SECRET` on the separate `linger-staging` Pages project and ensure `SESSION_DOMAIN` is `https://staging.linger.europeanplaice.com`. The widget must authorize that hostname (or its parent `linger.europeanplaice.com`). The backend checks the exact hostname for the active environment.

Turnstile runs only in a temporary `/verify-human` frame. The default frame shares the app origin, so its scripts can access the parent during verification. For browser-enforced isolation, point a dedicated HTTPS hostname at the same Pages project, authorize it on the widget, and set `VITE_TURNSTILE_FRAME_ORIGIN` to its exact origin (e.g. `https://verify.example.org`, without a trailing slash) both at Vite build time and in the Pages runtime. Use separate hostnames for staging and production. Keep `SESSION_DOMAIN` on the diary host. The verification host serves only the frame, and Siteverify requires its hostname. Verify both login and registration after rollout. The main document's CSP blocks the external Web Analytics script even if Pages injects a beacon.

## Stack

React, TypeScript, and Vite on Cloudflare Pages and Workers. Google Drive stores diary files (or a user-selected local folder on desktop Chromium browsers via the File System Access API); D1 stores passkey credentials and encrypted account metadata. Durable Objects coordinate diary writes and S3 sync state. Optional S3 backup uses authorized browser requests while the app is open. Passkey unlock protects Cloudflare metadata and browser-local storage; diary files in Drive, local folders, and S3 stay plaintext. See [passkey privacy and rollout](PASSKEY-PRIVACY.md) for key handling, recovery, and migration requirements.
