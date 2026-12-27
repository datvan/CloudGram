import {
    createHash,
    createPublicKey,
    randomBytes,
    timingSafeEqual,
} from "node:crypto";
import { HttpError } from "./app.js";

const hash = (value) => createHash("sha256").update(value).digest("hex");

function decodeBase64(value, max) {
    if (
        typeof value !== "string" ||
        value.length > Math.ceil(max / 3) * 4 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
            value,
        )
    )
        return null;
    const bytes = Buffer.from(value, "base64");
    return bytes.length &&
        bytes.length <= max &&
        bytes.toString("base64") === value
        ? bytes
        : null;
}

function validateKey(body) {
    if (
        Object.keys(body).some(
            (key) => key !== "publicKey" && key !== "privateBlob",
        )
    )
        throw new HttpError(400, "ingest_bad_key");
    const der = decodeBase64(body.publicKey, 1024);
    const blob = body.privateBlob;
    const iv = decodeBase64(blob?.iv, 12);
    const ct = decodeBase64(blob?.ct, 4096);
    if (
        !der ||
        !blob ||
        typeof blob !== "object" ||
        Array.isArray(blob) ||
        Object.keys(blob).some((key) => !["v", "iv", "ct"].includes(key)) ||
        blob.v !== 1 ||
        iv?.length !== 12 ||
        !ct
    )
        throw new HttpError(400, "ingest_bad_key");
    try {
        const key = createPublicKey({ key: der, format: "der", type: "spki" });
        if (
            key.asymmetricKeyType !== "rsa" ||
            key.asymmetricKeyDetails?.modulusLength !== 3072 ||
            key.asymmetricKeyDetails?.publicExponent !== 65537n ||
            !key.export({ format: "der", type: "spki" }).equals(der)
        )
            throw new Error();
    } catch {
        throw new HttpError(400, "ingest_bad_key");
    }
    return hash(der).slice(0, 16);
}

export async function authenticateIngestToken(db, request, now = Date.now) {
    const authorization = request.headers.authorization;
    const match =
        typeof authorization === "string" &&
        /^Bearer cgi_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/i.exec(authorization);
    if (!match || !/^[0-9a-f]{12}$/.test(match[1])) return null;
    const candidate = Buffer.from(hash(match[2]), "hex");
    for (const user of Object.values(db.data.users)) {
        const token = user.ingest?.tokens.find((item) => item.id === match[1]);
        if (!token) continue;
        const stored = Buffer.from(token.hash, "hex");
        if (
            stored.length !== candidate.length ||
            !timingSafeEqual(stored, candidate)
        )
            continue;
        const time = now();
        if (token.lastUsedAt === null || time - token.lastUsedAt >= 60_000) {
            token.lastUsedAt = time;
            await db.save();
        }
        return { userId: user.id, tokenId: token.id };
    }
    return null;
}

export class Ingest {
    constructor({
        db,
        authenticate,
        now,
        tgx,
        shares = null,
        siteOrigin = null,
    }) {
        this.db = db;
        this.authenticate = authenticate;
        this.now = now;
        this.tgx = tgx;
        this.shares = shares;
        this.siteOrigin = siteOrigin;
        this.uploads = new Map();
        this.starts = new Map();
    }

    async token(req) {
        const auth = await authenticateIngestToken(this.db, req, this.now);
        if (!auth) throw new HttpError(401, "invalid_ingest_token");
        const user = Object.values(this.db.data.users).find(
            (item) => item.id === auth.userId,
        );
        return { ...auth, user };
    }

    async maxEncryptedBytes() {
        return (await this.tgx?.isPremium?.()) ? 4194304000 : 2097152000;
    }

    cleanUploads() {
        const cutoff = this.now() - 6 * 60 * 60 * 1000;
        for (const [id, upload] of this.uploads)
            if (upload.createdAt <= cutoff && !upload.finishing)
                this.uploads.delete(id);
        for (const [id, time] of this.starts)
            if (time <= cutoff) this.starts.delete(id);
    }

    async startUpload(req) {
        const { user, userId, tokenId } = await this.token(req);
        const { meta, size, encryptedSize, sealedKey, keyId } = req.body;
        if (
            Object.keys(req.body).length !== 5 ||
            Object.keys(req.body).some(
                (key) =>
                    ![
                        "meta",
                        "size",
                        "encryptedSize",
                        "sealedKey",
                        "keyId",
                    ].includes(key),
            ) ||
            !meta ||
            typeof meta !== "object" ||
            Array.isArray(meta) ||
            Object.keys(meta).length !== 2 ||
            Object.keys(meta).some((key) => !["iv", "ct"].includes(key)) ||
            decodeBase64(meta.iv, 12)?.length !== 12 ||
            !(decodeBase64(meta.ct, 2048)?.length >= 17)
        )
            throw new HttpError(400, "ingest_bad_meta");
        if (
            !Number.isSafeInteger(size) ||
            size < 1 ||
            !Number.isSafeInteger(encryptedSize) ||
            encryptedSize !== size + Math.max(1, Math.ceil(size / 524288)) * 16
        )
            throw new HttpError(400, "ingest_bad_size");
        if (encryptedSize > (await this.maxEncryptedBytes()))
            throw new HttpError(413, "file_too_large");
        if (keyId !== user.ingest.keyId)
            throw new HttpError(409, "ingest_key_mismatch");
        if (decodeBase64(sealedKey, 384)?.length !== 384)
            throw new HttpError(400, "ingest_bad_sealed_key");
        this.cleanUploads();
        const active = [...this.uploads.values()].filter(
            (item) => item.userId === userId,
        );
        const pending = user.ingest.pending;
        if (
            pending.length >= 200 ||
            pending.reduce((sum, item) => sum + item.encryptedSize, 0) +
                active.reduce((sum, item) => sum + item.encryptedSize, 0) +
                encryptedSize >
                10 * 1024 ** 3
        )
            throw new HttpError(409, "ingest_quota");
        const time = this.now();
        if (
            active.filter((item) => item.tokenId === tokenId).length >= 2 ||
            (this.starts.has(tokenId) && time - this.starts.get(tokenId) < 1000)
        )
            throw new HttpError(429, "busy");
        const upload = {
            userId,
            tokenId,
            meta,
            size,
            encryptedSize,
            sealedKey,
            keyId,
            createdAt: time,
        };
        const reservation = Symbol();
        this.uploads.set(reservation, upload);
        this.starts.set(tokenId, time);
        try {
            const { uploadId } = await this.tgx.startUpload(userId, {
                size: encryptedSize,
                parts: Math.ceil(encryptedSize / 524288),
            });
            this.uploads.delete(reservation);
            this.uploads.set(uploadId, upload);
            return { uploadId, partSize: 524288, maxBatch: 8 };
        } catch (error) {
            this.uploads.delete(reservation);
            throw error;
        }
    }

    ownedUpload(userId, id) {
        this.cleanUploads();
        const upload = this.uploads.get(id);
        if (!upload || upload.userId !== userId)
            throw new HttpError(404, "not_found");
        return upload;
    }

    async putPart(req) {
        const { userId } = await this.token(req);
        this.ownedUpload(userId, req.params.id);
        const index = Number(req.params.index);
        if (!/^\d+$/.test(req.params.index) || !Number.isSafeInteger(index))
            throw new HttpError(400, "bad_chunk");
        if (Number(req.headers["content-length"]) > 8 * 524288)
            throw new HttpError(413, "too_large");
        return this.tgx.putPart(userId, req.params.id, index, req.readBody);
    }

    async finishUpload(req) {
        const { user, userId } = await this.token(req);
        const existing = user.ingest.pending.find(
            (item) => item.uploadId === req.params.id,
        );
        if (existing)
            return { pendingId: existing.id, messageId: existing.messageId };
        const upload = this.ownedUpload(userId, req.params.id);
        if (!upload.finishing) {
            upload.finishing = (async () => {
                const { message } = await this.tgx.finishUpload(
                    userId,
                    req.params.id,
                    {
                        name: `cg-${randomBytes(8).toString("hex")}.bin`,
                        mime: "application/octet-stream",
                        forceDocument: true,
                    },
                );
                const item = {
                    id: randomBytes(8).toString("hex"),
                    uploadId: req.params.id,
                    meta: upload.meta,
                    size: upload.size,
                    encryptedSize: upload.encryptedSize,
                    messageId: message.id,
                    sealedKey: upload.sealedKey,
                    keyId: upload.keyId,
                    createdAt: upload.createdAt,
                    tokenId: upload.tokenId,
                };
                user.ingest.pending.push(item);
                try {
                    await this.db.save();
                } catch (error) {
                    user.ingest.pending.splice(
                        user.ingest.pending.indexOf(item),
                        1,
                    );
                    throw error;
                }
                this.uploads.delete(req.params.id);
                return { pendingId: item.id, messageId: item.messageId };
            })();
        }
        try {
            return await upload.finishing;
        } catch (error) {
            upload.finishing = null;
            throw error;
        }
    }

    async createShare(req) {
        const { user } = await this.token(req);
        if (!this.shares) throw new HttpError(400, "proxy_unavailable");
        const { pendingId, messageId, bytes, encryptedSize, meta } = req.body;
        const days = req.body.days === undefined ? null : req.body.days;
        const size = Number(bytes);
        const encSize = Number(encryptedSize);
        const msgId = Number(messageId);
        if (
            !Number.isSafeInteger(size) ||
            size < 1 ||
            !Number.isSafeInteger(encSize) ||
            encSize !== size + Math.max(1, Math.ceil(size / 524288)) * 16
        ) {
            throw new HttpError(400, "ingest_bad_size");
        }
        if (encSize > (await this.maxEncryptedBytes()))
            throw new HttpError(413, "file_too_large");

        const created = await this.shares.createForIngest({
            user,
            messageId: msgId,
            bytes: size,
            encryptedSize: encSize,
            days,
            meta,
        });
        if (typeof pendingId === "string" && pendingId) {
            const pending = user.ingest?.pending?.find(
                (item) => item.id === pendingId && item.messageId === msgId,
            );
            if (pending) {
                pending.shareId = created.id;
                await this.db.save();
            }
        }
        return {
            id: created.id,
            origin: this.siteOrigin,
            createdAt: created.createdAt,
            expiresAt: created.expiresAt,
        };
    }

    async cancelUpload(req, res) {
        const { userId } = await this.token(req);
        this.ownedUpload(userId, req.params.id);
        await this.tgx.cancelUpload(userId, req.params.id);
        this.uploads.delete(req.params.id);
        res.noContent();
    }

    async listPending(req, res) {
        const { user } = await this.authenticate(req, res);
        return (user.ingest?.pending ?? []).map(
            ({ tokenId, uploadId, ...item }) => item,
        );
    }

    async removePending(req, res) {
        const { user } = await this.authenticate(req, res);
        const pending = user.ingest?.pending;
        const index =
            pending?.findIndex((item) => item.id === req.params.id) ?? -1;
        if (index < 0) throw new HttpError(404, "ingest_pending_missing");
        pending.splice(index, 1);
        await this.db.save();
        res.noContent();
    }

    async putKey(req, res) {
        const { user } = await this.authenticate(req, res);
        const keyId = validateKey(req.body);
        if (user.ingest) {
            if (user.ingest.publicKey !== req.body.publicKey)
                throw new HttpError(409, "ingest_key_exists");
            return { ok: true };
        }
        user.ingest = {
            publicKey: req.body.publicKey,
            keyId,
            privateBlob: req.body.privateBlob,
            createdAt: this.now(),
            tokens: [],
            pending: [],
        };
        await this.db.save();
        return { ok: true };
    }

    async getKey(req, res) {
        const { user } = await this.authenticate(req, res);
        if (!user.ingest) throw new HttpError(404, "ingest_key_missing");
        return {
            publicKey: user.ingest.publicKey,
            privateBlob: user.ingest.privateBlob,
        };
    }

    async createToken(req, res) {
        const { user } = await this.authenticate(req, res);
        if (!user.ingest) throw new HttpError(409, "ingest_key_missing");
        const label =
            typeof req.body.label === "string" ? req.body.label.trim() : "";
        if (
            Object.keys(req.body).some((key) => key !== "label") ||
            !label ||
            label.length > 60
        )
            throw new HttpError(400, "ingest_bad_label");
        if (user.ingest.tokens.length >= 5)
            throw new HttpError(409, "too_many_tokens");
        let id;
        do {
            id = randomBytes(6).toString("hex");
        } while (user.ingest.tokens.some((item) => item.id === id));
        const secret = randomBytes(32).toString("base64url");
        const createdAt = this.now();
        user.ingest.tokens.push({
            id,
            hash: hash(secret),
            label,
            createdAt,
            lastUsedAt: null,
        });
        await this.db.save();
        return { id, token: `cgi_${id}_${secret}`, label, createdAt };
    }

    async listTokens(req, res) {
        const { user } = await this.authenticate(req, res);
        return (user.ingest?.tokens ?? []).map(
            ({ id, label, createdAt, lastUsedAt }) => ({
                id,
                label,
                createdAt,
                lastUsedAt,
            }),
        );
    }

    async revokeToken(req, res) {
        const { user } = await this.authenticate(req, res);
        const tokens = user.ingest?.tokens;
        const index =
            tokens?.findIndex((item) => item.id === req.params.id) ?? -1;
        if (index < 0) throw new HttpError(404, "ingest_token_missing");
        tokens.splice(index, 1);
        await this.db.save();
        res.noContent();
    }

    async pubkey(req) {
        const { user } = await this.token(req);
        return {
            publicKey: user.ingest.publicKey,
            keyId: user.ingest.keyId,
            maxEncryptedBytes: await this.maxEncryptedBytes(),
        };
    }
}
