import { diag, swallow } from "./diag";
import { startThumbMigration, stopThumbMigration } from "./thumbMigrate";
import { createProxyClient } from "./proxyClient";
import { resetReadKey } from "./tgProxy";
import { clearIngestKey, ensureIngestKey } from "./ingestKey";
/**
 * The sign-in flow, from a local CloudGram account down to a live Telegram
 * connection:
 *
 *     signedOut ─login─► (DEK) ─► lease ─► connecting ─► ready
 *         ▲              locked ─unlock─┘        └─► link (no Telegram yet)
 *         └──────────── logout ◄──────────────────────────┘
 *
 * The local account sits in front of Telegram: its password opens the DEK,
 * the DEK opens the Telegram session stored on the VPS, and the lease makes
 * sure only one browser uses that session at a time.
 */
import { Api } from "telegram";

import { api, ApiError, describeError } from "./api";
import {
    createDek,
    decryptJson,
    deriveKeys,
    encryptJson,
    makeRecovery,
    newKdf,
    newQuickKey,
    normalizeRecoveryCode,
    quickSecrets,
    rewrapDek,
    unwrapDek,
} from "./crypto";
import { deleteQuickKeys, findQuickKeys, saveQuickKey } from "./quickKey";
import { withTimeout } from "./quickLoginError";
import {
    closeDrive,
    flush,
    getSnapshot,
    importLegacy,
    openDrive,
    refresh,
} from "./drive";
import { browserId, clearKey, loadKey, saveKey } from "./keystore";
import { clearTreeCache } from "./treeCache";
import { closeUploadLog, openUploadLog } from "./uploadLog";
import {
    clearLegacySession,
    getClient,
    hasClient,
    legacySession,
    newClient,
    onClientChange,
    sessionString,
    setClient,
    stopClient,
} from "./telegram";
import { setAuth } from "../redux/actions/authAction";
import { Store } from "../redux/store";

const SESSION_LABEL = "telegram-session";
const HEARTBEAT = 10_000;
// stop using Telegram well before the server's 45 s lease could lapse
const LEASE_GRACE = 35_000;
const HEARTBEAT_BUSY_LIMIT = 10_000;
const RECONNECT_INITIAL = 2_000;
const RECONNECT_MAX = 15_000;

let dek = null;
let account = null;
let heartbeat = null;
let stopBeat = null;
let leaseGrantedAt = 0;
let stopRecovery = null;
let quickClient = null;

let diagLease = false;
let lastConnection;
function connection(state, leaseOk = diagLease) {
    try {
        diagLease = leaseOk;
        const key = `${state}:${leaseOk}`;
        if (key === lastConnection) return;
        lastConnection = key;
        diag("conn.state", { state, leaseOk });
    } catch {
        // Diagnostics are optional.
    }
}
try {
    onClientChange((client) =>
        connection(client && client.connected !== false ? "ready" : "offline"),
    );
} catch {
    // Diagnostics are optional.
}
const set = (state) => {
    const result = Store.dispatch(setAuth(state));
    if (state.phase === "connecting" || state.phase === "ready")
        connection(state.phase);
    else if (["signedOut", "link", "error"].includes(state.phase))
        connection("offline", state.phase === "signedOut" ? false : diagLease);
    return result;
};

async function closeQuickClient() {
    const temporary = quickClient;
    quickClient = null;
    if (!temporary) return;
    try {
        await temporary.invoke(new Api.auth.LogOut());
    } catch {
        set({ notice: "Không thể đăng xuất phiên Telegram tạm." });
    } finally {
        await temporary.disconnect().catch(() => {});
    }
}

// ----- start-up ---------------------------------------------------------------------

export async function boot() {
    if (window.location.pathname === "/rescue") {
        // nothing is loaded or written: the page works with the stored key
        set({ phase: "rescue" });
        return;
    }
    if (window.location.pathname === "/setup") {
        set({ phase: "setup", setupToken: window.location.hash.slice(1) });
        return;
    }
    set({ phase: "loading" });
    try {
        account = await api.me();
        set({ quick: account.quick, via: account.via, admin: account.admin });
    } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
            set({ phase: "signedOut" });
        } else {
            set({ phase: "error", error: describeError(error) });
        }
        return;
    }
    const key = await loadKey(account.username);
    if (!key) {
        set({ phase: "locked", username: account.username });
        return;
    }
    await enter(key);
}

// ----- local account ------------------------------------------------------------------

export async function login(username, password, remember) {
    const { kdf } = await api.prelogin(username);
    const { loginKey, kek } = await deriveKeys(password, kdf);
    account = await api.login({ username, loginKey, remember });
    const key = await unwrapDek(kek, account.wrappedDek);
    await loginSuccess(key, remember);
}

async function loginSuccess(key, remember) {
    if (remember) await saveKey(account.username, key);
    else {
        await clearKey();
        await clearTreeCache(account?.username).catch(() => {});
    }
    const current = await api.me();
    account = current;
    set({ quick: current.quick, via: current.via, admin: current.admin });
    await enter(key);
}

export async function enableQuick(password) {
    if (!dek || !account) throw new Error("Vault is locked");
    const client = getClient();
    if (client.connected === false)
        throw new Error("Telegram is not connected");
    const current = await api.me();
    if (current.via === "quick") throw new ApiError(403, "password_required");
    const { kdf } = await api.prelogin(current.username);
    const { loginKey, kek } = await deriveKeys(password, kdf);
    const q = newQuickKey();
    const { proof, wrapKey } = await quickSecrets(q);
    const wrappedDek = await rewrapDek(kek, current.wrappedDek, wrapKey);
    const message = await saveQuickKey(client, current.username, q);
    try {
        await api.enableQuick({ loginKey, proof, wrappedDek });
    } catch (error) {
        try {
            await client.deleteMessages("me", [message.id], { revoke: true });
        } catch {
            error.quickRollbackFailed = true;
        }
        throw error;
    }
    account = { ...current, quick: true };
    set({ quick: true });
}

export async function disableQuick(password) {
    if (!dek || !account) throw new Error("Vault is locked");
    const current = await api.me();
    const { kdf } = await api.prelogin(current.username);
    const { loginKey } = await deriveKeys(password, kdf);
    await api.disableQuick({ loginKey });
    account = { ...current, quick: false };
    set({ quick: false });
    try {
        await deleteQuickKeys(getClient(), current.username);
        return { telegramDeleted: true };
    } catch {
        return { telegramDeleted: false };
    }
}

export async function quickLogin(
    client,
    { remember = false, username, onStep = () => {} } = {},
) {
    onStep("findQuickKeys");
    const keys = await withTimeout(
        "findQuickKeys",
        45000,
        findQuickKeys(client),
    );
    const key = keys.find(
        (item) => item.account === username?.trim().toLowerCase(),
    );
    if (!key) {
        const unreadable = keys.failures?.length;
        const error = new Error(
            unreadable
                ? keys.failures[0].detail
                : `quick_key_not_found searched=${
                      keys.stats?.searched ?? 0
                  } scanned=${keys.stats?.scanned ?? 0} nameMatched=${
                      keys.stats?.nameMatched ?? 0
                  } skippedFwd=${keys.stats?.skippedFwd ?? 0} fallback=${
                      keys.stats?.usedFallback ?? 0
                  }`,
        );
        error.code = unreadable
            ? "quick_key_unreadable"
            : "quick_key_not_found";
        error.step = "findQuickKeys";
        throw error;
    }
    const { proof, wrapKey } = await quickSecrets(key.q);
    onStep("api.quickLogin");
    const controller = new AbortController();
    let result;
    try {
        result = await withTimeout(
            "api.quickLogin",
            30000,
            api.quickLogin(
                { username: key.account, proof, remember },
                controller.signal,
            ),
        );
    } catch (error) {
        controller.abort();
        throw error;
    }
    try {
        if (!result.hasTelegram) {
            const error = new Error("quick_needs_password_link");
            error.code = "quick_needs_password_link";
            throw error;
        }
        onStep("openVault");
        const opened = await unwrapDek(wrapKey, result.wrappedDek);
        account = result;
        quickClient = client;
        onStep("enterTelegram");
        await loginSuccess(opened, remember);
    } catch (error) {
        quickClient = null;
        account = null;
        try {
            await withTimeout("logout", 5000, api.logout(browserId()));
        } catch {
            // The session may already be gone.
        }
        throw error;
    }
}

/** Signed in (cookie still valid) but the key was not remembered on this device. */
export async function unlock(password, remember) {
    if (account.via === "quick")
        return login(account.username, password, remember);
    const { kek } = await deriveKeys(password, account.kdf);
    let key;
    try {
        key = await unwrapDek(kek, account.wrappedDek);
    } catch {
        throw new Error("Sai mật khẩu.");
    }
    if (remember) await saveKey(account.username, key);
    await enter(key);
}

export async function setupInfo(token) {
    return api.setupInfo(token);
}

/**
 * `prepareSetup` makes the keys and the recovery code, so the code can be
 * shown and saved before `completeSetup` creates the account with them.
 */
export async function prepareSetup(password) {
    const kdf = newKdf();
    const { loginKey, kek } = await deriveKeys(password, kdf);
    const { dek: key, wrappedDek } = await createDek(kek);
    const { code, recovery } = await makeRecovery(kek, wrappedDek);
    return { code, key, body: { kdf, loginKey, wrappedDek, recovery } };
}

export async function completeSetup(token, prepared, remember) {
    const key = prepared.key;
    account = await api.setup({ token, ...prepared.body, remember });
    if (remember) await saveKey(account.username, key);
    window.history.replaceState(null, "", "/");
    await enter(key);
}

export async function changePassword(oldPassword, newPassword) {
    const current = await api.me();
    const oldKeys = await deriveKeys(oldPassword, current.kdf);
    let wrappedDek;
    const kdf = newKdf();
    const newKeys = await deriveKeys(newPassword, kdf);
    try {
        wrappedDek = await rewrapDek(
            oldKeys.kek,
            current.wrappedDek,
            newKeys.kek,
        );
    } catch {
        throw new Error("Mật khẩu hiện tại không đúng.");
    }
    await api.changePassword({
        loginKey: oldKeys.loginKey,
        newLoginKey: newKeys.loginKey,
        kdf,
        wrappedDek,
    });
    account = { ...current, kdf, wrappedDek, quick: false };
    set({ quick: false });
}

/**
 * Forgotten password: the recovery code opens the DEK, which is sealed under
 * the new password and a new code. Returns the new code (shown once) and a
 * function that goes on into the drive.
 */
export async function recover(username, typedCode, newPassword, remember) {
    const { kdf: codeKdf } = await api.recoveryInfo(username);
    const codeKeys = await deriveKeys(
        normalizeRecoveryCode(typedCode),
        codeKdf,
    );
    const { wrappedDek: codeWrapped } = await api.recoverStart({
        username,
        loginKey: codeKeys.loginKey,
    });
    const kdf = newKdf();
    const newKeys = await deriveKeys(newPassword, kdf);
    const wrappedDek = await rewrapDek(codeKeys.kek, codeWrapped, newKeys.kek);
    const { code, recovery } = await makeRecovery(newKeys.kek, wrappedDek);
    account = await api.recover({
        username,
        loginKey: codeKeys.loginKey,
        newLoginKey: newKeys.loginKey,
        kdf,
        wrappedDek,
        recovery,
        remember,
    });
    const key = await unwrapDek(newKeys.kek, wrappedDek);
    return {
        code,
        enter: async () => {
            if (remember) await saveKey(account.username, key);
            else {
                await clearKey();
                await clearTreeCache(account?.username).catch(() => {});
            }
            await enter(key);
        },
    };
}

/** A new recovery code for the signed-in account; the old one stops working. */
export async function newRecoveryCode(password) {
    const current = await api.me();
    const { loginKey, kek } = await deriveKeys(password, current.kdf);
    let made;
    try {
        made = await makeRecovery(kek, current.wrappedDek);
    } catch {
        throw new Error("Mật khẩu không đúng.");
    }
    await api.setRecovery({ loginKey, recovery: made.recovery });
    account = { ...current, hasRecovery: true };
    return made.code;
}

// Non-exportable CryptoKey used only for the encrypted protect journal and recovery index.
export function recoveryKey() {
    if (!dek) throw new Error("Vault is locked");
    return dek;
}

// Derive a domain-separated HMAC key without exporting the vault DEK.
export async function treeBackupCrypto() {
    if (!dek) throw new Error("Vault is locked");
    const key = dek;
    const material = await crypto.subtle.encrypt(
        {
            name: "AES-GCM",
            iv: new Uint8Array(12),
            additionalData: new TextEncoder().encode(
                "cloudgram-tree-backup-key",
            ),
        },
        key,
        new Uint8Array(32),
    );
    const hmac = await crypto.subtle.importKey(
        "raw",
        material,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    );
    const signature = await crypto.subtle.sign(
        "HMAC",
        hmac,
        new TextEncoder().encode("cloudgram-tree-backup-tag"),
    );
    return {
        tag: Array.from(new Uint8Array(signature).slice(0, 8), (b) =>
            b.toString(16).padStart(2, "0"),
        ).join(""),
        encrypt: (value) => encryptJson(key, value, "tree-backup"),
        decrypt: (value) => decryptJson(key, value, "tree-backup"),
    };
}

export const hasRecovery = () => Boolean(account?.hasRecovery);
export const accountName = () => account?.username ?? "";

export function logoutOthers() {
    return api.logoutOthers();
}

/**
 * Sign out of CloudGram on this device. The Telegram session stays in the
 * vault for the account's other devices; auth.LogOut would end it everywhere,
 * which is what unlinkTelegram() is for.
 */
export async function logout() {
    clearIngestKey();
    stopThumbMigration();
    // Invalidate in-memory uploads before any asynchronous logout work.
    resetReadKey();
    const logClosed = closeUploadLog().catch(console.error);
    try {
        // give a pending tree write a moment so it is not lost
        await Promise.race([
            flush({ force: true }),
            new Promise((r) => setTimeout(r, 4000)),
        ]);
    } catch {
        // signing out anyway; the user asked to
    }
    stopHeartbeat();
    stopLeaseRecovery();
    await stopClient();
    await closeQuickClient();
    try {
        await api.logout(browserId());
    } catch {
        // the cookie may be gone already
    }
    await clearKey();
    await clearTreeCache(account?.username).catch(() => {});
    closeDrive();
    await logClosed;
    dek = null;
    account = null;
    quickClient = null;
    set({
        phase: "signedOut",
        username: null,
        me: null,
        notice: null,
        quick: false,
        via: null,
        admin: false,
    });
}

// ----- after the DEK is open -------------------------------------------------------------

async function enter(key) {
    dek = key;
    ensureIngestKey(key);
    set({ phase: "connecting", username: account.username });
    try {
        await openDrive(dek, account.username);
        openUploadLog(account.username, dek);
        await migrateLegacyTree();
    } catch (error) {
        set({
            phase: "error",
            error: `Không tải được cây thư mục: ${describeError(error)}`,
        });
        return;
    }
    await acquireLease(false);
}

function stopLeaseRecovery() {
    if (typeof stopRecovery === "function") stopRecovery();
    stopRecovery = null;
}

async function resumeAfterLease() {
    connection("leaseOk", true);
    leaseGrantedAt = Date.now();
    startHeartbeat();
    await refresh().catch(swallow("account.leaseRefresh"));
    startThumbMigration();
    await connectTelegram();
}

function startLeasePoll(intervalMs) {
    stopLeaseRecovery();
    let active = true;
    const poll = setInterval(async () => {
        if (!active) return;
        try {
            const next = await api.lease(browserId(), false);
            if (!active) return;
            if (next.status === "granted") {
                stopLeaseRecovery();
                await resumeAfterLease();
            } else {
                set({ lease: next, notice: null });
            }
        } catch (error) {
            swallow("account.leasePoll")(error);
            // transient; the next tick tries again
        }
    }, intervalMs);
    stopRecovery = () => {
        active = false;
        clearInterval(poll);
    };
}

function startDisconnectedRecovery() {
    stopLeaseRecovery();
    let active = true;
    let inFlight = false;
    let delay = RECONNECT_INITIAL;
    let timer = null;

    const schedule = (ms) => {
        if (!active) return;
        clearTimeout(timer);
        timer = setTimeout(attempt, ms);
    };

    const attempt = async () => {
        if (!active || inFlight || !dek || !account) return;
        inFlight = true;
        clearTimeout(timer);
        timer = null;
        try {
            const next = await api.lease(browserId(), false);
            if (!active) return;
            if (next.status === "granted") {
                stopLeaseRecovery();
                await resumeAfterLease();
                return;
            }
            stopLeaseRecovery();
            set({ phase: "lease", lease: next, notice: null });
            startLeasePoll(next.status === "waiting" ? 2000 : 5000);
            return;
        } catch (error) {
            swallow("account.leasePoll")(error);
            if (!active) return;
            const waitMs = delay;
            delay = Math.min(delay * 2, RECONNECT_MAX);
            schedule(waitMs);
        } finally {
            inFlight = false;
        }
    };

    const triggerNow = () => {
        if (!active) return;
        delay = RECONNECT_INITIAL;
        void attempt();
    };
    const onVisible = () => {
        if (document.visibilityState === "visible") triggerNow();
    };
    const hasWindow = typeof window?.addEventListener === "function";
    const hasDocument = typeof document?.addEventListener === "function";
    if (hasWindow) window.addEventListener("online", triggerNow);
    if (hasDocument) document.addEventListener("visibilitychange", onVisible);
    stopRecovery = () => {
        active = false;
        clearTimeout(timer);
        timer = null;
        if (hasWindow) window.removeEventListener("online", triggerNow);
        if (hasDocument)
            document.removeEventListener("visibilitychange", onVisible);
    };
    schedule(RECONNECT_INITIAL);
}

export async function acquireLease(takeover) {
    stopLeaseRecovery();
    let res;
    try {
        res = await api.lease(browserId(), takeover);
    } catch (error) {
        if (
            !takeover &&
            error instanceof ApiError &&
            (error.code === "offline" || error.code === "timeout")
        ) {
            stopThumbMigration();
            connection("leaseLost", false);
            set({
                phase: "lease",
                lease: { status: "disconnected" },
                notice: "Mất kết nối tới máy chủ CloudGram.",
            });
            startDisconnectedRecovery();
            return;
        }
        await closeQuickClient();
        set({ phase: "error", error: describeError(error) });
        return;
    }
    if (res.status === "granted") {
        connection("leaseOk", true);
        leaseGrantedAt = Date.now();
        startHeartbeat();
        startThumbMigration();
        await connectTelegram();
        return;
    }
    stopThumbMigration();
    connection("leaseLost", false);
    set({ phase: "lease", lease: res, notice: null });
    // keep asking: a waiting takeover gets the lease as soon as the other
    // browser lets go, and a plain "busy" clears when it closes
    startLeasePoll(res.status === "waiting" ? 2000 : 5000);
}

function startHeartbeat() {
    stopHeartbeat();
    let active = true;
    let previous = Date.now();
    let busySince = 0;
    const beat = async () => {
        if (!active) return;
        // a call that hangs must not silence the grace check below
        if (busySince && Date.now() - busySince < HEARTBEAT_BUSY_LIMIT) return;
        busySince = Date.now();
        try {
            const now = Date.now();
            const gap = now - previous;
            previous = now;
            if (gap > 15000)
                diag("conn.heartbeatGap", {
                    ms: gap,
                    visibility: document.visibilityState,
                });
            try {
                const res = await api.lease(browserId(), false);
                if (!active) return;
                if (res.status === "granted") {
                    leaseGrantedAt = Date.now();
                    return;
                }
                // another browser asked to take over, or already holds it
                const reason = res.status === "revoked" ? "revoked" : "busy";
                await yieldTelegram(res.status === "revoked", {
                    reason,
                    lease: {
                        status: reason,
                        holder: res.holder,
                        since: res.since,
                    },
                    gapMs: gap,
                });
                return;
            } catch (error) {
                swallow("account.heartbeat")(error);
                if (!active) return;
                // fall through to the grace check
            }
            if (Date.now() - leaseGrantedAt > LEASE_GRACE) {
                // cannot prove we still hold it, so stop before someone else may
                await yieldTelegram(false, {
                    reason: "disconnected",
                    lease: { status: "disconnected" },
                    notice: "Mất kết nối tới máy chủ CloudGram.",
                    gapMs: gap,
                });
            }
        } finally {
            busySince = 0;
        }
    };
    // A minimized window slows page timers to one a minute, longer than the
    // 45 s lease, so the beat is paced by a worker instead.
    let ticker = null;
    try {
        const code = `let t;onmessage=(e)=>{clearInterval(t);if(e.data>0)t=setInterval(()=>postMessage(0),e.data)}`;
        const url = URL.createObjectURL(
            new Blob([code], { type: "text/javascript" }),
        );
        ticker = new Worker(url);
        URL.revokeObjectURL(url);
        ticker.onmessage = beat;
        ticker.onerror = () => {
            ticker?.terminate();
            ticker = null;
            heartbeat ??= setInterval(beat, HEARTBEAT);
        };
        ticker.postMessage(HEARTBEAT);
    } catch {
        ticker?.terminate();
        ticker = null;
        heartbeat = setInterval(beat, HEARTBEAT);
    }
    const visible = () => {
        if (document.visibilityState === "visible") void beat();
    };
    const hasDocument = typeof document?.addEventListener === "function";
    if (hasDocument) document.addEventListener("visibilitychange", visible);
    stopBeat = () => {
        active = false;
        ticker?.terminate();
        if (hasDocument)
            document.removeEventListener("visibilitychange", visible);
    };
}

function stopHeartbeat() {
    clearInterval(heartbeat);
    heartbeat = null;
    if (typeof stopBeat === "function") stopBeat();
    stopBeat = null;
}

async function yieldTelegram(
    release,
    { reason, lease, notice, gapMs = 0 } = {},
) {
    diag("conn.leaseYield", {
        reason: reason ?? "busy",
        gapMs: Math.max(0, Math.round(gapMs)),
    });
    stopThumbMigration();
    connection("leaseLost", false);
    stopHeartbeat();
    stopLeaseRecovery();
    await stopClient();
    if (release) {
        try {
            await api.release(browserId());
        } catch {
            // the lease runs out on its own
        }
    }
    const disconnected = reason === "disconnected";
    set({
        phase: "lease",
        lease: lease ?? { status: reason ?? "yielded" },
        notice:
            notice ??
            (disconnected
                ? "Mất kết nối tới máy chủ CloudGram."
                : "CloudGram đang được dùng trên thiết bị khác."),
    });
    if (disconnected) startDisconnectedRecovery();
}

async function connectTelegram() {
    set({ phase: "connecting", notice: null });
    if (!account.admin) {
        setClient(createProxyClient());
        set({ phase: "ready", me: null });
        return;
    }
    try {
        const { session } = await api.getSession();
        if (!session) {
            await closeQuickClient();
            set({ phase: "link", hasLegacy: Boolean(await legacySession()) });
            return;
        }
        const { session: text } = await decryptJson(
            dek,
            session,
            SESSION_LABEL,
        );
        const client = newClient(text);
        await client.connect();
        if (!(await client.isUserAuthorized())) {
            await closeQuickClient();
            await client.destroy().catch(() => {});
            set({
                phase: "link",
                hasLegacy: false,
                notice: "Phiên Telegram đã bị thu hồi. Đăng nhập Telegram lại để tiếp tục.",
            });
            return;
        }
        setClient(client);
        set({ phase: "ready", me: await describeMe(client) });
        await closeQuickClient();
    } catch (error) {
        console.log(error);
        set({
            phase: "error",
            error: `Không kết nối được Telegram: ${describeError(error)}`,
        });
    }
}

async function describeMe(client) {
    try {
        const me = await client.getMe();
        return {
            name:
                [me.firstName, me.lastName].filter(Boolean).join(" ") ||
                me.username ||
                "Telegram",
            username: me.username ?? null,
            phone: me.phone ?? null,
            // decides how big a file Telegram takes (utils/uploadLimit.js)
            premium: Boolean(me.premium),
        };
    } catch {
        return { name: "Telegram" };
    }
}

// ----- Telegram link -------------------------------------------------------------------

export async function getTelegramMode(client) {
    if (account && !account.admin) return "private";
    const { session } = await api.getSession();
    if (!session) return null;
    const saved = await decryptJson(dek, session, SESSION_LABEL);
    return saved.session && (!client || sessionString(client) === saved.session)
        ? saved.telegramMode ?? "private"
        : null;
}

async function saveTelegramSession(client, telegramMode) {
    const blob = await encryptJson(
        dek,
        { session: sessionString(client), telegramMode },
        SESSION_LABEL,
    );
    await api.putSession(blob, browserId());
}

export async function saveSharedSession(client) {
    await saveTelegramSession(client, "shared");
}

/** Seal a logged-in client's session into the vault and make it the app's client. */
export async function adoptTelegram(client, telegramMode = "private") {
    await saveTelegramSession(client, telegramMode);
    clearLegacySession();
    setClient(client);
    set({ phase: "ready", notice: null, me: await describeMe(client) });
}

/** Move the plain-text session the old build left in localStorage into the vault. */
export async function adoptLegacySession() {
    const text = await legacySession();
    if (!text) throw new Error("Không còn phiên cũ trên máy này.");
    const client = newClient(text);
    await client.connect();
    if (!(await client.isUserAuthorized())) {
        await client.destroy().catch(() => {});
        clearLegacySession();
        set({ hasLegacy: false });
        throw new Error(
            "Phiên cũ đã hết hiệu lực, hãy đăng nhập Telegram bằng số điện thoại.",
        );
    }
    await adoptTelegram(client);
}

/** End the Telegram session for good, on every device, and forget it. */
export async function unlinkTelegram() {
    if (account?.via === "quick") throw new ApiError(403, "password_required");
    if (hasClient()) {
        try {
            await getClient().invoke(new Api.auth.LogOut());
        } catch (error) {
            console.log(error);
        }
    }
    await stopClient();
    await api.deleteSession();
    set({ phase: "link", hasLegacy: false, me: null });
}

export function retry() {
    if (dek && account) return acquireLease(false);
    return boot();
}

// ----- old per-device data -------------------------------------------------------------------

/**
 * Fold the old IndexedDB tree ("CloudGram" v1, store "file") into the vault.
 * Nothing is deleted from it: it is the only copy until the vault has it, and
 * it costs nothing to keep around as a backup.
 */
async function migrateLegacyTree() {
    const flag = `cloudgram.legacyImported.${account.username}`;
    try {
        if (localStorage.getItem(flag)) return;
    } catch {
        return;
    }
    const legacy = await readLegacyTree();
    if (legacy.length && importLegacy(legacy)) {
        await flush();
    }
    if (!getSnapshot().dirty) localStorage.setItem(flag, String(Date.now()));
}

function readLegacyTree() {
    return new Promise((resolve) => {
        let req;
        try {
            req = indexedDB.open("CloudGram");
        } catch {
            resolve([]);
            return;
        }
        // a fresh profile has no such database; do not leave an empty one
        req.onupgradeneeded = () => req.transaction.abort();
        req.onerror = () => resolve([]);
        req.onsuccess = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains("file")) {
                db.close();
                resolve([]);
                return;
            }
            const all = db
                .transaction("file", "readonly")
                .objectStore("file")
                .getAll();
            all.onsuccess = () => {
                db.close();
                resolve(all.result ?? []);
            };
            all.onerror = () => {
                db.close();
                resolve([]);
            };
        };
    });
}
