/**
 * The HTTP layer: routing, cookies, JSON bodies and the CSRF checks.
 *
 * Kept on node:http with no framework, so the service has no dependencies to
 * install or audit on the VPS.
 */
import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { createGzip } from "node:zlib";
import { finished } from "node:stream/promises";

import { HttpError, LIMITS } from "./app.js";
import { PlayReply } from "./play.js";
import { FileReply, SHARE_LIMITS } from "./shares.js";
import { accountId, errorDetails, requestId } from "./diag.js";

const ROUTES = {
    "POST /api/auth/prelogin": "prelogin",
    "POST /api/auth/login": "login",
    "POST /api/auth/quick-login": "quickLogin",
    "POST /api/quick/enable": "enableQuick",
    "POST /api/quick/disable": "disableQuick",
    "POST /api/auth/setup-info": "setupInfo",
    "POST /api/auth/setup": "completeSetup",
    "POST /api/auth/logout": "logout",
    "POST /api/auth/logout-others": "logoutOthers",
    "POST /api/auth/password": "changePassword",
    "POST /api/auth/recovery-info": "recoveryInfo",
    "POST /api/auth/recover-start": "recoverStart",
    "POST /api/auth/recover": "recover",
    "POST /api/auth/recovery": "setRecovery",
    "GET /api/me": "me",
    "POST /api/tgx/upload/start": "tgxStart",
    "POST /api/tgx/read-key": "tgxReadKey",
    "POST /api/tgx/messages": "tgxMessages",
    "POST /api/tgx/delete": "tgxDelete",
    "POST /api/tg/approve": "approveTelegram",
    "POST /api/tg/session": "issueTelegramSession",
    "GET /api/vault/session": "getSession",
    "PUT /api/vault/session": "putSession",
    "DELETE /api/vault/session": "deleteSession",
    "GET /api/vault/tree": "getTree",
    "PUT /api/vault/tree": "putTree",
    "PUT /api/vault/tree/shards": "putTreeShards",
    "PUT /api/vault/thumbs": "putThumbs",
    "POST /api/vault/thumbs/get": "getThumbs",
    "POST /api/vault/thumbs/delete": "deleteThumbs",
    "POST /api/lease": "lease",
    "POST /api/lease/release": "release",
    "POST /api/shares/forward/init": "shares.forwardInit",
    "POST /api/shares": "shares.create",
    "POST /api/dropbox/resolve": "dropbox.resolve",
    "POST /api/dropbox/list": "dropbox.list",
    "PUT /api/ingest/key": "ingest.putKey",
    "GET /api/ingest/key": "ingest.getKey",
    "POST /api/ingest/tokens": "ingest.createToken",
    "GET /api/ingest/tokens": "ingest.listTokens",
    "GET /api/ingest/pubkey": "ingest.pubkey",
    "POST /api/ingest/uploads": "ingest.startUpload",
    "POST /api/ingest/shares": "ingest.createShare",
    "GET /api/ingest/pending": "ingest.listPending",
    "POST /api/play": "play.create",
    "GET /api/shares": "shares.list",
    "POST /api/log": "diagnosticLog",
};

// routes with ids in the path; `raw` takes the body as bytes, not JSON
const PATTERNS = [
    {
        method: "PUT",
        re: /^\/api\/ingest\/uploads\/([^/]+)\/([^/]+)$/,
        keys: ["id", "index"],
        handler: "ingest.putPart",
        raw: true,
    },
    {
        method: "POST",
        re: /^\/api\/ingest\/uploads\/([^/]+)\/finish$/,
        keys: ["id"],
        handler: "ingest.finishUpload",
    },
    {
        method: "DELETE",
        re: /^\/api\/ingest\/uploads\/([^/]+)$/,
        keys: ["id"],
        handler: "ingest.cancelUpload",
    },
    {
        method: "POST",
        re: /^\/api\/ingest\/pending\/([^/]+)\/ack$/,
        keys: ["id"],
        handler: "ingest.removePending",
    },
    {
        method: "DELETE",
        re: /^\/api\/ingest\/pending\/([^/]+)$/,
        keys: ["id"],
        handler: "ingest.removePending",
    },
    {
        method: "DELETE",
        re: /^\/api\/ingest\/tokens\/([^/]+)$/,
        keys: ["id"],
        handler: "ingest.revokeToken",
    },
    {
        method: "GET",
        re: /^\/api\/tgxd\/file\/(\d+)$/,
        keys: ["id"],
        handler: "tgxFile",
        directRead: true,
    },
    {
        method: "GET",
        re: /^\/api\/tgxd\/thumb\/(\d+)$/,
        keys: ["id"],
        handler: "tgxThumb",
        directRead: true,
    },
    {
        method: "PUT",
        re: /^\/api\/tgxd\/([^/]+)\/(\d+)$/,
        keys: ["id", "index"],
        handler: "tgxPart",
        raw: true,
        directUpload: true,
    },
    {
        method: "PUT",
        re: /^\/api\/tgx\/upload\/([^/]+)\/(\d+)$/,
        keys: ["id", "index"],
        handler: "tgxPart",
        raw: true,
    },
    {
        method: "POST",
        re: /^\/api\/tgx\/upload\/([^/]+)\/finish$/,
        keys: ["id"],
        handler: "tgxFinish",
    },
    {
        method: "POST",
        re: /^\/api\/tgx\/upload\/([^/]+)\/cancel$/,
        keys: ["id"],
        handler: "tgxCancel",
    },
    {
        method: "GET",
        re: /^\/api\/tgx\/file\/(\d+)$/,
        keys: ["id"],
        handler: "tgxFile",
    },
    {
        method: "GET",
        re: /^\/api\/tgx\/thumb\/(\d+)$/,
        keys: ["id"],
        handler: "tgxThumb",
    },
    {
        method: "PUT",
        re: /^\/api\/shares\/([^/]+)\/chunks\/(\d+)$/,
        keys: ["id", "index"],
        handler: "shares.putChunk",
        raw: true,
    },
    {
        method: "POST",
        re: /^\/api\/shares\/([^/]+)\/complete$/,
        keys: ["id"],
        handler: "shares.complete",
    },
    {
        method: "DELETE",
        re: /^\/api\/shares\/([^/]+)$/,
        keys: ["id"],
        handler: "shares.remove",
    },
    {
        method: "GET",
        re: /^\/api\/play\/([^/]+)\/next$/,
        keys: ["id"],
        handler: "play.next",
    },
    {
        method: "PUT",
        re: /^\/api\/play\/([^/]+)\/chunks\/(\d+)$/,
        keys: ["id", "index"],
        handler: "play.putChunk",
        raw: true,
    },
    {
        method: "POST",
        re: /^\/api\/play\/([^/]+)\/fail$/,
        keys: ["id"],
        handler: "play.fail",
    },
    {
        method: "DELETE",
        re: /^\/api\/play\/([^/]+)$/,
        keys: ["id"],
        handler: "play.close",
    },
    // public: whoever holds the token (a player has no cookie)
    {
        method: "GET",
        re: /^\/api\/p\/([^/]+)\/[^/]+$/,
        keys: ["id"],
        handler: "play.open",
    },
    // public: anyone holding a link
    {
        method: "GET",
        re: /^\/api\/s\/([^/]+)$/,
        keys: ["id"],
        handler: "shares.publicMeta",
    },
    {
        method: "GET",
        re: /^\/api\/s\/([^/]+)\/(\d+)$/,
        keys: ["id", "index"],
        handler: "shares.publicChunk",
    },
    {
        method: "GET",
        re: /^\/api\/s\/([^/]+)\/slice\/(\d+)$/,
        keys: ["id", "slice"],
        handler: "shares.publicSlice",
    },
];

function route(method, pathname) {
    const exact = ROUTES[`${method} ${pathname}`];
    if (exact) return { handler: exact, params: {} };
    for (const pattern of PATTERNS) {
        if (pattern.method !== method) continue;
        const match = pattern.re.exec(pathname);
        if (!match) continue;
        const params = {};
        pattern.keys.forEach((key, i) => (params[key] = match[i + 1]));
        return {
            handler: pattern.handler,
            params,
            raw: pattern.raw,
            directUpload: pattern.directUpload,
            directRead: pattern.directRead,
        };
    }
    return null;
}

function resolve(api, handler) {
    const [first, second] = handler.split(".");
    return second ? api[first][second].bind(api[first]) : api[first].bind(api);
}

function parseCookies(header) {
    const cookies = {};
    for (const part of String(header ?? "").split(";")) {
        const index = part.indexOf("=");
        if (index < 1) continue;
        cookies[part.slice(0, index).trim()] = decodeURIComponent(
            part.slice(index + 1).trim(),
        );
    }
    return cookies;
}

async function readBytes(req, limit) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw new HttpError(413, "too_large");
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

async function readJson(req, limit = LIMITS.body) {
    const bytes = await readBytes(req, limit);
    if (!bytes.length) return {};
    try {
        const body = JSON.parse(bytes.toString("utf8"));
        if (body === null || typeof body !== "object" || Array.isArray(body))
            throw new Error();
        return body;
    } catch {
        throw new HttpError(400, "bad_json");
    }
}

export function createApiServer(
    api,
    { origin, secureCookies = true, log = console, diagLog = true } = {},
) {
    return createServer(async (req, res) => {
        const started = Date.now();
        const id = requestId();
        const url = new URL(req.url, "http://localhost");
        const method = req.method === "HEAD" ? "GET" : req.method;
        const found = route(method, url.pathname);
        let inputBytes = 0;
        let outputBytes = 0;
        let errorCode;
        let request;
        const writeLog = (record) => log.log?.(JSON.stringify(record));
        if (diagLog) {
            if (
                found?.handler !== "tgxPart" &&
                found?.handler !== "ingest.putPart"
            )
                req.on("data", (chunk) => {
                    inputBytes += chunk.length;
                });
            const write = res.write;
            const end = res.end;
            res.write = function (chunk, ...args) {
                if (typeof chunk === "string" || ArrayBuffer.isView(chunk))
                    outputBytes += Buffer.byteLength(chunk);
                return write.call(this, chunk, ...args);
            };
            res.end = function (chunk, ...args) {
                if (typeof chunk === "string" || ArrayBuffer.isView(chunk))
                    outputBytes += Buffer.byteLength(chunk);
                return end.call(this, chunk, ...args);
            };
            let logged = false;
            const access = () => {
                if (logged) return;
                logged = true;
                writeLog({
                    src: "api",
                    ts: Date.now(),
                    req: id,
                    m: /^[A-Z]{1,12}$/.test(req.method) ? req.method : "-",
                    route: found?.handler ?? "unmatched",
                    status: res.statusCode,
                    ...(errorCode ? { code: errorCode } : {}),
                    ms: Date.now() - started,
                    in: inputBytes,
                    out: outputBytes,
                    acct: accountId(api.pepper, request?.diagAccount),
                });
            };
            res.on("finish", access);
            res.on("close", access);
        }

        const headers = {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        };
        const cookies = [];
        const reply = {
            noContent() {
                if (cookies.length) headers["Set-Cookie"] = cookies;
                res.writeHead(204, headers);
                res.end();
            },
            async streamTree(meta, legacy, since, openShard) {
                if (cookies.length) headers["Set-Cookie"] = cookies;
                const gzip = String(req.headers["accept-encoding"] ?? "")
                    .split(",")
                    .some((item) =>
                        /^\s*gzip\s*(?:;\s*q=(?!0(?:\.0*)?(?:\s|$))\d*(?:\.\d+)?)?\s*$/i.test(
                            item,
                        ),
                    );
                if (gzip) {
                    headers["Content-Encoding"] = "gzip";
                    headers.Vary = "Accept-Encoding";
                }
                res.writeHead(200, headers);
                const output = gzip ? createGzip() : res;
                if (gzip) {
                    output.on("error", (error) => res.destroy(error));
                    res.once("close", () => output.destroy());
                    output.pipe(res);
                }
                const write = async (chunk) => {
                    if (res.destroyed) throw new Error("response closed");
                    if (output.write(chunk)) return;
                    await new Promise((resolve, reject) => {
                        const cleanup = () => {
                            output.off("drain", drained);
                            res.off("close", closed);
                            output.off("error", failed);
                            res.off("error", failed);
                        };
                        const drained = () => {
                            cleanup();
                            resolve();
                        };
                        const closed = () => {
                            cleanup();
                            reject(new Error("response closed"));
                        };
                        const failed = (error) => {
                            cleanup();
                            reject(error);
                        };
                        output.once("drain", drained);
                        res.once("close", closed);
                        output.once("error", failed);
                        res.once("error", failed);
                    });
                };
                try {
                    await write(
                        `{"version":${JSON.stringify(
                            meta.version,
                        )},"count":${JSON.stringify(meta.count)},"shards":{`,
                    );
                    let first = true;
                    for (const [n, at] of Object.entries(meta.shards)) {
                        if (at <= since) continue;
                        await write(`${first ? "" : ","}${JSON.stringify(n)}:`);
                        first = false;
                        for await (const chunk of openShard(n, at))
                            await write(chunk);
                    }
                    await write(
                        `}${
                            legacy && !since
                                ? `,"legacy":${JSON.stringify({
                                      iv: legacy.iv,
                                      ct: legacy.ct,
                                  })}`
                                : ""
                        }}`,
                    );
                    output.end();
                    await finished(res);
                } finally {
                    if (gzip) output.destroy();
                }
            },
            cookie(name, value, maxAge) {
                cookies.push(
                    `${name}=${encodeURIComponent(
                        value,
                    )}; Path=/api; HttpOnly; SameSite=Strict` +
                        (secureCookies ? "; Secure" : "") +
                        (maxAge ? `; Max-Age=${Math.floor(maxAge)}` : ""),
                );
            },
            clearCookie(name) {
                cookies.push(
                    `${name}=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0` +
                        (secureCookies ? "; Secure" : ""),
                );
            },
        };

        const send = (status, body) => {
            if (cookies.length) headers["Set-Cookie"] = cookies;
            res.writeHead(status, headers);
            res.end(JSON.stringify(body));
        };

        try {
            if (!found) throw new HttpError(404, "not_found");
            if (found.directUpload && !api.tgxDirect)
                throw new HttpError(404, "not_found");
            if (
                (found.directRead || found.handler === "tgxReadKey") &&
                !api.tgxDirectRead
            )
                throw new HttpError(404, "not_found");
            if (!diagLog && found.handler === "diagnosticLog") {
                res.writeHead(204, headers);
                res.end();
                return;
            }

            if (method !== "GET") {
                // SameSite=Strict already keeps the cookie off cross-site
                // requests; these two make a forged form post fail outright.
                const type = String(req.headers["content-type"] ?? "");
                if (found.raw) {
                    // a form can post bytes too, so binary uploads must also
                    // say where they come from
                    if (!type.startsWith("application/octet-stream"))
                        throw new HttpError(415, "bytes_required");
                    if (
                        origin &&
                        req.headers.origin !== origin &&
                        !(
                            found.handler === "ingest.putPart" &&
                            !req.headers.origin
                        )
                    )
                        throw new HttpError(403, "bad_origin");
                } else if (!type.startsWith("application/json")) {
                    throw new HttpError(415, "json_required");
                }
                if (
                    origin &&
                    req.headers.origin &&
                    req.headers.origin !== origin
                ) {
                    throw new HttpError(403, "bad_origin");
                }
            }

            const rawCountry = String(req.headers["cf-ipcountry"] ?? "")
                .trim()
                .toUpperCase();
            const country =
                rawCountry === "T1" ||
                (/^[A-Z]{2}$/.test(rawCountry) && rawCountry !== "XX")
                    ? rawCountry
                    : "";
            request = {
                headers: req.headers,
                cookies: parseCookies(req.headers.cookie),
                // ufw only lets Cloudflare reach nginx, so this header is the
                // real client and cannot be forged from outside
                ip: String(
                    req.headers["cf-connecting-ip"] ??
                        req.socket.remoteAddress ??
                        "unknown",
                ),
                country,
                params: found.params,
                directUpload: found.directUpload,
                directRead: found.directRead,
                query: Object.fromEntries(url.searchParams),
                body:
                    method === "GET" || found.raw
                        ? {}
                        : await readJson(
                              req,
                              found.handler === "putThumbs"
                                  ? LIMITS.thumbsBody
                                  : found.handler === "diagnosticLog"
                                  ? LIMITS.diagBody
                                  : LIMITS.body,
                          ),
                raw:
                    found.raw &&
                    found.handler !== "tgxPart" &&
                    found.handler !== "ingest.putPart"
                        ? await readBytes(req, SHARE_LIMITS.chunkBytes)
                        : undefined,
                readBody:
                    found.handler === "tgxPart" ||
                    found.handler === "ingest.putPart"
                        ? () => {
                              if (diagLog)
                                  req.on("data", (chunk) => {
                                      inputBytes += chunk.length;
                                  });
                              return readBytes(req, 8 * 524288);
                          }
                        : undefined,
            };
            request.logClient = (ev) =>
                writeLog({
                    src: "client",
                    acct: accountId(api.pepper, request.diagAccount),
                    ev,
                });
            const result = await resolve(api, found.handler)(request, reply);
            if (res.headersSent) return;
            // the player route writes its own response, bytes as they come
            if (result instanceof PlayReply)
                return await result.run(res, req.method === "HEAD");
            if (result instanceof FileReply) {
                res.writeHead(200, {
                    "Content-Type": "application/octet-stream",
                    "Content-Length": String(result.size),
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                });
                if (req.method === "HEAD") return res.end();
                const stream = createReadStream(result.path);
                stream.on("error", () => res.destroy());
                stream.pipe(res);
                return;
            }
            if (Buffer.isBuffer(result)) {
                if (cookies.length) headers["Set-Cookie"] = cookies;
                headers["Content-Type"] =
                    found.handler === "tgxThumb"
                        ? "image/jpeg"
                        : "application/octet-stream";
                headers["Content-Length"] = String(result.length);
                res.writeHead(200, headers);
                return res.end(req.method === "HEAD" ? undefined : result);
            }
            send(200, result);
        } catch (error) {
            if (
                error instanceof HttpError &&
                typeof error.code === "string" &&
                /^[a-z][a-z0-9_]{1,39}$/.test(error.code)
            )
                errorCode = error.code;
            if (res.headersSent) {
                if (!(error instanceof HttpError))
                    writeLog({
                        src: "api",
                        lvl: "error",
                        ts: Date.now(),
                        req: id,
                        ...errorDetails(error),
                    });
                res.destroy();
                return;
            }
            if (error instanceof HttpError) {
                if (error.extra?.retryAfter)
                    headers["Retry-After"] = String(error.extra.retryAfter);
                if (error.extra?.contentRange)
                    headers["Content-Range"] = error.extra.contentRange;
                send(error.status, { error: error.code, ...error.extra });
            } else {
                writeLog({
                    src: "api",
                    lvl: "error",
                    ts: Date.now(),
                    req: id,
                    ...errorDetails(error),
                });
                send(500, { error: "internal" });
            }
        }
    });
}
