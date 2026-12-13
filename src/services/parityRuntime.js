import { validateParity } from "../utils/recoveryIds.js";

const SETTING = "cloudgram.parityLevel";
export function parityLevelOf(value) {
    if (value === 0 || value === "0") return 0;
    if (value === 2 || value === "2") return 2;
    return 1;
}
export const paritySettingKey = SETTING;

export function shouldAutoProtect({ record, level, available, quickVerifyOk }) {
    return Boolean(
        available &&
            quickVerifyOk &&
            level > 0 &&
            record?.type === "file" &&
            !record.deleted &&
            record.parts?.length >= 2 &&
            !validateParity(record.parity).ok,
    );
}

export function createSerialQueue() {
    let tail = Promise.resolve();
    return (job) => {
        const result = tail.then(job);
        tail = result.catch(() => {});
        return result;
    };
}

export function createParityRuntime(deps = {}) {
    const load =
        deps.load ??
        (async () => {
            const [
                features,
                telegram,
                account,
                drive,
                store,
                worker,
                sink,
                journal,
                commit,
                engine,
                recovery,
            ] = await Promise.all([
                import("../config/features.js"),
                import("./telegram.js"),
                import("./account.js"),
                import("./drive.js"),
                import("./telegramDocumentStore.js"),
                import("./parityWorker.js"),
                import("./opfsSink.js"),
                import("./protectJournal.js"),
                import("./parityCommit.js"),
                import("./protectFile.js"),
                import("./recoverFile.js"),
            ]);
            return {
                features,
                telegram,
                account,
                drive,
                ...store,
                ...worker,
                ...sink,
                ...journal,
                ...commit,
                ...engine,
                ...recovery,
            };
        });
    const setting =
        deps.setting ??
        (() => {
            try {
                return globalThis.localStorage?.getItem(SETTING);
            } catch {
                return null;
            }
        });
    const hasOpfs =
        deps.hasOpfs ??
        (() =>
            Boolean(
                globalThis.navigator?.storage?.getDirectory &&
                    globalThis.navigator?.storage?.estimate &&
                    globalThis.navigator?.locks?.request,
            ));
    async function available(d) {
        if (!d.features.SLICE_INTEGRITY || !d.features.PARITY || !hasOpfs())
            return false;
        try {
            return Boolean(d.telegram.getClient());
        } catch {
            return false;
        }
    }
    async function assemble(d) {
        const client = d.telegram.getClient();
        const owner = d.account.accountName();
        const key = d.account.recoveryKey();
        const check = () => {
            if (
                d.account.accountName() !== owner ||
                d.account.recoveryKey() !== key ||
                d.telegram.getClient() !== client
            )
                throw new Error("Account session changed");
        };
        const getSnapshot = () => {
            check();
            return d.drive.getSnapshot();
        };
        const getRecord = (id) => {
            check();
            return d.drive.getRecord(id);
        };
        const update = (...args) => {
            check();
            return d.drive.update(...args);
        };
        const commit = d.createParityCommit({ getSnapshot, getRecord, update });
        const journal = d.createProtectJournal({ owner, key });
        return { client, key, getSnapshot, getRecord, update, commit, journal };
    }
    async function runRecovery(
        recordId,
        { signal, onProgress } = {},
        scanOnly,
    ) {
        const d = await load();
        if (!(await available(d)) || signal?.aborted) return;
        const common = await assemble(d);
        const coder = d.createParityCoder();
        try {
            const sink = d.createOpfsSink();
            const result = await d.recoverFile({
                ...common,
                recordId,
                store: d.createTelegramDocumentStore({ client: common.client }),
                coder,
                openSink: sink.open,
                estimateFreeBytes: sink.estimateFreeBytes,
                signal,
                onProgress,
                scanOnly,
            });
            if (!scanOnly && result?.swaps?.some((s) => s.kind === "data" && s.ordinal === 0)) {
                try {
                    const record = common.getRecord(recordId);
                    if (record && !record.enc && !record.parts?.some((p) => p.enc) &&
                        !record.thumbRef && !record.thumbData && !record.thumbnailBlob) {
                        Promise.resolve().then(async () => {
                            const regenerate = deps.regenerateThumbnail ??
                                (await import("./thumbnailOverride.js")).regenerateThumbnail;
                            return regenerate(record);
                        }).catch(() => {});
                    }
                } catch { /* recovery has already finished */ }
            }
            return result;
        } finally {
            coder.terminate();
        }
    }
    return {
        async isAvailable() {
            return available(await load());
        },
        async protect(recordId, { signal, onProgress, m } = {}) {
            const level =
                m === undefined ? parityLevelOf(setting()) : parityLevelOf(m);
            if (!level || signal?.aborted) return;
            const d = await load();
            if (!(await available(d)) || signal?.aborted) return;
            const common = await assemble(d);
            const coder = d.createParityCoder();
            try {
                const sink = d.createOpfsSink();
                return await d.protectFile({
                    ...common,
                    recordId,
                    store: d.createTelegramDocumentStore({
                        client: common.client,
                    }),
                    coder,
                    openSink: sink.open,
                    estimateFreeBytes: sink.estimateFreeBytes,
                    m: level,
                    signal,
                    onProgress,
                });
            } finally {
                coder.terminate();
            }
        },
        scan(recordId, options) {
            return runRecovery(recordId, options, true);
        },
        recover(recordId, options) {
            return runRecovery(recordId, options, false);
        },
        async reconcile() {
            const d = await load();
            if (!(await available(d))) return;
            const { journal, getSnapshot, commit } = await assemble(d);
            const args = { journal, getSnapshot, commit };
            const results = [];
            for (const reconcile of [
                d.reconcileProtectJobs,
                d.reconcileRecoverJobs,
            ]) {
                try {
                    results.push({
                        status: "fulfilled",
                        value: await reconcile(args),
                    });
                } catch (reason) {
                    results.push({ status: "rejected", reason });
                }
            }
            if (results.some((result) => result.status === "rejected")) {
                const error = new Error("reconcile failed");
                error.results = results;
                throw error;
            }
            return results;
        },
    };
}
