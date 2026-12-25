/**
 * Dropbox import, server half: turn a shared link into a download URL.
 *
 * The browser does the importing itself, streaming the files straight from
 * Dropbox into Telegram. It cannot start that alone: www.dropbox.com answers a
 * shared link with a redirect that carries no CORS header, so a page cannot
 * follow it. The URL it redirects to, on *.dl.dropboxusercontent.com, does
 * allow any origin. So this asks Dropbox for the redirect and hands back where
 * it points; the bytes never pass through here.
 *
 * Only Dropbox shared links are fetched, and only redirects that stay on
 * Dropbox are followed, so this cannot be pointed at anything else.
 */
import { HttpError } from "./app.js";
import { Window } from "./shares.js";

const SHARED_PATH = /^\/(scl\/f[oi]|sh|s)\//;
const MAX_HOPS = 3;
const TIMEOUT_MS = 15_000;
const FOLDER_PATH = /^\/(?:scl\/fo|sh)\//;
const MAX_FILES = 10000;
const MAX_DEPTH = 20;
const MAX_CALLS = 300;
const LIST_MS = 60_000;

/** The link as Dropbox serves it for download, or null if it is not one. */
export function normalizeLink(value) {
    let url;
    try {
        url = new URL(String(value).trim());
    } catch {
        return null;
    }
    if (url.protocol !== "https:") return null;
    if (url.hostname !== "www.dropbox.com" && url.hostname !== "dropbox.com")
        return null;
    if (!SHARED_PATH.test(url.pathname)) return null;
    url.hostname = "www.dropbox.com";
    url.hash = "";
    url.searchParams.set("dl", "1");
    return url;
}

const isDownloadHost = (host) =>
    host === "dl.dropboxusercontent.com" ||
    host.endsWith(".dl.dropboxusercontent.com");

export class Dropbox {
    constructor({ authenticate, now, fetch = globalThis.fetch, key, secret }) {
        this.authenticate = authenticate;
        this.now = now;
        this.fetch = fetch;
        this.key = key;
        this.secret = secret;
        this.byUser = new Window(120, 15 * 60 * 1000);
        this.byPathUser = new Window(1000, 15 * 60 * 1000);
    }

    async api(method, body, timeout = TIMEOUT_MS) {
        if (!this.key || !this.secret) throw new HttpError(503, "dropbox_off");
        let reply;
        try {
            reply = await this.fetch(`https://api.dropboxapi.com/2/${method}`, {
                method: "POST",
                headers: {
                    Authorization: `Basic ${Buffer.from(
                        `${this.key}:${this.secret}`,
                    ).toString("base64")}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(timeout),
            });
        } catch {
            throw new HttpError(502, "dropbox_unreachable");
        }
        if (reply.status === 429) throw new HttpError(429, "dropbox_busy");
        if ([400, 401, 403].includes(reply.status))
            throw new HttpError(502, "dropbox_misconfigured");
        if (reply.status === 409) {
            let error;
            try {
                error = await reply.json();
            } catch {
                throw new HttpError(502, "dropbox_unreachable");
            }
            throw new HttpError(
                error?.error_summary?.includes("not_found") ? 404 : 422,
                error?.error_summary?.includes("not_found")
                    ? "dropbox_not_found"
                    : "dropbox_unavailable",
            );
        }
        if (reply.status < 200 || reply.status >= 300)
            throw new HttpError(502, "dropbox_unreachable");
        try {
            return await reply.json();
        } catch {
            throw new HttpError(502, "dropbox_unreachable");
        }
    }

    async list(req, res) {
        const { user } = await this.authenticate(req, res);
        this.byUser.take(user.username, this.now());
        const url = normalizeLink(req.body.url);
        if (!url || !FOLDER_PATH.test(url.pathname))
            throw new HttpError(400, "dropbox_bad_link");
        const start = this.now();
        let calls = 0;
        const files = [];
        const folders = [{ path: "", depth: 0 }];
        const tooBig = () => new HttpError(422, "dropbox_too_big");
        while (folders.length) {
            const folder = folders.pop();
            let cursor;
            do {
                const remaining = LIST_MS - (this.now() - start);
                if (remaining <= 0 || calls >= MAX_CALLS) throw tooBig();
                calls++;
                let page;
                try {
                    page = await this.api(
                        cursor
                            ? "files/list_folder/continue"
                            : "files/list_folder",
                        cursor
                            ? { cursor }
                            : {
                                  path: folder.path,
                                  shared_link: { url: url.href },
                              },
                        Math.min(TIMEOUT_MS, remaining),
                    );
                } catch (error) {
                    if (this.now() - start >= LIST_MS) throw tooBig();
                    throw error;
                }
                if (this.now() - start >= LIST_MS) throw tooBig();
                if (
                    !Array.isArray(page?.entries) ||
                    typeof page.has_more !== "boolean" ||
                    (page.has_more &&
                        (typeof page.cursor !== "string" || !page.cursor))
                )
                    throw new HttpError(502, "dropbox_unreachable");
                for (const entry of page.entries) {
                    if (entry.is_downloadable === false) continue;
                    const path = `${folder.path}/${entry.name}`;
                    if (entry[".tag"] === "folder") {
                        if (folder.depth >= MAX_DEPTH) throw tooBig();
                        folders.push({ path, depth: folder.depth + 1 });
                    } else if (entry[".tag"] === "file") {
                        files.push({ path: path.slice(1), size: entry.size });
                        if (files.length > MAX_FILES) throw tooBig();
                    }
                }
                cursor = page.has_more ? page.cursor : null;
            } while (cursor);
        }
        return { files };
    }

    async resolve(req, res) {
        const { user } = await this.authenticate(req, res);
        const hasPath = Object.hasOwn(req.body, "path");
        (hasPath ? this.byPathUser : this.byUser).take(
            user.username,
            this.now(),
        );
        let url = normalizeLink(req.body.url);
        if (!url) throw new HttpError(400, "dropbox_bad_link");
        if (hasPath) {
            const { path } = req.body;
            if (
                typeof path !== "string" ||
                path.length < 1 ||
                path.length > 4096 ||
                /[\\\x00-\x1f\x7f]/.test(path) ||
                path
                    .split("/")
                    .some((part) => !part || part === "." || part === "..")
            )
                throw new HttpError(400, "dropbox_bad_path");
            const folderPath = url.pathname;
            const metadata = await this.api(
                "sharing/get_shared_link_metadata",
                {
                    url: url.href,
                    path: `/${path}`,
                },
            );
            url = normalizeLink(metadata?.url);
            if (!url || url.pathname === folderPath)
                throw new HttpError(422, "dropbox_unavailable");
        }

        for (let hop = 0; hop < MAX_HOPS; hop += 1) {
            let reply;
            try {
                reply = await this.fetch(url, {
                    redirect: "manual",
                    signal: AbortSignal.timeout(TIMEOUT_MS),
                });
            } catch {
                throw new HttpError(502, "dropbox_unreachable");
            }
            // only the status and the Location matter
            reply.body?.cancel().catch(() => {});

            if (reply.status === 404 || reply.status === 410)
                throw new HttpError(404, "dropbox_not_found");
            if (reply.status === 429) throw new HttpError(429, "dropbox_busy");
            if (reply.status < 300 || reply.status >= 400)
                // a 200 here is an HTML page: a password prompt, a removed
                // link, or a folder too big to download as one ZIP
                throw new HttpError(422, "dropbox_unavailable");

            let next;
            try {
                next = new URL(reply.headers.get("location"), url);
            } catch {
                throw new HttpError(502, "dropbox_unavailable");
            }
            if (next.protocol === "https:" && isDownloadHost(next.hostname))
                return { url: next.href };
            // Dropbox sometimes rewrites an old link to its new form first
            const again = normalizeLink(next.href);
            if (!again) throw new HttpError(422, "dropbox_unavailable");
            url = again;
        }
        throw new HttpError(422, "dropbox_unavailable");
    }

    sweep() {
        this.byUser.sweep(this.now());
        this.byPathUser.sweep(this.now());
    }
}
