/**
 * Video streaming, service worker half (the page half is
 * src/services/stream.js).
 *
 * A <video> pointed at /stream/<file_id>/<name> asks for byte ranges as it
 * plays and seeks. Telegram is only reachable from the page (GramJS lives
 * there), so each range is passed to the tab that asked, which fetches the
 * parts from Telegram and hands the bytes back. Answers are short (a part or
 * two); the player asks again for what follows, the way it would of any
 * server that sends partial content.
 *
 * Nothing else goes through here: every other request is left to the network.
 */
const PREFIX = "/stream/";
const SHARE_PREFIX = "/share-stream/";
const STREAM_GUARD =
    new URL(self.location.href).searchParams.get("streamGuard") !== "0";
// a range the page has not answered by then is reported as failed, so the
// player can say so instead of spinning
const ANSWER_TIMEOUT = 60000;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
    event.waitUntil(self.clients.claim()),
);

// a page loaded with a hard reload is not controlled until it is claimed
self.addEventListener("message", (event) => {
    if (event.data?.type === "cloudgram-claim")
        event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin) return;
    if (
        !url.pathname.startsWith(PREFIX) &&
        !url.pathname.startsWith(SHARE_PREFIX)
    )
        return;
    if (
        STREAM_GUARD &&
        (event.request.method !== "GET" ||
            !["audio", "video"].includes(event.request.destination) ||
            !event.clientId)
    ) {
        event.respondWith(new Response("Forbidden", { status: 403 }));
        return;
    }
    event.respondWith(serve(event, url));
});

function parseRange(header) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(header ?? "");
    if (!match) return { start: 0, end: null };
    return {
        start: Number(match[1]),
        end: match[2] === "" ? null : Number(match[2]),
    };
}

function ask(client, message, type = "cloudgram-stream") {
    return new Promise((resolve) => {
        const channel = new MessageChannel();
        const timer = setTimeout(
            () => resolve({ error: "timeout" }),
            ANSWER_TIMEOUT,
        );
        channel.port1.onmessage = (event) => {
            clearTimeout(timer);
            resolve(event.data);
        };
        client.postMessage({ type, ...message }, [channel.port2]);
    });
}

async function serve(event, url) {
    const isShare = url.pathname.startsWith(SHARE_PREFIX);
    const { start, end } = parseRange(event.request.headers.get("range"));
    const own = event.clientId && (await self.clients.get(event.clientId));
    const clients = own
        ? [own]
        : STREAM_GUARD
        ? []
        : await self.clients.matchAll({ type: "window" });
    let reply = { error: "no page" };
    if (isShare) {
        const shareId = decodeURIComponent(
            url.pathname.slice(SHARE_PREFIX.length).split("/")[0] ?? "",
        );
        for (const client of clients) {
            reply = await ask(
                client,
                { shareId, start, end },
                "cloudgram-share-stream",
            );
            if (!reply.error) break;
        }
    } else {
        const fileId = Number(url.pathname.slice(PREFIX.length).split("/")[0]);
        // without the asking tab (rare), any tab that holds Telegram may answer
        for (const client of clients) {
            reply = await ask(client, {
                fileId,
                start,
                end,
                // frames drawn for a storyboard: no fetching ahead
                quiet: url.searchParams.has("quiet"),
            });
            if (!reply.error) break;
        }
    }
    if (reply.error === "range") {
        return new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${reply.size}` },
        });
    }
    if (reply.error) {
        return new Response(reply.error, {
            status: reply.error === "missing" ? 404 : 503,
        });
    }
    const last = reply.start + reply.bytes.byteLength - 1;
    return new Response(reply.bytes, {
        status: 206,
        headers: {
            "Content-Type": STREAM_GUARD
                ? /^(audio|video)\/[a-z0-9.+-]+$/i.test(reply.type)
                    ? reply.type
                    : "application/octet-stream"
                : reply.type,
            ...(STREAM_GUARD
                ? {
                      "Content-Security-Policy": "default-src 'none'; sandbox",
                      "X-Content-Type-Options": "nosniff",
                  }
                : {}),
            "Content-Length": String(reply.bytes.byteLength),
            "Content-Range": `bytes ${reply.start}-${last}/${reply.size}`,
            "Accept-Ranges": "bytes",
            "Cache-Control": "no-store",
        },
    });
}
