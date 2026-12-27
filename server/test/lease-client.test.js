import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { sanitizeDiag } from "../diagSchema.js";

async function loadModule(relativePath, globals, exportsList) {
    const source = (
        await readFile(new URL(relativePath, import.meta.url), "utf8")
    )
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport default /g, "const __default = ")
        .replace(/\bexport (?=(?:async )?function |const |let |class )/g, "");
    const context = vm.createContext({
        console,
        Promise,
        Error,
        TypeError,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Date,
        AbortSignal,
        ...globals,
    });
    return vm.runInContext(
        `${source}\n;({${exportsList.join(", ")}})`,
        context,
    );
}

function createHarness(apiOverrides = {}) {
    let now = 1_000_000;
    let nextTimer = 0;
    const intervals = new Map();
    const timeouts = new Map();
    const winListeners = new Map();
    const docListeners = new Map();
    const diagEvents = [];
    const authHistory = [];
    let authState = { phase: "loading", lease: null, notice: null };
    let stopClientCalls = 0;
    let refreshCalls = 0;
    let releaseCalls = 0;

    const current = {
        username: "alice",
        kdf: {},
        wrappedDek: {},
        via: "password",
        admin: false,
    };

    const api = {
        me: async () => current,
        prelogin: async () => ({ kdf: {} }),
        login: async () => current,
        logout: async () => ({ ok: true }),
        lease: async () => ({ status: "granted", ttl: 45_000 }),
        release: async () => {
            releaseCalls += 1;
            return { ok: true };
        },
        ...apiOverrides,
    };

    class ApiError extends Error {
        constructor(status, code, body) {
            super(code);
            this.status = status;
            this.code = code;
            this.body = body;
        }
    }

    const addListener = (map, event, fn) => {
        if (!map.has(event)) map.set(event, new Set());
        map.get(event).add(fn);
    };
    const removeListener = (map, event, fn) => {
        map.get(event)?.delete(fn);
    };
    const emit = (map, event) => {
        for (const fn of [...(map.get(event) ?? [])]) fn();
    };

    const globals = {
        api,
        ApiError,
        describeError: (e) => e?.message ?? String(e),
        diag: (evt, fields) => diagEvents.push({ evt, ...fields }),
        swallow: () => () => undefined,
        Store: {
            dispatch(action) {
                authState = { ...authState, ...action };
                authHistory.push({ ...authState });
                return action;
            },
        },
        setAuth: (state) => state,
        deriveKeys: async () => ({ loginKey: "key", kek: {} }),
        unwrapDek: async () => ({}),
        clearKey: async () => {},
        saveKey: async () => {},
        clearTreeCache: async () => {},
        openDrive: async () => {},
        closeDrive: () => {},
        flush: async () => {},
        refresh: async () => {
            refreshCalls += 1;
        },
        startThumbMigration: () => {},
        stopThumbMigration: () => {},
        openUploadLog: () => {},
        closeUploadLog: async () => {},
        createProxyClient: () => ({ connected: true }),
        resetReadKey: () => {},
        setClient: () => {},
        stopClient: async () => {
            stopClientCalls += 1;
        },
        onClientChange: () => {},
        getSnapshot: () => ({ dirty: false }),
        localStorage: { getItem: () => "done" },
        browserId: () => "browser-aaaaaaaaaaaa",
        Date: { now: () => now },
        setInterval: (fn, ms) => {
            const id = ++nextTimer;
            intervals.set(id, { fn, ms });
            return id;
        },
        clearInterval: (id) => intervals.delete(id),
        setTimeout: (fn, ms) => {
            const id = ++nextTimer;
            timeouts.set(id, { fn, ms });
            return id;
        },
        clearTimeout: (id) => timeouts.delete(id),
        window: {
            location: { pathname: "/" },
            addEventListener: (e, fn) => addListener(winListeners, e, fn),
            removeEventListener: (e, fn) => removeListener(winListeners, e, fn),
        },
        document: {
            visibilityState: "visible",
            addEventListener: (e, fn) => addListener(docListeners, e, fn),
            removeEventListener: (e, fn) => removeListener(docListeners, e, fn),
        },
    };

    return {
        globals,
        get state() {
            return authState;
        },
        authHistory,
        diagEvents,
        intervals,
        timeouts,
        winListeners,
        docListeners,
        get stopClientCalls() {
            return stopClientCalls;
        },
        get refreshCalls() {
            return refreshCalls;
        },
        get releaseCalls() {
            return releaseCalls;
        },
        advanceTime(ms) {
            now += ms;
        },
        async tickHeartbeat() {
            for (const entry of [...intervals.values()]) await entry.fn();
        },
        async runTimeouts() {
            const due = [...timeouts.entries()];
            timeouts.clear();
            for (const [, entry] of due) await entry.fn();
        },
        fireOnline() {
            emit(winListeners, "online");
        },
    };
}

test("api.lease attaches an AbortSignal and maps TimeoutError to timeout", async () => {
    let seenSignal = null;
    const { api, ApiError } = await loadModule(
        "../../src/services/api.js",
        {
            fetch: async (_url, init) => {
                seenSignal = init.signal;
                const err = new Error("timed out");
                err.name = "TimeoutError";
                throw err;
            },
        },
        ["api", "ApiError"],
    );
    await assert.rejects(
        api.lease("browser-aaaaaaaaaaaa", false),
        (err) => err instanceof ApiError && err.code === "timeout",
    );
    assert.ok(seenSignal instanceof AbortSignal);
});

test("heartbeat failure past LEASE_GRACE enters disconnected and auto-recovers on online", async () => {
    let mode = "granted";
    const leaseCalls = [];
    const h = createHarness({
        lease: async (browserId, takeover) => {
            leaseCalls.push({ browserId, takeover, mode });
            if (mode === "fail") throw new h.globals.ApiError(0, "offline");
            return { status: "granted", ttl: 45_000 };
        },
    });
    const account = await loadModule(
        "../../src/services/account.js",
        h.globals,
        ["login", "logout"],
    );

    await account.login("alice", "password", false);
    assert.equal(h.state.phase, "ready");

    // Transient failure within 35s grace must NOT drop the session
    mode = "fail";
    h.advanceTime(25_000);
    await h.tickHeartbeat();
    assert.equal(h.state.phase, "ready");
    assert.equal(h.stopClientCalls, 0);

    // Failure past 35s grace yields as disconnected (not "another device")
    h.advanceTime(12_000);
    await h.tickHeartbeat();
    assert.equal(h.state.phase, "lease");
    assert.equal(h.state.lease?.status, "disconnected");
    assert.equal(h.state.notice, "Mất kết nối tới máy chủ CloudGram.");
    assert.equal(h.stopClientCalls, 1);
    assert.equal(h.releaseCalls, 0);

    const yieldEvt = h.diagEvents.find((e) => e.evt === "conn.leaseYield");
    assert.ok(yieldEvt);
    assert.equal(yieldEvt.reason, "disconnected");
    assert.equal(sanitizeDiag(yieldEvt).dropped, 0);

    // Network comes back: online event triggers silent auto-recovery without takeover
    mode = "granted";
    h.fireOnline();
    await new Promise((r) => setImmediate(r));
    assert.equal(h.state.phase, "ready");
    assert.equal(h.refreshCalls, 1);
    assert.ok(leaseCalls.every((c) => c.takeover === false));
});

test("disconnected auto-recovery switches to busy if another browser took over", async () => {
    let mode = "granted";
    const h = createHarness({
        lease: async () => {
            if (mode === "fail") throw new h.globals.ApiError(0, "timeout");
            if (mode === "busy") {
                return {
                    status: "busy",
                    holder: "Mozilla/5.0 Edg/131 Windows",
                    since: 123456,
                };
            }
            return { status: "granted", ttl: 45_000 };
        },
    });
    const account = await loadModule(
        "../../src/services/account.js",
        h.globals,
        ["login", "logout"],
    );

    await account.login("alice", "password", false);
    mode = "fail";
    h.advanceTime(36_000);
    await h.tickHeartbeat();
    assert.equal(h.state.lease?.status, "disconnected");

    // Another device took over while offline; timer retry transitions cleanly to busy
    mode = "busy";
    await h.runTimeouts();
    assert.equal(h.state.phase, "lease");
    assert.equal(h.state.lease?.status, "busy");
    assert.equal(h.state.lease?.holder, "Mozilla/5.0 Edg/131 Windows");
    assert.equal(h.state.lease?.since, 123456);
});

test("revoked heartbeat preserves holder metadata, releases lease, and does not auto-recover", async () => {
    let mode = "granted";
    const h = createHarness({
        lease: async () => {
            if (mode === "revoked") {
                return {
                    status: "revoked",
                    holder: "Mozilla/5.0 Firefox/133 Linux",
                    since: 987654,
                };
            }
            return { status: "granted", ttl: 45_000 };
        },
    });
    const account = await loadModule(
        "../../src/services/account.js",
        h.globals,
        ["login", "logout"],
    );

    await account.login("alice", "password", false);
    mode = "revoked";
    h.advanceTime(10_000);
    await h.tickHeartbeat();

    assert.equal(h.state.phase, "lease");
    assert.equal(h.state.lease?.status, "revoked");
    assert.equal(h.state.lease?.holder, "Mozilla/5.0 Firefox/133 Linux");
    assert.equal(h.state.lease?.since, 987654);
    assert.equal(h.releaseCalls, 1);
    assert.equal(h.timeouts.size, 0);
    assert.equal(h.winListeners.get("online")?.size ?? 0, 0);

    const yieldEvt = h.diagEvents.find((e) => e.evt === "conn.leaseYield");
    assert.equal(yieldEvt?.reason, "revoked");
    assert.equal(sanitizeDiag(yieldEvt).dropped, 0);
});

test("logout cancels disconnected auto-recovery listeners and timers", async () => {
    let mode = "granted";
    let callsAfterLogout = 0;
    let loggedOut = false;
    const h = createHarness({
        lease: async () => {
            if (loggedOut) callsAfterLogout += 1;
            if (mode === "fail") throw new h.globals.ApiError(0, "offline");
            return { status: "granted", ttl: 45_000 };
        },
    });
    const account = await loadModule(
        "../../src/services/account.js",
        h.globals,
        ["login", "logout"],
    );

    await account.login("alice", "password", false);
    mode = "fail";
    h.advanceTime(36_000);
    await h.tickHeartbeat();
    assert.equal(h.timeouts.size, 1);
    assert.equal(h.winListeners.get("online")?.size, 1);

    await account.logout();
    loggedOut = true;
    mode = "granted";
    assert.equal(h.state.phase, "signedOut");
    assert.equal(h.winListeners.get("online")?.size ?? 0, 0);
    await h.runTimeouts();
    h.fireOnline();
    assert.equal(callsAfterLogout, 0);
});
