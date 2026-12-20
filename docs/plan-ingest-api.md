# Ingest API (design and slice plan)

Status: design approved 2026-12-20, slice 1 in progress on branch
`feat/ingest-api`. Nothing here is deployed.

## Why

A local program (first user: the Codex Telegram gateway on the owner's PC)
produces finished videos bigger than 49 MB. A Telegram bot cannot upload more
than that, so the gateway cuts them into many parts. The owner wants the
**whole** video in CloudGram instead, but only for videos that would
otherwise be cut. Smaller videos keep going through the bot.

CloudGram encrypts every file in the browser with a key that never leaves the
browser, and today only a signed-in browser can add a file. So a program
cannot "just upload". The ingest API lets a program upload an already
encrypted file and hand the file key to the owner's browser sealed with a
public key, so the server never sees a plaintext file or key.

## Decisions (settled)

1. **Sealed box, not a shared secret.** Each account has one RSA-OAEP keypair
   (3072 bit, SHA-256). The public key (SPKI DER, base64) is stored on the
   server. The private key (PKCS8 DER) is encrypted with the account DEK
   (AES-GCM) and stored on the server as an opaque blob, so only an unlocked
   browser can use it.
2. **Per-file format is unchanged.** The ingesting program uses the existing
   format of `src/services/fileCrypto.js`: random 32 byte key, 4 byte nonce,
   512 KiB chunks, IV = nonce + 8 byte big-endian chunk index, AAD
   `cg-file-v1:<index>:<isLast 0|1>`. The browser then treats the result as a
   normal single-message encrypted file (`sentAs: "file"`, `enc`).
3. **One Telegram message per ingested file.** Encrypted size must be at most
   2,097,152,000 bytes, or 4,194,304,000 bytes when the shared Telegram
   account has Premium. Bigger files are
   rejected with `file_too_large` and the caller falls back to its old path.
   Multi-message split records use a separate key per slice and are out of
   scope.
4. **Token auth, scope = ingest only.** A token is
   `cgi_<id>_<secret>`: `id` 12 hex characters, `secret` 43 base64url
   characters (32 random bytes). The server stores only `sha256(secret)`.
   A token can read the public key, start/send/finish uploads and nothing
   else. At most 5 tokens per account, revocable, shown once.
5. **Inbox, not tree.** An ingest upload never writes the file tree (no
   compare-and-swap, no browser lease needed). It creates a **pending item**
   on the account. The unlocked browser later unwraps the sealed key,
   writes the normal tree record into a folder, and acknowledges the item.
6. **Server calls the Telegram proxy internals directly**
   (`TelegramProxy.startUpload`, `putPart`, `finishUpload`, `cancelUpload`
   with the account id). This bypasses the cookie and lease checks of the
   HTTP handlers, so the ingest module must do its own token check, size
   check, quota check and concurrency check.
7. **Quotas.** At most 10 GiB of pending (not yet acknowledged) ingest bytes
   per account, at most 2 concurrent ingest uploads per token, upload start
   at most once per second per token. Pending items older than 14 days are
   removed by the owner or reported, never silently deleted from Telegram.
8. **No real hosts in the repo.** Docs use `cloudgram.example.com`.

## Contract (used by every slice)

```
publicKey      base64 of SPKI DER, RSA 3072, e = 65537
keyId          first 16 hex chars of sha256(SPKI DER)
privateBlob    {v:1, iv:<b64 12 bytes>, ct:<b64>}  AES-256-GCM under the DEK,
               AAD "cg-ingest-key-v1", plaintext = PKCS8 DER
fileKeyJson    {"v":1,"key":<b64 32>,"nonce":<b64 4>,"chunk":524288,"size":<plain bytes>}
meta           {iv:<b64 12 bytes>, ct:<b64 17..2048 bytes>}  AES-256-GCM under the
               FILE key (the one in fileKeyJson), AAD "cg-ingest-meta-v1",
               plaintext = UTF-8 JSON {"name":<string>,"mime":<string>}.
               The server never sees the file name or mime type.
sealedKey      base64 of RSA-OAEP(SHA-256, no label) over UTF-8 fileKeyJson
token          cgi_<12 hex>_<43 base64url>
```

Pending item (server record, per account):

```
{id, meta, size, encryptedSize, messageId, sealedKey, keyId,
 createdAt, tokenId, uploadId}
```

## API

Browser routes use the session cookie and the same origin and content-type
checks as the other account routes. Ingest routes use
`Authorization: Bearer <token>`. Errors keep the shape `{error, ...extra}`.

| Route                                 | Auth    | Slice | Purpose                                                                                                                     |
| ------------------------------------- | ------- | ----- | --------------------------------------------------------------------------------------------------------------------------- |
| `PUT /api/ingest/key`                 | session | 1     | register publicKey + privateBlob once; same key again is 200; a different key is 409 `ingest_key_exists`                    |
| `GET /api/ingest/key`                 | session | 1     | `{publicKey, privateBlob}` or 404 `ingest_key_missing`                                                                      |
| `POST /api/ingest/tokens`             | session | 1     | `{label}` returns `{id, token, label, createdAt}` once; 409 `ingest_key_missing` before a key exists; 409 `too_many_tokens` |
| `GET /api/ingest/tokens`              | session | 1     | `[{id, label, createdAt, lastUsedAt}]`                                                                                      |
| `DELETE /api/ingest/tokens/:id`       | session | 1     | revoke, 204 or 404                                                                                                          |
| `GET /api/ingest/pubkey`              | token   | 1     | `{publicKey, keyId, maxEncryptedBytes}`                                                                                     |
| `POST /api/ingest/uploads`            | token   | 2     | `{meta, size, encryptedSize, sealedKey, keyId}` returns `{uploadId, partSize, maxBatch}`                                    |
| `PUT /api/ingest/uploads/:id/:index`  | token   | 2     | binary parts, idempotent per index                                                                                          |
| `POST /api/ingest/uploads/:id/finish` | token   | 2     | creates the pending item                                                                                                    |
| `GET /api/ingest/pending`             | session | 2     | list pending items                                                                                                          |
| `POST /api/ingest/pending/:id/ack`    | session | 2     | browser committed the tree record                                                                                           |
| `DELETE /api/ingest/pending/:id`      | session | 2     | owner discards the item                                                                                                     |

Storage on the user record in `db.json`:
`user.ingest = {publicKey, keyId, privateBlob, createdAt, tokens:[{id, hash, label, createdAt, lastUsedAt}], pending:[...]}`.
`lastUsedAt` is updated at most once per minute per token.

## Slices

| #   | Module                                                                                                                 | Files (new in bold)                                                                      | Depends on |
| --- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------- |
| 1   | key registry and tokens                                                                                                | **server/ingest.js**, server/http.js, server/app.js, **server/test/ingest-keys.test.js** | none       |
| 2   | upload through the Telegram proxy and pending list                                                                     | server/ingest.js, server/test/ingest-upload.test.js                                      | 1          |
| 3a  | browser: create keypair when the vault opens, register it                                                              | src/services/ingestKey.js, call site in src/services/account.js, test                    | 1          |
| 3b  | browser: list pending items, unwrap, write the tree record, ack                                                        | src/services/ingestInbox.js, test                                                        | 2, 3a      |
| 3c  | browser: token screen (create, copy once, revoke)                                                                      | src UI file, test                                                                        | 1          |
| 4   | gateway client (separate repo): encrypt stream, upload, retry, wire into the split decision with fallback to bot parts | gateway repo                                                                             | 2          |
| 5   | deploy and live test (owner's go-ahead only)                                                                           | none                                                                                     | all        |

Slice 5 needs the Cloudflare rate-limit rule to exclude `/api/ingest`
(the rule lives in the dashboard, not in the repo) and a real 800 MB to 2 GB
transfer through the proxied site.

## Risks and open questions

-   **R1 reader of the message.** Non-admin accounts upload and read through
    the shared root Telegram session. Admin accounts upload with their own
    GramJS session in the browser. An ingested message is sent by the root
    session, so an admin browser may not be able to read it. Slice 2 starts by
    checking which role the owner's account has and which session reads it
    (see `src/services/account.js` around the upload and read client choice).
    If it does not work for admin accounts, slice 3b gets a fallback that reads
    through the proxy.
-   **R2 real Telegram never exercised.** The repo notes say runtime with a
    real Telegram account has not been tested. Slice 5 may expose existing
    faults, not only new ones.
-   **R3 baseline tests.** On `origin/main` 9e61399 the server suite already
    has failures in this Windows environment (88 of 774 with
    `npm --prefix server test`). Judge each slice only by its own tests and
    by "no new failures".
-   **R4 public fork.** Tokens and the key routes are security sensitive.
    Constant-time comparison, no token in logs, no secrets in error bodies.
-   **R5 request size.** nginx allows 70 MB per ordinary request; ingest
    batches stay at most 4 MiB, like the proxy.
