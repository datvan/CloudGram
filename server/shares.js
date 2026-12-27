/**
 * Public share links.
 *
 * The bytes of a file live in its owner's Telegram account, which nobody else
 * can reach and this server cannot log in to. So sharing a file puts a second,
 * encrypted copy here: the browser picks a random key, encrypts the file in
 * chunks and uploads them, and the key travels only in the link's #fragment,
 * which browsers never send to a server. What is stored here is ciphertext
 * plus an encrypted name; without the link it is noise.
 *
 * A link either lives until its owner removes it, or expires after a number of
 * days, after which the sweep deletes the copy for good.
 *
 *     db.json  shares[id]          owner, sizes, expiry, encrypted meta
 *     shares/<id>/<n>.bin          one encrypted chunk each
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { statfs } from "node:fs/promises";

import { HttpError } from "./app.js";

const DAY = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;
// Older shares on disk used 8 MiB chunks; new copy shares use 2 MiB so direct
// uploads stay small and browser streaming starts/seeks quickly.
export const LEGACY_SHARE_CHUNK = 8 * MB;
// plaintext chunk size; each stored chunk is 16 bytes longer (the GCM tag)
export const SHARE_CHUNK = 2 * MB;
export const SHARE_LIMITS = {
    chunkBytes: LEGACY_SHARE_CHUNK + 16,
    fileBytes: 2 * 1024 * MB,
    sharesPerUser: 500,
    maxDays: 3650,
    // an upload abandoned halfway is swept after this long
    incompleteTtl: DAY,
    // keep this much disk free for the rest of the VPS
    diskReserve: 1024 * MB,
    maxSources: 64,
    maxSourceBytes: 4000 * 524288,
    proxyReadMax: MB,
};

const idRe = /^[A-Za-z0-9_-]{22}$/;
const b64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_ACCESS_ENTRIES = 50;
const chunkSizeOf = (share) => share.chunkSize ?? LEGACY_SHARE_CHUNK;
const isSliceMode = (mode) =>
    mode === "forward" || mode === "ingest" || mode === "proxy";

/** What a GET handler returns to stream a file instead of JSON. */
export class FileReply {
    constructor(path, size) {
        this.path = path;
        this.size = size;
    }
}

/** Fixed-window counter per key, like the login limiter. */
export class Window {
    constructor(limit, windowMs) {
        this.limit = limit;
        this.windowMs = windowMs;
        this.hits = new Map();
    }

    take(key, now) {
        const entry = this.hits.get(key);
        if (!entry || entry.reset <= now) {
            this.hits.set(key, { count: 1, reset: now + this.windowMs });
            return;
        }
        entry.count += 1;
        if (entry.count > this.limit) {
            throw new HttpError(429, "rate_limited", {
                retryAfter: Math.ceil((entry.reset - now) / 1000),
            });
        }
    }

    sweep(now) {
        for (const [key, entry] of this.hits) {
            if (entry.reset <= now) this.hits.delete(key);
        }
    }
}

export class Shares {
    constructor({
        db,
        authenticate,
        now,
        quota,
        quotaGuard = true,
        tgx = null,
        owners = tgx?.owners ?? null,
    }) {
        this.db = db;
        this.authenticate = authenticate;
        this.now = now;
        this.quota = quota;
        this.quotaGuard = quotaGuard;
        this.tgx = tgx;
        this.owners = owners;
        this.uploadKeys = new Map();
        this.forwardTokens = new Map();
        this.metaByIp = new Window(300, 15 * 60 * 1000);
        this.chunkByIp = new Window(6000, 15 * 60 * 1000);
    }

    get #all() {
        return this.db.data.shares;
    }

    #id(value) {
        if (typeof value !== "string" || !idRe.test(value))
            throw new HttpError(404, "share_not_found");
        return value;
    }

    #own(user, id) {
        const share = this.#all[this.#id(id)];
        if (!share || share.owner !== user.username)
            throw new HttpError(404, "share_not_found");
        return share;
    }

    #live(id) {
        const share = this.#all[this.#id(id)];
        if (
            !share ||
            !share.complete ||
            (share.expiresAt && share.expiresAt <= this.now())
        ) {
            throw new HttpError(404, "share_not_found");
        }
        return share;
    }

    #view(id, share) {
        return {
            id,
            mode: share.mode ?? "copy",
            createdAt: share.createdAt,
            expiresAt: share.expiresAt,
            bytes: share.bytes,
            size: share.size ?? share.bytes,
            complete: share.complete,
            views: share.views ?? 0,
            lastViewedAt: share.lastViewedAt ?? null,
            access: Array.isArray(share.access) ? share.access : [],
        };
    }

    /**
     * Create a permanent (or timed) slice-streamed share directly for a file
     * uploaded through the authenticated ingest API. Uses 0 VPS disk bytes and
     * keeps the underlying Drive message intact when the share is revoked.
     */
    async createForIngest({
        user,
        messageId,
        bytes,
        encryptedSize,
        days = null,
        meta,
    }) {
        if (!this.tgx || !this.owners)
            throw new HttpError(400, "proxy_unavailable");
        if (
            days !== null &&
            (!Number.isInteger(days) || days < 1 || days > SHARE_LIMITS.maxDays)
        ) {
            throw new HttpError(400, "bad_expiry");
        }
        if (
            typeof meta?.iv !== "string" ||
            typeof meta?.ct !== "string" ||
            !b64.test(meta.iv) ||
            !b64.test(meta.ct) ||
            meta.ct.length > 32768
        ) {
            throw new HttpError(400, "bad_meta");
        }
        if (!Number.isSafeInteger(messageId) || messageId <= 0)
            throw new HttpError(400, "bad_sources");
        if (!this.owners.owns(user.id, messageId))
            throw new HttpError(404, "not_found");

        const mine = Object.values(this.#all).filter(
            (s) => s.owner === user.username,
        );
        if (mine.length >= SHARE_LIMITS.sharesPerUser)
            throw new HttpError(409, "too_many_shares");

        const id = randomBytes(16).toString("base64url");
        const createdAt = this.now();
        const expiresAt = days === null ? null : createdAt + days * DAY;
        this.#all[id] = {
            owner: user.username,
            ownerId: user.id,
            mode: "ingest",
            createdAt,
            expiresAt,
            bytes: 0,
            size: bytes,
            sources: [{ id: messageId, size: encryptedSize }],
            meta: { iv: meta.iv, ct: meta.ct },
            complete: true,
            views: 0,
            lastViewedAt: null,
            access: [],
        };
        await this.db.save();
        return {
            id,
            mode: "ingest",
            complete: true,
            createdAt,
            expiresAt,
        };
    }

    async #uploader(req, res) {
        const id = this.#id(req.params.id);
        const supplied = req.headers?.["x-share-key"];
        if (supplied !== undefined) {
            const entry = this.uploadKeys.get(id);
            const given = Buffer.from(
                typeof supplied === "string" ? supplied : "",
            );
            const wanted = Buffer.from(entry?.key ?? "");
            const share = this.#all[id];
            if (
                !entry ||
                !share ||
                share.owner !== entry.owner ||
                given.length !== wanted.length ||
                !timingSafeEqual(given, wanted)
            ) {
                throw new HttpError(404, "share_not_found");
            }
            return share;
        }
        const { user } = await this.authenticate(req, res);
        return this.#own(user, id);
    }

    revokeUploadKeys(username) {
        for (const [id, entry] of this.uploadKeys) {
            if (entry.owner === username) this.uploadKeys.delete(id);
        }
        for (const [token, entry] of this.forwardTokens) {
            if (entry.owner === username) this.forwardTokens.delete(token);
        }
    }

    // ----- owner side -------------------------------------------------------

    /**
     * Issue a short-lived one-time token and return the VPS shared Telegram
     * identity so a private-Telegram browser can do an internal server-side
     * copy of an encrypted file without uploading bytes to the VPS.
     */
    async forwardInit(req, res) {
        const { user } = await this.authenticate(req, res);
        if (!this.tgx || !this.owners)
            throw new HttpError(400, "proxy_unavailable");
        let target;
        try {
            target = await this.tgx.getRelayTarget();
        } catch (error) {
            if (error instanceof HttpError && error.status === 503)
                throw new HttpError(400, "proxy_unavailable");
            throw error;
        }
        const token = randomBytes(16).toString("base64url");
        this.forwardTokens.set(token, {
            owner: user.username,
            ownerId: user.id,
            expiresAt: this.now() + 2 * 60 * 1000,
        });
        return { token, target };
    }

    /**
     * Reserve a copy share before its chunks arrive, or claim an internally
     * forwarded encrypted copy on the VPS's shared Telegram account.
     */
    async create(req, res) {
        const { user } = await this.authenticate(req, res);
        const mode = req.body.mode ?? "copy";
        if (mode !== "copy" && mode !== "forward")
            throw new HttpError(400, "bad_mode");
        const bytes = Number(req.body.bytes);
        if (
            !Number.isInteger(bytes) ||
            bytes < 0 ||
            bytes > SHARE_LIMITS.fileBytes
        ) {
            throw new HttpError(400, "bad_size", {
                max: SHARE_LIMITS.fileBytes,
            });
        }
        const days = req.body.days;
        if (
            days !== null &&
            (!Number.isInteger(days) || days < 1 || days > SHARE_LIMITS.maxDays)
        ) {
            throw new HttpError(400, "bad_expiry");
        }
        const meta = req.body.meta;
        if (
            typeof meta?.iv !== "string" ||
            typeof meta?.ct !== "string" ||
            !b64.test(meta.iv) ||
            !b64.test(meta.ct) ||
            meta.ct.length > 32768
        ) {
            throw new HttpError(400, "bad_meta");
        }

        if (mode === "forward") {
            if (!this.tgx || !this.owners)
                throw new HttpError(400, "proxy_unavailable");
            const token = req.body.token;
            const grant =
                typeof token === "string"
                    ? this.forwardTokens.get(token)
                    : null;
            if (
                !grant ||
                grant.owner !== user.username ||
                grant.expiresAt <= this.now()
            ) {
                if (typeof token === "string") this.forwardTokens.delete(token);
                throw new HttpError(400, "bad_token");
            }
            this.forwardTokens.delete(token);

            const rawSizes = req.body.expectedSizes;
            if (
                !Array.isArray(rawSizes) ||
                rawSizes.length < 1 ||
                rawSizes.length > SHARE_LIMITS.maxSources
            ) {
                throw new HttpError(400, "bad_sources");
            }
            const expectedSizes = [];
            let storedBytes = 0;
            for (const item of rawSizes) {
                const size = Number(item);
                if (
                    !Number.isSafeInteger(size) ||
                    size < 16 ||
                    size > SHARE_LIMITS.maxSourceBytes
                ) {
                    throw new HttpError(400, "bad_sources");
                }
                storedBytes += size;
                expectedSizes.push(size);
            }
            // Account for per-512 KiB GCM tag overhead on encrypted files.
            const maxStored =
                SHARE_LIMITS.fileBytes +
                Math.ceil(SHARE_LIMITS.fileBytes / 524288) * 16 +
                1024;
            if (storedBytes > maxStored) {
                throw new HttpError(400, "bad_size", {
                    max: SHARE_LIMITS.fileBytes,
                });
            }

            const mineBefore = Object.values(this.#all).filter(
                (s) => s.owner === user.username,
            );
            if (mineBefore.length >= SHARE_LIMITS.sharesPerUser)
                throw new HttpError(409, "too_many_shares");

            const hintIds = Array.isArray(req.body.hintIds)
                ? req.body.hintIds.map(Number)
                : [];
            const sources = await this.tgx.claimForwarded(
                user.id,
                token,
                expectedSizes,
                hintIds,
            );

            const mine = Object.values(this.#all).filter(
                (s) => s.owner === user.username,
            );
            if (mine.length >= SHARE_LIMITS.sharesPerUser) {
                await this.tgx
                    .deleteMessages(
                        user.id,
                        sources.map((s) => s.id),
                    )
                    .catch(() => {});
                throw new HttpError(409, "too_many_shares");
            }

            const id = randomBytes(16).toString("base64url");
            const createdAt = this.now();
            const expiresAt = days === null ? null : createdAt + days * DAY;
            this.#all[id] = {
                owner: user.username,
                ownerId: user.id,
                mode: "forward",
                createdAt,
                expiresAt,
                bytes: 0,
                size: bytes,
                sources,
                meta: { iv: meta.iv, ct: meta.ct },
                complete: true,
            };
            await this.db.save();
            return {
                id,
                mode: "forward",
                complete: true,
                createdAt,
                expiresAt,
            };
        }

        // Keep the final quota check and reservation in one synchronous turn.
        const disk = this.quotaGuard
            ? await statfs(this.db.dir).catch(() => null)
            : null;
        const mine = Object.values(this.#all).filter(
            (s) => s.owner === user.username,
        );
        if (mine.length >= SHARE_LIMITS.sharesPerUser)
            throw new HttpError(409, "too_many_shares");
        const used = mine.reduce((sum, s) => sum + s.bytes, 0);
        if (used + bytes > this.quota)
            throw new HttpError(409, "share_quota", {
                quota: this.quota,
                used,
            });
        const available = this.quotaGuard
            ? disk
            : await statfs(this.db.dir).catch(() => null);
        if (
            available &&
            available.bavail * available.bsize <
                bytes + SHARE_LIMITS.diskReserve
        ) {
            throw new HttpError(507, "disk_full");
        }

        const id = randomBytes(16).toString("base64url");
        const uploadKey = randomBytes(24).toString("base64url");
        this.#all[id] = {
            owner: user.username,
            mode: "copy",
            createdAt: this.now(),
            expiresAt: days === null ? null : this.now() + days * DAY,
            bytes,
            chunkSize: SHARE_CHUNK,
            chunks: Math.max(1, Math.ceil(bytes / SHARE_CHUNK)),
            meta: { iv: meta.iv, ct: meta.ct },
            complete: false,
        };
        this.uploadKeys.set(id, { key: uploadKey, owner: user.username });
        await this.db.save();
        return {
            id,
            mode: "copy",
            chunkSize: SHARE_CHUNK,
            chunks: this.#all[id].chunks,
            uploadKey,
        };
    }

    async putChunk(req, res) {
        const share = await this.#uploader(req, res);
        const index = Number(req.params.index);
        if (share.complete) throw new HttpError(409, "share_complete");
        if (!Number.isInteger(index) || index < 0 || index >= share.chunks)
            throw new HttpError(400, "bad_chunk");
        const maxChunk = chunkSizeOf(share) + 16;
        if (req.raw.length < 16 || req.raw.length > maxChunk)
            throw new HttpError(400, "bad_chunk");
        await this.db.writeChunk(req.params.id, index, req.raw);
        return { ok: true };
    }

    async complete(req, res) {
        const { user } = await this.authenticate(req, res);
        const share = this.#own(user, req.params.id);
        if (isSliceMode(share.mode)) return this.#view(req.params.id, share);
        for (let i = 0; i < share.chunks; i += 1) {
            if (!(await this.db.chunkSize(req.params.id, i)))
                throw new HttpError(409, "chunk_missing", { index: i });
        }
        share.complete = true;
        this.uploadKeys.delete(req.params.id);
        await this.db.save();
        return this.#view(req.params.id, share);
    }

    async list(req, res) {
        const { user } = await this.authenticate(req, res);
        return {
            shares: Object.entries(this.#all)
                .filter(([, s]) => s.owner === user.username)
                .map(([id, s]) => this.#view(id, s)),
        };
    }

    async remove(req, res) {
        const { user } = await this.authenticate(req, res);
        this.#own(user, req.params.id);
        await this.#drop(req.params.id);
        return { ok: true };
    }

    // ----- public side ------------------------------------------------------

    #recordView(share, req) {
        const now = this.now();
        const ip = String(req.ip || "unknown").slice(0, 64);
        const country = String(req.country || "").slice(0, 4);
        share.views = (share.views ?? 0) + 1;
        share.lastViewedAt = now;
        if (!Array.isArray(share.access)) share.access = [];
        const existingIndex = share.access.findIndex((item) => item.ip === ip);
        if (existingIndex >= 0) {
            const entry = share.access.splice(existingIndex, 1)[0];
            entry.views = (entry.views ?? 0) + 1;
            entry.lastAt = now;
            if (country) entry.country = country;
            share.access.unshift(entry);
        } else {
            share.access.unshift({
                ip,
                country,
                views: 1,
                firstAt: now,
                lastAt: now,
            });
            if (share.access.length > MAX_ACCESS_ENTRIES)
                share.access.length = MAX_ACCESS_ENTRIES;
        }
    }

    async publicMeta(req) {
        this.metaByIp.take(req.ip, this.now());
        const share = this.#live(req.params.id);
        this.#recordView(share, req);
        await this.db.save();
        if (isSliceMode(share.mode)) {
            return {
                mode: share.mode,
                meta: share.meta,
                sources: share.sources.map((s) => ({ size: s.size })),
                createdAt: share.createdAt,
                expiresAt: share.expiresAt,
            };
        }
        return {
            mode: "copy",
            meta: share.meta,
            chunks: share.chunks,
            chunkSize: chunkSizeOf(share),
            createdAt: share.createdAt,
            expiresAt: share.expiresAt,
        };
    }

    async publicChunk(req) {
        this.chunkByIp.take(req.ip, this.now());
        const share = this.#live(req.params.id);
        if (isSliceMode(share.mode))
            throw new HttpError(404, "share_not_found");
        const index = Number(req.params.index);
        if (!Number.isInteger(index) || index < 0 || index >= share.chunks)
            throw new HttpError(404, "share_not_found");
        const size = await this.db.chunkSize(req.params.id, index);
        if (!size) throw new HttpError(404, "share_not_found");
        return new FileReply(this.db.chunkPath(req.params.id, index), size);
    }

    async publicSlice(req) {
        this.chunkByIp.take(req.ip, this.now());
        const share = this.#live(req.params.id);
        if (!isSliceMode(share.mode) || !this.tgx)
            throw new HttpError(404, "share_not_found");
        const sliceIndex = Number(req.params.slice);
        if (
            !Number.isInteger(sliceIndex) ||
            sliceIndex < 0 ||
            sliceIndex >= share.sources.length
        ) {
            throw new HttpError(404, "share_not_found");
        }
        const source = share.sources[sliceIndex];
        const parseIntParam = (value) =>
            typeof value === "string" && /^\d+$/.test(value)
                ? Number(value)
                : NaN;
        const offset = parseIntParam(req.query?.offset);
        const limit = parseIntParam(req.query?.limit);
        if (
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            offset >= source.size ||
            !Number.isSafeInteger(limit) ||
            limit < 1 ||
            limit > SHARE_LIMITS.proxyReadMax
        ) {
            throw new HttpError(400, "bad_range");
        }
        const take = Math.min(limit, source.size - offset);
        try {
            return await this.tgx.readFile(
                share.ownerId,
                source.id,
                offset,
                take,
            );
        } catch (error) {
            if (error instanceof HttpError && error.status === 404)
                throw new HttpError(404, "share_not_found");
            throw error;
        }
    }

    // ----- housekeeping -----------------------------------------------------

    async #drop(id) {
        const share = this.#all[id];
        this.uploadKeys.delete(id);
        delete this.#all[id];
        await this.db.save();
        if (share?.mode === "forward") {
            if (this.tgx && share.ownerId && share.sources?.length) {
                await this.tgx
                    .deleteMessages(
                        share.ownerId,
                        share.sources.map((s) => s.id),
                    )
                    .catch(() => {});
            }
            return;
        }
        if (!isSliceMode(share?.mode)) await this.db.deleteShare(id);
    }

    async dropOwner(username) {
        for (const [id, share] of Object.entries(this.#all)) {
            if (share.owner === username) await this.#drop(id);
        }
    }

    async sweep() {
        const now = this.now();
        this.metaByIp.sweep(now);
        this.chunkByIp.sweep(now);
        for (const [token, grant] of this.forwardTokens) {
            if (grant.expiresAt <= now) this.forwardTokens.delete(token);
        }
        for (const [id, share] of Object.entries(this.#all)) {
            const expired = share.expiresAt && share.expiresAt <= now;
            const abandoned =
                !share.complete &&
                share.createdAt + SHARE_LIMITS.incompleteTtl <= now;
            if (expired || abandoned) await this.#drop(id);
        }
    }
}
