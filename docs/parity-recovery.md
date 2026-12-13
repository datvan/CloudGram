# Parity recovery

Parity protects split files with at least two data slices against missing or
damaged slices. It stores recovery documents in the same Telegram account as
the data. Losing that account loses both; parity is not a backup. Keep a
separate backup of the original file and the vault key.

## Shards and format

Each data shard is a slice's stored bytes, including ciphertext for encrypted
files. For K data shards, the system creates M parity shards, where M is 1 or
2 and K + M is at most 255. Short shards are zero-padded for calculation up to
the largest stored slice size; padding is not stored in data slices. Processing
uses aligned 512 KiB parts. With trusted per-part hashes, recovery tolerates M
lost slices or scattered damage provided each 512 KiB column has at most M bad
shards. More than M bad shards in a column prevents recovery. If the index is
unavailable or a shard's hash table cannot be trusted, scanning falls back to
whole-shard checks, so scattered damage may no longer be recoverable.

The systematic Reed–Solomon code uses GF(256), reducing polynomial `0x11d`,
and a Cauchy-derived matrix. For parity row `i` and data column `j`, let
`x_i = i` and `y_j = M + j`; the coefficient is
`(x_0 XOR y_j) * inverse(x_i XOR y_j)`. Row 0 is XOR. For each byte,
parity is the XOR of the field products of each data byte and its coefficient.
For M=2 and K=3, the second row is `[245, 143, 166]`.

Protection adds M documents named
`cloudgram-parity-v1-<uuid>-<ordinal>.bin`, with caption `cgparity1 <uuid>`.
Ordinals are one-based and zero-padded to three digits. The encrypted index is
`cloudgram-recovery-index-v1-<uuid>.bin`, caption `cgrindex1 <uuid>`.
Recognition requires both the exact name and matching caption; the marker is a
classification hint, not proof of ownership.

The index holds shard IDs, sizes, hashes and per-part SHA-256 hashes, without
file names or encryption keys. Its bytes are `CGR1`, version byte `1`, a
12-byte IV, then vault-key-encrypted ciphertext with authentication tag. The
decrypted payload starts with a four-byte big-endian JSON header length, the
UTF-8 JSON header, then 32-byte hashes in shard and part order. Empty shards
have one hash. `indexHash` is SHA-256 of the complete encrypted index document.

## Record metadata

| `record.parity` field   | Meaning                                                                 |
| ----------------------- | ----------------------------------------------------------------------- |
| `v`, `alg`              | Version `1` and algorithm `rs256-cauchy`.                               |
| `k`, `m`                | Data and parity shard counts.                                           |
| `partSize`, `shardSize` | Part size `524288` bytes and largest stored slice size.                 |
| `uuid`, `createdAt`     | Protection UUID and creation time in milliseconds.                      |
| `parts`                 | Parity entries: message `id`, `size`, `partsHash`, `alg`, `hashSource`. |
| `indexId`, `indexHash`  | Index message ID and hash of its encrypted bytes.                       |
| `retired`               | Optional IDs replaced by recovery, retained as record-owned messages.   |

`partsHash` is SHA-256 over concatenated SHA-256 part hashes, not a normal
whole-file SHA-256. Existing records without parity retain their prior behavior.
Downloads, streaming and ordinary slice verification use data slices, not
parity documents.

## Safety and lifecycle

Protect and recover never delete Telegram messages. Replaced IDs enter
`parity.retired`; old messages remain in Telegram and associated with the
record. Normal permanent deletion and replacement still follow their existing
ownership and linked-record rules. An interrupted operation can leave
unreferenced documents; recognition alone never authorizes their deletion.

Protection builds parity from hash-verified data. For older slices without a
recorded hash, the first read establishes a `readback` hash; it cannot prove
the earlier bytes were intact. A hash mismatch aborts before parity upload.
Recovery uploads a rebuilt shard only after its `partsHash` matches the
expected hash. New documents are checked for existence and size before record
updates, which require the original slice IDs and sizes to remain unchanged.
Linked live records sharing those slices are updated together where applicable.

An encrypted local journal records jobs and sent IDs. Reconciliation after a
crash or later tree load can confirm or reapply a committed update when the
record still matches, or report a conflict. A crash between sending a message
and journaling its ID can leave an untracked document. No automatic deletion
is part of protect or recover.

If the index is missing or invalid, scan uses whole-shard hashes. An index is
rebuilt during a successful shard recovery when needed. If all shards are
healthy and only the index is missing, recovery reports `INDEX_ONLY`; it does
not rebuild the index by itself.

## Limits and costs

- Recovered slices are uploaded as plain documents and lose original Telegram
  media attributes, even when stored file bytes remain encrypted.
- Restoring an old tree backup can lose `record.parity`; run protection again.
- Protection and recovery need browser OPFS temporary space. Telegram flood
  limits and network interruptions can delay or prevent operations.
- With M=1, parity requires about 33% extra shard storage for three equally
  sized slices, or 50% for two; unequal slices and the index change the actual
  overhead. Protection also downloads the data and uploads parity.
- Linked copies that share slices are an edge area. After a crashed recovery, a
  stale device can still restore the old id on one linked copy before the next
  reconcile, so that copy points at the damaged slice again until protection or
  recovery is run on it. If a linked copy is deleted or trashed between upload
  and commit, the job is closed and its new ids stay referenced by the main
  record; `listOrphans({ snapshot })` hides ids that any record still uses.
- Reading through the shared-Telegram proxy was measured at about 2 MB/s on the
  first real test, so scanning or recovering a 2 GB file takes tens of minutes.

## Module map

| Module                                                             | Role                                                              |
| ------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `src/utils/recoveryIds.js`                                         | Recovery names, recognition, metadata validation and message IDs. |
| `src/utils/rsCode.js`, `src/services/parityWorker.js`              | Reed–Solomon coding and worker interface.                         |
| `src/services/protectFile.js`, `protectPass.js`                    | Verify data, build parity and commit protection.                  |
| `src/services/recoveryIndex.js`                                    | Encode, encrypt, validate and read the index.                     |
| `src/services/scanShards.js`, `rebuildShards.js`, `recoverFile.js` | Scan, rebuild and upload replacements.                            |
| `src/services/parityCommit.js`, `protectJournal.js`                | Linked-record updates, journal and reconciliation support.        |
| `src/services/documentStore.js`, `opfsSink.js`                     | Document access and temporary storage.                            |

## Manual test with real Telegram

Use a disposable test file and retain its original SHA-256. These steps delete
messages from Saved Messages; select only the intended test messages.

1. Upload about 2.5 GB so the file has K=2 slices. Enable protection with M=1
   and wait for it to finish. Note the data, parity and index message IDs.
2. Delete one data slice message in Saved Messages. Scan, recover, download
   the file and compare its SHA-256 with the original.
3. On a fresh protected test file, delete a parity slice. Scan and recover;
   download and compare SHA-256 again.
4. On another protected file, delete only the index. Scan and check that
   recovery reports `INDEX_ONLY`. Separately delete a data slice too, then
   verify recovery rebuilds the shard and index and compare the download hash.
5. Skip byte-flipped slice testing: Telegram does not offer a manual way to
   modify bytes within an existing message.
6. Interrupt the browser during protection and reload. Inspect reconciliation
   and any unreferenced messages; do not assume every interruption completed.
7. Protect a linked copy and check both linked records and recovery behavior.

These are manual test instructions, not evidence that real Telegram testing
has passed.

## Review notes (2026-12-13, after real test)

- Recovery documents are recognised by name (separators `-` or `_`) AND an exact caption. A user file with a matching name and a hand-made caption `cgparity1 <uuid>` would be hidden from import; not reachable by accident.
- If a rebuilt slice is uploaded but the app dies before the record is written, the slice is an orphan (never auto-deleted; listed as an orphan unless referenced).
- Observed on live Telegram: the proxy path rewrote hyphens in the index document name to underscores, so name matching tolerates both.

# Index only lost

If the recovery index is missing or invalid but all shards are intact, scan reports the missing index. Recovery verifies the shards and uploads a replacement index without deleting existing data.

## Rebuilt slice 0 and the grid preview

For an unencrypted split file the first slice is sent with a small preview image (`thumb`) that the grid can show without downloading the file; later slices and all encrypted slices carry none. A rebuilt slice 0 is uploaded as a plain document without that image, so the Telegram-side preview of the first slice is lost (the bytes of the file are unchanged and still verify by hash). Split slices never carry video attributes (half of an mp4 is not playable on its own), so nothing playable is lost. Not tested live; derived from `src/utils/uploadFile.js` (cut files are sent with `forceDocument` and `thumb` only on slice 0).
