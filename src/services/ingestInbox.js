import { api } from "./api";
import * as drive from "./drive";
import { getIngestKeyState, getIngestPrivateKey } from "./ingestKey";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const chunk = 524288;
const folderName = "Từ gateway";

function decode(value) {
    if (
        typeof value !== "string" ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
            value,
        )
    )
        throw new Error("Invalid base64");
    const binary = atob(value);
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function unseal(item, privateKey) {
    const plaintext = await crypto.subtle.decrypt(
        { name: "RSA-OAEP" },
        privateKey,
        decode(item.sealedKey),
    );
    const data = JSON.parse(decoder.decode(plaintext));
    const keyBytes = decode(data.key);
    if (
        data.v !== 1 ||
        keyBytes.length !== 32 ||
        decode(data.nonce).length !== 4 ||
        data.chunk !== chunk ||
        !Number.isSafeInteger(data.size) ||
        data.size !== item.size
    )
        throw new Error("Invalid file key");
    const key = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        "AES-GCM",
        false,
        ["decrypt"],
    );
    keyBytes.fill(0);
    const metaBytes = await crypto.subtle.decrypt(
        {
            name: "AES-GCM",
            iv: decode(item.meta.iv),
            additionalData: encoder.encode("cg-ingest-meta-v1"),
        },
        key,
        decode(item.meta.ct),
    );
    const meta = JSON.parse(decoder.decode(metaBytes));
    if (typeof meta.name !== "string" || typeof meta.mime !== "string")
        throw new Error("Invalid metadata");
    const clean = meta.name
        .replace(/\p{Cc}/gu, "")
        .replace(/[\\/]/g, "_")
        .trim();
    const shareSecret =
        typeof meta.shareSecret === "string" &&
        /^[A-Za-z0-9_-]{32,64}$/.test(meta.shareSecret)
            ? meta.shareSecret
            : null;
    return {
        name: clean.length && clean.length <= 255 ? clean : "video",
        mime:
            meta.mime.length && meta.mime.length <= 100
                ? meta.mime
                : "application/octet-stream",
        enc: { v: 1, key: data.key, nonce: data.nonce, chunk, size: item.size },
        shareSecret,
    };
}

async function runImport(
    {
        client = api,
        tree = drive,
        privateKey = getIngestPrivateKey(),
        now = Date.now,
    } = {},
    names = [],
) {
    const result = { imported: 0, acked: 0, failed: 0, skipped: 0 };
    const pending = await client.ingestListPending();
    if (!privateKey) {
        result.skipped = pending.length;
        return result;
    }
    let folder;
    for (const item of [...pending].sort((a, b) => a.createdAt - b.createdAt)) {
        try {
            const existing = tree
                .getSnapshot()
                .records.find(
                    (record) =>
                        record.type === "file" &&
                        record.file_id != null &&
                        String(record.file_id) === String(item.messageId),
                );
            if (existing) {
                // The matching record may still be dirty after a failed flush.
                await tree.flush();
                await client.ingestAck(item.id);
                result.acked++;
                continue;
            }
            const { name, mime, enc, shareSecret } = await unseal(
                item,
                privateKey,
            );
            folder ??=
                tree
                    .getSnapshot()
                    .records.find(
                        (record) =>
                            record.type === "folder" &&
                            record.name === folderName &&
                            record.parent == null &&
                            !record.deleted &&
                            !record.trashedAt,
                    ) ?? tree.createFolder(folderName, null);
            const file = tree.createFile({
                name,
                parent: folder.id,
                size: item.size,
                mime,
                createdAt: item.createdAt ?? now(),
            });
            const share =
                typeof item.shareId === "string" && item.shareId && shareSecret
                    ? {
                          id: item.shareId,
                          secret: shareSecret,
                          mode: "ingest",
                          createdAt: item.createdAt ?? now(),
                          expiresAt: null,
                      }
                    : undefined;
            tree.update(file.id, {
                file_id: item.messageId,
                sentAs: "file",
                enc,
                ...(share ? { share } : {}),
            });
            await tree.flush();
            result.imported++;
            names.push(name);
            try {
                await client.ingestAck(item.id);
                result.acked++;
            } catch {
                // The saved record will be acknowledged on a later run.
            }
        } catch {
            result.failed++;
        }
    }
    return result;
}

export function importPending(options) {
    return runImport(options);
}

export function startIngestWatcher({
    intervalMs = 120000,
    onImported,
    client,
    tree,
} = {}) {
    let inFlight = false;
    const tick = async () => {
        if (inFlight || getIngestKeyState() !== "ready") return;
        inFlight = true;
        try {
            const names = [];
            const result = await runImport({ client, tree }, names);
            if (result.imported > 0) onImported?.(result.imported, names);
        } catch {
            // A later tick can retry.
        } finally {
            inFlight = false;
        }
    };
    void tick();
    const timer = setInterval(tick, intervalMs);
    return () => clearInterval(timer);
}
