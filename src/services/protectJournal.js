import { decryptJson, encryptJson } from "./crypto.js";

const DB = "cloudgram-protect-journal";
const STORE = "entries";
const LABEL = "protect-journal";

// The adapter stores encrypted rows and performs atomic compare-and-swap.
export function indexedDBJournalStore() {
    const open = () =>
        new Promise((resolve, reject) => {
            const request = indexedDB.open(DB, 1);
            request.onupgradeneeded = () =>
                request.result.createObjectStore(STORE);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    async function transaction(mode, work) {
        const db = await open();
        try {
            return await new Promise((resolve, reject) => {
                const tx = db.transaction(STORE, mode);
                let result;
                work(tx.objectStore(STORE), (value) => {
                    result = value;
                });
                tx.oncomplete = () => resolve(result);
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error);
            });
        } finally {
            db.close();
        }
    }
    return {
        get: (owner, id) =>
            transaction("readonly", (store, done) => {
                const req = store.get([owner, id]);
                req.onsuccess = () => done(req.result);
            }),
        list: () =>
            transaction("readonly", (store, done) => {
                const req = store.getAll();
                req.onsuccess = () => done(req.result);
            }),
        compareAndSet: (owner, id, expected, row) =>
            transaction("readwrite", (store, done) => {
                const req = store.get([owner, id]);
                req.onsuccess = () => {
                    if ((req.result?.revision ?? null) !== expected)
                        return done(false);
                    store.put(row, [owner, id]);
                    done(true);
                };
            }),
    };
}

/** Create a journal bound to one account and its vault key. */
export function createProtectJournal({
    owner,
    key,
    store = indexedDBJournalStore(),
}) {
    if (!owner || !key) throw new Error("Journal requires owner and vault key");
    async function read(id) {
        const row = await store.get(owner, id);
        if (!row || row.username !== owner) return null;
        return { row, job: await decryptJson(key, row.blob, LABEL) };
    }
    async function update(id, change) {
        for (;;) {
            const current = await read(id);
            const job = change(current?.job ?? null);
            const revision = (current?.row.revision ?? 0) + 1;
            const blob = await encryptJson(key, job, LABEL);
            if (
                await store.compareAndSet(
                    owner,
                    id,
                    current?.row.revision ?? null,
                    { username: owner, revision, blob },
                )
            )
                return job;
        }
    }
    const started = (job) => {
        if (!job || job.state !== "started")
            throw new Error("Job is not started");
        return job;
    };
    async function all() {
        const rows = await store.list();
        const jobs = [];
        for (const row of rows) {
            if (row.username === owner)
                jobs.push(await decryptJson(key, row.blob, LABEL));
        }
        return jobs;
    }
    return {
        startJob: async ({
            jobId,
            fileId,
            kind,
            uuid,
            k,
            m,
            plannedShards,
        }) => {
            if (
                !jobId ||
                !["protect", "recover"].includes(kind) ||
                !Array.isArray(plannedShards)
            )
                throw new Error("Invalid job");
            return update(jobId, (job) => {
                if (job) throw new Error("Job already exists");
                return {
                    jobId,
                    fileId,
                    kind,
                    uuid,
                    k,
                    m,
                    plannedShards,
                    sent: [],
                    state: "started",
                };
            });
        },
        markSent: (id, sent) =>
            update(id, (job) => {
                started(job);
                if (
                    !Number.isInteger(sent.ordinal) ||
                    sent.ordinal < 0 ||
                    !["parity", "data", "index"].includes(sent.kind) ||
                    !Number.isInteger(sent.id) ||
                    sent.id <= 0
                )
                    throw new Error("Invalid sent message");
                const previous = job.sent.find(
                    (item) =>
                        item.ordinal === sent.ordinal &&
                        item.kind === sent.kind,
                );
                if (previous) {
                    if (
                        ["id", "size", "partsHash", "alg"].some(
                            (field) => previous[field] !== sent[field],
                        )
                    )
                        throw new Error("Conflicting sent message");
                    return job;
                }
                return { ...job, sent: [...job.sent, { ...sent }] };
            }),
        markIndexSent: (id, index) =>
            update(id, (job) => {
                started(job);
                if (!Number.isInteger(index.id) || index.id <= 0)
                    throw new Error("Invalid index message");
                if (
                    job.indexId &&
                    (job.indexId !== index.id || job.indexHash !== index.hash)
                )
                    throw new Error("Conflicting index message");
                return { ...job, indexId: index.id, indexHash: index.hash };
            }),
        markCommitted: (id, { recordUpdatedAt, swaps, startedParts, parity }) =>
            update(id, (job) => {
                started(job);
                if (
                    startedParts !== undefined &&
                    (!Array.isArray(startedParts) ||
                        !Array.from(startedParts).every(
                            (part) =>
                                part &&
                                typeof part === "object" &&
                                !Array.isArray(part) &&
                                Number.isInteger(part.id) &&
                                part.id > 0 &&
                                Number.isInteger(part.size) &&
                                part.size >= 0,
                        ))
                )
                    throw new Error("Invalid startedParts");
                return {
                    ...job,
                    recordUpdatedAt,
                    swaps,
                    startedParts,
                    ...(job.kind === "protect" ? { parity } : {}),
                    state: "committed-unconfirmed",
                };
            }),
        confirm: (id) =>
            update(id, (job) => {
                if (!job || job.state !== "committed-unconfirmed")
                    throw new Error("Job is not committed");
                return { ...job, state: "done" };
            }),
        abandon: (id) =>
            update(id, (job) => ({
                ...(job?.state === "committed-unconfirmed" ? job : started(job)),
                state: "abandoned",
            })),
        getJob: async (id) => (await read(id))?.job ?? null,
        listOpen: async () =>
            (await all()).filter((job) => job.state !== "done"),
        // Every consumer must filter through unreferencedOrphans before showing
        // or acting on these IDs. The app never deletes them automatically.
        listOrphans: async () => {
            const jobs = await all();
            const ids = (job) => [
                ...job.sent.map((item) => item.id),
                ...(job.indexId ? [job.indexId] : []),
            ];
            const committed = new Set(
                jobs
                    .filter((job) =>
                        ["committed-unconfirmed", "done"].includes(job.state),
                    )
                    .flatMap(ids),
            );
            return [
                ...new Set(
                    jobs
                        .filter((job) =>
                            ["started", "abandoned"].includes(job.state),
                        )
                        .flatMap(ids),
                ),
            ].filter((id) => !committed.has(id));
        },
    };
}
