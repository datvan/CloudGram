# Security fixes and rollback

All five fixes default to enabled. Only the exact value `0` disables a fix;
unset, `1`, and other values keep it enabled. No database migration or dependency
change is needed. Disable only the affected fix: rollback restores its previous
security exposure.

| Flag                                  | Configuration              | Protection                                                                                                                                                                        |
| ------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CLOUDGRAM_DIAG_LOG`                  | API environment            | `0` disables API access logs and client diagnostic ingestion at startup; `/api/log` returns 204                                                                                   |
| `VITE_FEATURE_DIAG_LOG`               | Frontend build environment | `0` disables browser diagnostic collection, listeners and sending; rebuild and reload tabs                                                                                        |
| `VITE_FEATURE_FILE_ENCRYPTION`        | Frontend build environment | `0` disables encryption for new uploads; existing encrypted files still require their keys                                                                                        |
| `VITE_FEATURE_SLICE_INTEGRITY`        | Frontend build environment | Default on; only `0` disables per-slice `partsHash` at upload, quick checks after split uploads, whole-file download hash checks and on-demand quick/deep checks in Details         |
| `VITE_FEATURE_PARITY`                 | Frontend build environment | Default on; only `0` disables automatic protection, recovery operations and the protection UI for split files                                                                    |
| `VITE_SECURITY_STREAM_GUARD`          | Frontend build environment | Stream requests (`/stream/` and `/share-stream/`) require a requesting tab and audio/video destination; responses carry restrictive CSP and nosniff, with passive MIME fallback |
| `VITE_SECURITY_UPLOAD_OWNER`          | Frontend build environment | Queued, retrying and in-flight uploads remain bound to their original account session; stale dialogs, resume, Dropbox and URL import producers stop before enqueuing into a different account; share creation/revocation, tree backup, restore and Telegram import also stop after an account change |
| `VITE_SECURITY_LOG_OWNER`             | Frontend build environment | Pending upload-log batches capture owner and key before logout; reads discard results after an account switch                                                                     |
| `CLOUDGRAM_SECURITY_CREDENTIAL_GUARD` | API environment            | Login cannot issue a session using a verifier superseded during password verification                                                                                             |
| `CLOUDGRAM_SECURITY_SHARE_QUOTA`      | API environment            | Share count and quota checks run immediately before reservation without an intervening await                                                                                      |

| `CLOUDGRAM_SHARED_TELEGRAM` | API environment | `0` disables shared sessions and approval (404); restart API |
| `VITE_FEATURE_SHARED_TELEGRAM` | Frontend build environment | `0` uses manual linking; rebuild and reload |

`CLOUDGRAM_ADMINS` lists admin usernames, comma-separated and case-insensitive. Unset or empty means no admins. Only admins can obtain, store or fetch Telegram sessions or enable and use quick login. Restart the API after changes.

Shared Telegram grants each authorized admin a full session for the same Telegram account, including all its messages. The API host can decrypt the root session. Unlinking does not revoke issued sessions; revoke them in Telegram settings.

The Telegram proxy binds ownership to the immutable account ID; startup refuses
any ledger file that is not ID-keyed (no username migration). Deleting an
account drops its ledger; setup reset preserves it. Mutations require the live
browser lease. Proxy calls are rate limited and Telegram calls share a bounded
concurrency queue. Upload batches contain up to eight 512 KiB parts; at most six part requests per account are in flight. Deploy compatible browser and API changes together.

The API host also stores the 2FA password encrypted with `CLOUDGRAM_TG_ROOT_KEY`. A VPS compromise could take over the Telegram account. Roll back with `CLOUDGRAM_SHARED_TELEGRAM=0` or `cloudgram-admin telegram-password-clear`.

## Frontend rollback

Browser diagnostics default on. Set `VITE_FEATURE_DIAG_LOG=0` and rebuild to
stop collection and sending; this removes browser evidence for upload debugging.
`CLOUDGRAM_DIAG_LOG=0` separately disables API ingestion and access logs.
Diagnostic events always use the current upload session scope, even when
`VITE_SECURITY_UPLOAD_OWNER` or `VITE_SECURITY_LOG_OWNER` is off; those flags'
existing upload and upload-log rollback behavior is unchanged.

Set `VITE_FEATURE_SLICE_INTEGRITY=0` and rebuild to stop recording new hashes
and running checks and remove the Details panel row. Existing hashes stay in
records and are ignored. Close existing app tabs and reopen after the change.

Set `VITE_FEATURE_PARITY=0` and rebuild to disable automatic protection,
recovery and the protection UI. Reopen app tabs. Existing records behave as
before; parity metadata and stored messages are not deleted. Remove the override
or set it to `1`, then rebuild and reload to restore the feature. See
[parity recovery](parity-recovery.md).

Set the affected `VITE_SECURITY_*` value to `0` in the build environment and
rebuild with `npm run build`. Publish the resulting frontend using the normal
deployment process. Changing the VPS API environment alone does not change
frontend flags. To restore protection, remove the override or set it to `1`,
then rebuild and publish again.

Close existing app tabs and reopen after either change. Streaming uses the flag
in the service-worker script registration URL. An already loaded tab or active
worker can retain the previous policy until worker activation and page reload;
verify the active worker URL in browser developer tools. Flag values in a page
URL or localStorage do not configure these fixes.

## API rollback

Set the affected `CLOUDGRAM_SECURITY_*` value to `0` in
`/etc/cloudgram-api.env`, then restart `cloudgram-api`. Remove the override or
set it to `1` and restart to restore protection. Keep all other environment
values unchanged. Each API process must use the same settings.

## Upload behavior

Logout invalidates the tab's upload session before asynchronous logout work.
The browser stops stale jobs instead of sending them through another account.
Existing upload-log records stay under their original account for its resume
flow. A request already dispatched to Telegram cannot be recalled by a flag or
logout; it remains associated with the original client. Reconnect or lease
reacquisition without logout preserves the account session and normal retries.

If saving the uploaded message ID fails, the original is kept and the transfer
panel offers **Lưu lại và thử xoá bản gốc**. This action retries tree persistence
before deletion, verifies the same message ID is still on a live record outside
the trash, and retains the original if saving fails again. Account scope and
local file identity/permission checks still apply. Retry does not upload a
second Telegram copy. The handle is held in this tab; keep the tab open to retry.

## Slice integrity

Each slice's `partsHash` is SHA-256 over the concatenated SHA-256 hashes of its
512 KiB stored parts, tagged `alg: 'sha256-parts-512k'`. It hashes stored bytes:
ciphertext for encrypted files. It is not comparable to `sha256sum`. Each entry
of `parts` stores `partsHash`, `alg` and `hashSource` (`upload` or `readback`);
the file entry stores `integrity`.

Quick checks run after split uploads or on demand and check that each slice
exists with the recorded size; they download no bytes. Deep checks run on demand,
download every slice and write nothing. Full downloads check hashes automatically;
ranged reads and old records without hashes skip that check. Old records are
unverified, never broken solely because hashes are missing; a deep check records
their hashes with `hashSource: 'readback'`. A hash mismatch is never retried.
Nothing is ever deleted automatically.

## Validation status

Regression cases live in `server/test/security.test.js` and
`server/test/browser-security.test.js`. They cover enabled and disabled policy,
quota concurrency, a superseded credential snapshot, blocked stream navigation,
account switching before queued upload, dialogs, Dropbox resolution or media preparation completes, and
deferred log ownership. Browser tests use isolated substitutes for Telegram,
IndexedDB and service-worker events; they do not prove real browser playback.

Development validation: 40/40 tests passed with dummy fixtures, along with lint,
production build, static JavaScript syntax and `git diff --check`. Independent
Standards and Spec reviews found no required changes. The earlier security
audit was source-only; these development checks do not retroactively confirm
its production exploit hypotheses. Whole-repository Prettier reports existing
formatting debt; formatting is checked separately for changed files.

Live playback with Telegram (including seeking and storyboards), account
switch/resume and service-worker rollback still need browser validation.

## Agent maintenance checklist

1. Keep all five flags default-on and operator-controlled. Frontend flags are
   compiled by Vite; API flags are read at process startup. Use the names in the
   table above and the exact `0` opt-out convention.
2. Preserve both enabled and disabled paths. Update regression tests when a
   guarded behavior changes; disabled behavior intentionally restores the old
   exposure, so document the risk before using rollback.
3. Bind async upload producers, queue jobs and completion work to the original
   `uploadScope()` object. Logout invalidates it; same-account connection/lease
   changes preserve it. Keep pending log batches under their captured owner/key.
4. Keep quota recount and reservation in the same synchronous turn, and check
   the current user/verifier after asynchronous credential verification.
5. Run the package's API tests, lint and production build; check formatting on
   changed files. Report fixture checks separately from real Telegram/browser
   checks. Verify the active service-worker registration after flag changes.
6. Update this canonical document, environment examples and both agent pointers
   together when the flag contract changes. Publish and deploy only with user
   authorization; verify deployed assets and API health after deployment.
7. `CLOUDGRAM_DIAG_LOG` is an API startup flag, enabled unless set to `0`.
   Test enabled and disabled ingest and access logging; restart the API after changes.
   `VITE_FEATURE_DIAG_LOG` is a separate default-on frontend build flag; test
   both branches and rebuild and reload tabs after changing it.
8. After touching upload, download or the Details panel integrity row, run
   `node --test src/utils/*.test.js`, `npm run lint` and `npm run build`.
9. Verify parity with the flag enabled and with `VITE_FEATURE_PARITY=0`: when
   off, no automatic protection runs, no protection row appears, and old
   records behave as before. Rollback is setting the flag to `0`, rebuilding
   and reloading; it deletes no stored metadata or messages.

## Playing in an outside player (VPS relay)

These are features, not security fixes, but they move video through the VPS, so
they are listed here. Direct tgx flags require `1`; other flags are described below.

| Flag                           | Configuration              | Effect                                                                                        |
| ------------------------------ | -------------------------- | --------------------------------------------------------------------------------------------- |
| `VITE_FEATURE_EXTERNAL_PLAYER` | Frontend build environment | The "Mở bằng PotPlayer, VLC..." button; `0` removes it                                        |
| `CLOUDGRAM_PLAY`               | API environment            | `0` makes `POST /api/play` answer 403 `play_off`; existing addresses stop at the next restart |
| `CLOUDGRAM_TGX_DIRECT`         | API environment            | `1` enables per-upload keys for direct tgx part PUTs; default off, restart API after changes  |
| `CLOUDGRAM_TGX_DIRECT_READ`    | API environment            | `1` enables per-browser keys for direct tgx reads; default off, restart API after changes |
| `CLOUDGRAM_PLAY_CACHE_MB`      | API environment            | Cache cap for all videos together (default 1024 MB); each video also keeps at most 512 MB     |
| `VITE_PLAY_DIRECT_URL`         | Frontend build environment | Where the tab puts chunks and polls, past Cloudflare (below); empty = the page's own address  |

How it works (`server/play.js`): the signed-in tab opens a session and answers
the server's long-poll for 2 MiB chunks, reading them from Telegram; the player
reads `/api/p/<token>/<name>` with Range and no cookie. The token is random and
is the only credential. **The video passes through the VPS unencrypted**, and
anyone holding the address can read it until the tab closes (`pagehide` sends a
DELETE), "Dừng" is pressed, the account signs out, changes its password or
signs out its other browsers, the tab goes silent for 90 s while no player is
asking, 12 h pass, or the API restarts (it empties `/var/lib/cloudgram-api/play`
at start). Limits: 3 videos per account, 8 in all, and none start with less
than 1 GiB of free disk plus 512 MB for the video itself.

Verify: `npm run test:api` (`play.test.js`, `external-player.test.js`). Not
verified without a real Telegram account: a real player on the VPS address,
Cloudflare's terms and timeouts for video, `potplayer://https://...` in Chrome.

### Direct upload past Cloudflare

For Telegram proxy uploads, `CLOUDGRAM_TGX_DIRECT=1` returns a random per-upload
key at start. `PUT /api/tgxd/<uploadId>/<index>` uses `X-Upload-Key` without a
cookie and retains the account's lease and upload limits. Keys expire with the
upload and are revoked on finish, cancellation, logout, account reset or deletion.
Set the flag to `0` and restart to disable the route and discard existing keys.
The browser uses `VITE_PLAY_DIRECT_URL` when both it and the key are present;
network failure falls back to the cookie route for the rest of that upload.
The direct-host nginx location permits only PUT and OPTIONS from the app origin.
Copy-mode share uploads (`PUT /api/shares/<id>/chunks/<index>`) also accept a
per-share `X-Share-Key` on the direct host (revoked on completion, removal,
logout, password change, reset or account deletion) and fall back to the
same-origin cookie route if unreachable.

### Direct Telegram proxy reads

`CLOUDGRAM_TGX_DIRECT_READ=1` enables `POST /api/tgx/read-key` for a signed-in
browser holding the account lease. It returns a one-hour in-memory key; issuing
another for the same account and browser replaces it. `GET /api/tgxd/file/<id>`
and `GET /api/tgxd/thumb/<id>` accept the key in `X-Read-Key` without a cookie.
They enforce the same ownership, range and rate limits as cookie reads and renew
the bound browser's lease. Logout, session drop, account reset or deletion revoke
keys. Set the flag to `0` and restart to disable these routes and discard keys.
When `VITE_PLAY_DIRECT_URL` is set, the browser obtains a key lazily and reads
through the direct host without cookies. On direct failure it uses the cookie
route for five minutes; aborted reads do not fall back. The direct nginx location
allows GET and OPTIONS with `X-Read-Key` from the app origin only.

Set `VITE_PLAY_DIRECT_URL` to your upload endpoint when using direct upload.
`deploy/vps-direct-upload.sh` configures the endpoint and keeps a backup for rollback.
No cookie crosses origins: the session uses its own random key.
