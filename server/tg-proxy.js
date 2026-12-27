import { randomBytes, timingSafeEqual } from "node:crypto";
import bigInt from "big-integer";
import { Api } from "telegram";
import { HttpError } from "./app.js";

const PART = 524288;
const WINDOW = 1048576;
const ALIGN = 4096;
const validId = (id) => Number.isSafeInteger(id) && id > 0;
const documentOf = (message) => message?.document ?? message?.media?.document;
const randomId64 = () => bigInt(randomBytes(8).readBigInt64BE().toString());

function extractSentMessageId(result) {
    if (Number.isSafeInteger(result?.id) && result.id > 0) return result.id;
    for (const u of result?.updates ?? []) {
        if (
            u?.className === "UpdateMessageID" &&
            Number.isSafeInteger(u.id) &&
            u.id > 0
        ) {
            return u.id;
        }
    }
    for (const u of result?.updates ?? []) {
        if (
            u?.className === "UpdateNewMessage" &&
            Number.isSafeInteger(u.message?.id) &&
            u.message.id > 0
        ) {
            return u.message.id;
        }
    }
    return null;
}

function view(message) {
    if (!message || !documentOf(message)) return null;
    const doc = documentOf(message);
    const attrs = doc.attributes ?? [];
    const file = attrs.find((a) => a.className === "DocumentAttributeFilename");
    const video = attrs.find((a) => a.className === "DocumentAttributeVideo");
    return {
        id: message.id,
        date: message.date,
        size: Number(doc.size),
        name: file?.fileName ?? "",
        mime: doc.mimeType ?? "application/octet-stream",
        caption: message.message ?? "",
        hasThumb: !!doc.thumbs?.length,
        video: video
            ? { duration: video.duration, w: video.w, h: video.h }
            : null,
    };
}

export function gramTelegram(client) {
    return {
        getMe() {
            return client.getMe();
        },
        async savePart(upload, index, bytes) {
            const fields = { fileId: upload.fileId, filePart: index, bytes };
            const request = upload.big
                ? new Api.upload.SaveBigFilePart({
                      ...fields,
                      fileTotalParts: upload.parts,
                  })
                : new Api.upload.SaveFilePart(fields);
            return client.invoke(request);
        },
        async send(upload, body) {
            // GramJS InputFile uses an empty checksum in client/uploads.js.
            const fields = {
                id: upload.fileId,
                parts: upload.parts,
                name: body.name,
            };
            const file = upload.big
                ? new Api.InputFileBig(fields)
                : new Api.InputFile({ ...fields, md5Checksum: "" });
            const attributes = [
                new Api.DocumentAttributeFilename({ fileName: body.name }),
            ];
            if (body.video)
                attributes.push(new Api.DocumentAttributeVideo(body.video));
            // sendFile does not forward mimeType; InputMediaUploadedDocument carries it.
            const media = new Api.InputMediaUploadedDocument({
                file,
                mimeType: body.mime,
                attributes,
                forceFile: body.forceDocument === true,
            });
            return client.sendFile("me", {
                file: media,
                caption: body.caption ?? "",
            });
        },
        getMessages(ids) {
            return client.getMessages("me", { ids });
        },
        deleteMessages(ids) {
            return client.deleteMessages("me", ids, { revoke: true });
        },
        async getFile(doc, offset, limit, thumbSize = "") {
            const location = new Api.InputDocumentFileLocation({
                id: doc.id,
                accessHash: doc.accessHash,
                fileReference: doc.fileReference,
                thumbSize,
            });
            const result = await client.invoke(
                new Api.upload.GetFile({
                    location,
                    offset: bigInt(offset),
                    limit,
                    precise: true,
                }),
            );
            return result.bytes;
        },
        async claimTagged(token, expectedSizes, hintIds = []) {
            const prefix = `cg-share:${token}:`;
            const found = new Map();
            const collect = (messages, inSaved) => {
                for (const m of messages ?? []) {
                    if (
                        typeof m?.message !== "string" ||
                        !m.message.startsWith(prefix)
                    )
                        continue;
                    const suffix = m.message.slice(prefix.length);
                    if (!/^\d+$/.test(suffix)) continue;
                    const idx = Number(suffix);
                    if (
                        idx < 0 ||
                        idx >= expectedSizes.length ||
                        found.has(idx)
                    )
                        continue;
                    const doc = documentOf(m);
                    if (!doc || Number(doc.size) !== expectedSizes[idx])
                        continue;
                    found.set(idx, { msg: m, doc, inSaved });
                }
            };

            const validHints = (hintIds ?? []).filter(validId);
            for (let attempt = 0; attempt < 4; attempt += 1) {
                if (attempt === 0 && validHints.length) {
                    collect(
                        await client.getMessages("me", { ids: validHints }),
                        true,
                    );
                }
                if (found.size < expectedSizes.length) {
                    collect(
                        await client.getMessages("me", { limit: 25 }),
                        true,
                    );
                }
                if (
                    found.size < expectedSizes.length &&
                    typeof client.getDialogs === "function"
                ) {
                    const dialogs = await client.getDialogs({ limit: 12 });
                    for (const dialog of dialogs ?? []) {
                        if (!dialog?.isUser || dialog.entity?.self) continue;
                        collect(
                            await client.getMessages(dialog.inputEntity, {
                                limit: 20,
                            }),
                            false,
                        );
                        if (found.size === expectedSizes.length) break;
                    }
                }
                if (found.size === expectedSizes.length) break;
                if (attempt < 3)
                    await new Promise((resolve) => setTimeout(resolve, 450));
            }
            if (found.size < expectedSizes.length)
                throw new HttpError(404, "forward_not_found");

            const sources = [];
            const copiedToSaved = [];
            try {
                for (let i = 0; i < expectedSizes.length; i += 1) {
                    const { msg, doc, inSaved } = found.get(i);
                    const size = Number(doc.size);
                    if (inSaved) {
                        sources.push({ id: msg.id, size });
                        continue;
                    }
                    const sent = await client.invoke(
                        new Api.messages.SendMedia({
                            peer: new Api.InputPeerSelf(),
                            media: new Api.InputMediaDocument({
                                id: new Api.InputDocument({
                                    id: doc.id,
                                    accessHash: doc.accessHash,
                                    fileReference: doc.fileReference,
                                }),
                            }),
                            message: "",
                            randomId: randomId64(),
                        }),
                    );
                    const savedId = extractSentMessageId(sent);
                    if (!validId(savedId))
                        throw new HttpError(502, "forward_copy_failed");
                    copiedToSaved.push(savedId);
                    sources.push({ id: savedId, size });
                    // Remove the DM copy on the relay account's inbox; keep Saved copy
                    if (msg.peerId) {
                        await client
                            .deleteMessages(msg.peerId, [msg.id], {
                                revoke: false,
                            })
                            .catch(() => {});
                    }
                }
                return sources;
            } catch (error) {
                if (copiedToSaved.length) {
                    await client
                        .deleteMessages("me", copiedToSaved, { revoke: true })
                        .catch(() => {});
                }
                throw error;
            }
        },
    };
}

export class TelegramProxy {
    constructor({
        owners,
        telegram,
        now = Date.now,
        limits = {},
        onTimeout = () => {},
    }) {
        this.owners = owners;
        const transport = telegram.savePart ? telegram : gramTelegram(telegram);
        this.telegram = Object.fromEntries(
            [
                "savePart",
                "send",
                "getMessages",
                "getFile",
                "deleteMessages",
                "getMe",
                "claimTagged",
            ].map((name) => [
                name,
                (...args) =>
                    this.#telegramCall(name, () => transport[name](...args)),
            ]),
        );
        this.now = now;
        this.limits = {
            uploads: 24,
            requests: 16,
            partRequests: 6,
            ttl: 6 * 60 * 60 * 1000,
            global: 24,
            queueWait: 30000,
            callTimeout: 60000,
            sendTimeout: 120000,
            ...limits,
        };
        this.uploads = new Map();
        this.finished = new Map();
        this.onTimeout = onTimeout;
        this.active = new Map();
        this.activeParts = new Map();
        this.rates = new Map();
        this.telegramActive = 0;
        this.telegramQueue = [];
        this.relayTargetCache = { value: null, at: 0 };
    }

    async getRelayTarget() {
        const fresh = this.now() - this.relayTargetCache.at < 300_000;
        if (this.relayTargetCache.value && fresh)
            return this.relayTargetCache.value;
        const me = await this.telegram.getMe();
        if (!me?.id) throw new HttpError(503, "telegram_not_linked");
        const value = {
            id: String(me.id),
            username:
                typeof me.username === "string" && me.username
                    ? me.username
                    : null,
        };
        this.relayTargetCache = { value, at: this.now() };
        return value;
    }

    async claimForwarded(user, token, expectedSizes, hintIds = []) {
        if (typeof this.telegram.claimTagged !== "function")
            throw new HttpError(400, "proxy_unavailable");
        const sources = await this.#run(
            user,
            () => this.telegram.claimTagged(token, expectedSizes, hintIds),
            false,
        );
        for (const source of sources) await this.owners.add(user, source.id);
        return sources;
    }

    async isPremium() {
        if (this.premiumCache && this.now() < this.premiumCache.expires)
            return this.premiumCache.value;
        if (!this.premiumPending) {
            this.premiumPending = (async () => {
                let value = false;
                let ttl = 60_000;
                try {
                    value = !!(await this.telegram.getMe())?.premium;
                    ttl = 60 * 60_000;
                } catch {
                    // A failed lookup must not grant the higher limit.
                }
                this.premiumCache = { value, expires: this.now() + ttl };
                return value;
            })();
            this.premiumPending.finally(() => {
                this.premiumPending = null;
            });
        }
        return this.premiumPending;
    }

    async #telegramCall(name, fn) {
        if (this.telegramActive >= this.limits.global) {
            await new Promise((resolve, reject) => {
                const entry = {
                    resolve,
                    timer: setTimeout(() => {
                        this.telegramQueue.splice(
                            this.telegramQueue.indexOf(entry),
                            1,
                        );
                        reject(new HttpError(503, "telegram_busy"));
                    }, this.limits.queueWait),
                };
                this.telegramQueue.push(entry);
            });
        } else this.telegramActive++;
        let timer;
        try {
            return await Promise.race([
                fn(),
                new Promise((_, reject) => {
                    timer = setTimeout(
                        () => {
                            this.onTimeout();
                            const error = new HttpError(503, "telegram_busy");
                            error.telegramTimeout = true;
                            reject(error);
                        },
                        name === "send"
                            ? this.limits.sendTimeout
                            : this.limits.callTimeout,
                    );
                }),
            ]);
        } finally {
            clearTimeout(timer);
            const next = this.telegramQueue.shift();
            if (next) {
                clearTimeout(next.timer);
                next.resolve();
            } else this.telegramActive--;
        }
    }

    async #run(user, fn, part = false) {
        const now = this.now();
        let rate = this.rates.get(user);
        if (!rate || now - rate.start >= 10000) {
            for (const [account, value] of this.rates)
                if (now - value.start >= 10000) this.rates.delete(account);
            rate = { start: now, part: 0, other: 0 };
            this.rates.set(user, rate);
        }
        const kind = part ? "part" : "other";
        if (rate[kind] >= (part ? 64 : 200))
            throw new HttpError(429, "busy", {
                seconds: Math.max(
                    1,
                    Math.ceil((rate.start + 10000 - now) / 1000),
                ),
            });
        rate[kind]++;
        const active = this.active.get(user) ?? 0;
        if (
            active >= this.limits.requests ||
            (part &&
                (this.activeParts.get(user) ?? 0) >= this.limits.partRequests)
        )
            throw new HttpError(429, "busy", { seconds: 1 });
        this.active.set(user, active + 1);
        if (part)
            this.activeParts.set(user, (this.activeParts.get(user) ?? 0) + 1);
        try {
            return await fn();
        } catch (error) {
            if (error instanceof HttpError) throw error;
            const match = String(
                error.errorMessage ?? error.message ?? "",
            ).match(/FLOOD(?:_WAIT)?_?(\d+)?/i);
            if (match)
                throw new HttpError(503, "telegram_busy", {
                    seconds: Number(error.seconds ?? match[1] ?? 0),
                });
            throw new HttpError(502, "telegram_failed");
        } finally {
            if (part) {
                const remaining = this.activeParts.get(user) - 1;
                if (remaining) this.activeParts.set(user, remaining);
                else this.activeParts.delete(user);
            }
            const left = this.active.get(user) - 1;
            if (left) this.active.set(user, left);
            else this.active.delete(user);
        }
    }
    #expire() {
        for (const [id, result] of this.finished)
            if (this.now() - result.created >= this.limits.ttl)
                this.finished.delete(id);
        for (const [id, upload] of this.uploads)
            if (
                this.now() - upload.created >= this.limits.ttl &&
                !upload.locked
            )
                this.uploads.delete(id);
    }
    #upload(user, id) {
        this.#expire();
        const upload = this.uploads.get(id);
        if (!upload || upload.user !== user)
            throw new HttpError(404, "not_found");
        return upload;
    }
    #ids(ids) {
        if (!Array.isArray(ids) || ids.length > 100 || !ids.every(validId))
            throw new HttpError(400, "bad_batch");
    }
    async #message(id) {
        const messages = await this.telegram.getMessages([id]);
        return messages?.find((m) => m?.id === id) ?? null;
    }
    directUpload(id, key) {
        this.#expire();
        const upload = this.uploads.get(id);
        const given = Buffer.from(typeof key === "string" ? key : "");
        const wanted = Buffer.from(upload?.directKey ?? "");
        if (
            !wanted.length ||
            this.now() - upload.created >= this.limits.ttl ||
            given.length !== wanted.length ||
            !timingSafeEqual(given, wanted)
        )
            throw new HttpError(404, "not_found");
        return upload;
    }
    revokeDirectUploads(username) {
        for (const upload of this.uploads.values())
            if (upload.username === username) delete upload.directKey;
    }
    startUpload(user, body, direct) {
        return this.#run(user, async () => {
            this.#expire();
            const { size, parts } = body ?? {};
            if (
                !Number.isSafeInteger(size) ||
                size < 1 ||
                size > 8000 * PART ||
                parts !== Math.ceil(size / PART)
            )
                throw new HttpError(400, "bad_size");
            if (size > 4000 * PART && !(await this.isPremium()))
                throw new HttpError(400, "bad_size");
            if (
                [...this.uploads.values()].filter((u) => u.user === user)
                    .length >= this.limits.uploads
            )
                throw new HttpError(429, "busy", { seconds: 1 });
            const uploadId = randomBytes(16).toString("hex");
            const fileId = bigInt(randomBytes(8).toString("hex"), 16).subtract(
                bigInt(2).pow(63),
            );
            const directKey = direct
                ? randomBytes(24).toString("base64url")
                : undefined;
            this.uploads.set(uploadId, {
                user,
                ...(direct ? { ...direct, directKey } : {}),
                size,
                parts,
                fileId,
                big: size > 10 * 1024 * 1024,
                created: this.now(),
                done: new Set(),
                attempts: new Map(),
                locked: false,
                pending: 0,
            });
            return direct ? { uploadId, directKey } : { uploadId };
        });
    }
    putPart(user, id, index, body) {
        return this.#run(
            user,
            async () => {
                const u = this.#upload(user, id);
                if (u.locked) throw new HttpError(409, "busy");
                if (!Number.isInteger(index) || index < 0 || index >= u.parts)
                    throw new HttpError(400, "bad_chunk");
                if ((u.attempts.get(index) ?? 0) >= 4)
                    throw new HttpError(409, "chunk_retry_limit");
                u.attempts.set(index, (u.attempts.get(index) ?? 0) + 1);
                u.pending++;
                try {
                    const bytes =
                        typeof body === "function" ? await body() : body;
                    const count = Math.ceil(bytes?.length / PART);
                    if (
                        !Buffer.isBuffer(bytes) ||
                        count < 1 ||
                        count > 8 ||
                        index + count > u.parts ||
                        bytes.length !==
                            Math.min(count * PART, u.size - index * PART)
                    )
                        throw new HttpError(400, "bad_chunk");
                    for (let offset = 0; offset < count; offset += 4) {
                        const results = await Promise.allSettled(
                            Array.from(
                                { length: Math.min(4, count - offset) },
                                async (_, i) => {
                                    const part = offset + i;
                                    if (
                                        !(await this.telegram.savePart(
                                            u,
                                            index + part,
                                            bytes.subarray(
                                                part * PART,
                                                (part + 1) * PART,
                                            ),
                                        ))
                                    )
                                        throw new Error("part rejected");
                                },
                            ),
                        );
                        const failure = results.find(
                            (result) => result.status === "rejected",
                        );
                        if (failure) throw failure.reason;
                    }
                    for (let part = 0; part < count; part++)
                        u.done.add(index + part);
                } finally {
                    u.pending--;
                }
                return { ok: true };
            },
            true,
        );
    }
    finishUpload(user, id, body) {
        return this.#run(user, async () => {
            this.#expire();
            const finished = this.finished.get(id);
            if (finished?.user === user) return { message: finished.message };
            const u = this.#upload(user, id);
            if (u.locked || u.pending) throw new HttpError(409, "busy");
            if (u.done.size !== u.parts)
                throw new HttpError(409, "chunk_missing");
            if (
                !body ||
                typeof body.name !== "string" ||
                !body.name ||
                typeof body.mime !== "string" ||
                !body.mime ||
                (body.caption !== undefined &&
                    typeof body.caption !== "string") ||
                (body.forceDocument !== undefined &&
                    typeof body.forceDocument !== "boolean") ||
                (body.video !== undefined &&
                    (!body.video ||
                        ![
                            body.video.duration,
                            body.video.w,
                            body.video.h,
                        ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
                        (body.video.supportsStreaming !== undefined &&
                            typeof body.video.supportsStreaming !== "boolean")))
            )
                throw new HttpError(400, "bad_meta");
            u.locked = true;
            try {
                let message;
                try {
                    message = await this.telegram.send(u, body);
                } catch (error) {
                    if (error.telegramTimeout) {
                        this.uploads.delete(id);
                        console.log(
                            JSON.stringify({ src: "tgx", sendTimeout: true }),
                        );
                    }
                    throw error;
                }
                if (!validId(message?.id) || !view(message))
                    throw new Error("bad Telegram message");
                // Never resend a message after Telegram accepted it, even if ledger persistence fails.
                try {
                    await this.owners.add(user, message.id);
                } catch {
                    this.uploads.delete(id);
                    console.log(
                        JSON.stringify({ src: "tgx", orphan: message.id }),
                    );
                    throw new HttpError(500, "internal");
                }
                const messageView = view(message);
                this.finished.set(id, {
                    user,
                    message: messageView,
                    created: this.now(),
                });
                this.uploads.delete(id);
                return { message: messageView };
            } finally {
                u.locked = false;
            }
        });
    }
    cancelUpload(user, id) {
        return this.#run(user, async () => {
            const u = this.#upload(user, id);
            if (u.locked || u.pending) throw new HttpError(409, "busy");
            this.uploads.delete(id);
            return { ok: true };
        });
    }
    messages(user, ids) {
        return this.#run(user, async () => {
            this.#ids(ids);
            const owned = this.owners.filterOwned(user, ids);
            const found = owned.length
                ? await this.telegram.getMessages(owned)
                : [];
            const byId = new Map(
                found.filter(Boolean).map((m) => [m.id, view(m)]),
            );
            return {
                messages: ids.map((id) =>
                    this.owners.owns(user, id) ? byId.get(id) ?? null : null,
                ),
            };
        });
    }
    async #read(user, id, offset, limit, thumb) {
        if (!validId(id) || !this.owners.owns(user, id))
            throw new HttpError(404, "not_found");
        let message = await this.#message(id);
        let doc = documentOf(message);
        if (!doc) throw new HttpError(404, "not_found");
        let thumbSize = "";
        if (thumb) {
            const sizes = (doc.thumbs ?? []).filter(
                (t) => typeof t.type === "string",
            );
            const largest = sizes.reduce(
                (a, b) =>
                    !a || (b.w ?? 0) * (b.h ?? 0) > (a.w ?? 0) * (a.h ?? 0)
                        ? b
                        : a,
                null,
            );
            if (!largest) throw new HttpError(404, "not_found");
            thumbSize = largest.type;
        }
        const chunks = [];
        let pos = offset;
        const end = offset + limit;
        let refreshed = false;
        while (pos < end) {
            const start = Math.floor(pos / ALIGN) * ALIGN;
            const windowEnd = (Math.floor(start / WINDOW) + 1) * WINDOW;
            const takeEnd = Math.min(end, windowEnd);
            const requestLimit = Math.ceil((takeEnd - start) / ALIGN) * ALIGN;
            let bytes;
            try {
                bytes = Buffer.from(
                    await this.telegram.getFile(
                        doc,
                        start,
                        requestLimit,
                        thumbSize,
                    ),
                );
            } catch (error) {
                if (
                    !refreshed &&
                    /FILE_REFERENCE_EXPIRED/.test(
                        String(error.errorMessage ?? error.message),
                    )
                ) {
                    refreshed = true;
                    message = await this.#message(id);
                    doc = documentOf(message);
                    if (!doc) throw new HttpError(404, "not_found");
                    continue;
                }
                throw error;
            }
            const slice = bytes.subarray(pos - start, takeEnd - start);
            chunks.push(slice);
            pos += slice.length;
            if (bytes.length < requestLimit || !slice.length) break;
        }
        return Buffer.concat(chunks);
    }
    readFile(user, id, offset, limit) {
        return this.#run(user, async () => {
            if (
                !Number.isSafeInteger(offset) ||
                offset < 0 ||
                !Number.isSafeInteger(limit) ||
                limit < 1 ||
                limit > WINDOW ||
                !Number.isSafeInteger(offset + limit)
            )
                throw new HttpError(400, "bad_range");
            return this.#read(user, id, offset, limit, false);
        });
    }
    thumb(user, id) {
        return this.#run(user, () => this.#read(user, id, 0, WINDOW, true));
    }
    deleteMessages(user, ids) {
        return this.#run(user, async () => {
            this.#ids(ids);
            const owned = [...new Set(this.owners.filterOwned(user, ids))];
            if (owned.length) {
                await this.telegram.deleteMessages(owned);
                await this.owners.remove(user, owned);
            }
            return { deleted: owned };
        });
    }
}
