import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { File } from "node:buffer";
import vm from "node:vm";
import { planDropboxUpdate } from "../../src/utils/dropboxDiff.js";

async function setup(listed, initial = []) {
    const root = {
        id: "root",
        type: "folder",
        name: "Folder",
        dropbox: { link: "link" },
    };
    const records = [root, ...initial];
    const requests = [],
        uploads = [],
        waits = [],
        fileLogs = [];
    let clock = 1000;
    const source = (
        await readFile(
            new URL("../../src/services/dropboxImport.js", import.meta.url),
            "utf8",
        )
    )
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport /g, "");
    const snapshot = () => ({
        records,
        byId: new Map(records.map((r) => [r.id, r])),
    });
    const globals = {
        console,
        AbortController,
        Blob,
        File,
        planDropboxUpdate,
        Date: class extends Date {
            static now() {
                return clock;
            }
        },
        setTimeout: (fn, ms) => {
            waits.push(ms);
            clock += ms;
            const timer = setTimeout(fn, 0);
            if (globals.onWait) queueMicrotask(globals.onWait);
            return timer;
        },
        clearTimeout,
        useSyncExternalStore: () => {},
        uuid4: () => String(clock++),
        UPLOAD_OWNER: true,
        uploadScope: () => globals.scope,
        scope: {},
        onClientChange: (fn) => {
            globals.switchAccount = fn;
        },
        api: {
            listDropbox: async () => {
                requests.push("list");
                return { files: listed };
            },
            resolveDropboxFile: async (_link, path) => {
                requests.push(path);
                return { url: path };
            },
        },
        fetch: async (url) => {
            requests.push(`fetch:${url}`);
            return new Response(
                new Uint8Array(listed.find((f) => f.path === url).size),
            );
        },
        createFolder: (name, parent, extra) => {
            const r = { id: name, type: "folder", name, parent, ...extra };
            records.push(r);
            return r;
        },
        getSnapshot: snapshot,
        flush: async () => {},
        update: (id, changes) => {
            const index = records.findIndex((r) => r.id === id);
            records[index] = { ...records[index], ...changes };
            return records[index];
        },
        mergeDropbox: (r, data) => {
            r.dropbox = { ...r.dropbox, ...data };
        },
        isHidden: (byId, r) => {
            const seen = new Set();
            while (r && !seen.has(r.id)) {
                if (r.trashedAt) return true;
                seen.add(r.id);
                r = byId.get(r.parent);
            }
            return false;
        },
        findFolder: (rs, parent, name) =>
            rs.find(
                (r) =>
                    r.type === "folder" &&
                    r.parent === parent &&
                    r.name === name,
            ),
        enqueueUpload: (item) => {
            uploads.push(item);
            const existing = records.find((r) => r.id === item.recordId);
            if (existing) {
                fileLogs.push({ size: existing.size });
                existing.file_id = 1;
                existing.dropbox = item.dropbox;
            } else {
                records.push({
                    id: item.name,
                    type: "file",
                    name: item.name,
                    parent: item.parentID,
                    size: item.file.size,
                    file_id: 1,
                    dropbox: item.dropbox,
                });
            }
        },
        isQueued: () => false,
        uploadLimit: () => 100000,
        formatSize: String,
        dropEntry: () => {},
        logEntry: () => {},
        entryOf: () => undefined,
        describeError: (e) => e.message,
        ZipError: class extends Error {},
        ZipReader: class {},
    };
    const context = vm.createContext(globals);
    const module = vm.runInContext(
        `${source}\n;({startUpdate, cancelImport})`,
        context,
    );
    const done = async (job) => {
        while (job.status === "working" || job.status === "waiting")
            await new Promise((r) => setTimeout(r, 1));
    };
    return {
        ...module,
        done,
        records,
        requests,
        uploads,
        waits,
        fileLogs,
        globals,
        root,
    };
}

test("updates fetch only new files and subsequent updates fetch none", async () => {
    const files = ["a", "b", "c", "d", "e"].map((path) => ({ path, size: 2 }));
    const old = files.slice(0, 3).map(({ path, size }) => ({
        id: path,
        type: "file",
        name: path,
        parent: "root",
        size,
        file_id: 1,
    }));
    const h = await setup(files, old);
    let job = h.startUpdate("root");
    await h.done(job);
    assert.equal(job.status, "done");
    assert.equal(job.kept, 3);
    assert.equal(job.files, 2);
    assert.deepEqual(h.requests, ["list", "d", "fetch:d", "e", "fetch:e"]);
    h.requests.length = 0;
    job = h.startUpdate("root");
    await h.done(job);
    assert.equal(job.files, 0);
    assert.deepEqual(h.requests, ["list"]);
});

test("wrong link leaves metadata untouched", async () => {
    const h = await setup(
        [{ path: "new", size: 1 }],
        [
            {
                id: "old",
                type: "file",
                name: "old",
                parent: "root",
                file_id: 1,
                size: 1,
            },
        ],
    );
    const job = h.startUpdate("root", "different");
    await h.done(job);
    assert.equal(job.status, "error");
    assert.equal(h.root.dropbox.link, "link");
    assert.equal(h.uploads.length, 0);
});

test("a weak different-size match refuses a wrong link without storing anything", async () => {
    const old = ["a", "b", "c"].map((name) => ({
        id: name,
        type: "file",
        name,
        parent: "root",
        file_id: 1,
        size: 1,
    }));
    const h = await setup([{ path: "a", size: 2 }], old);
    const before = JSON.stringify(h.records);
    const job = h.startUpdate("root", "different");
    await h.done(job);
    assert.equal(job.status, "error");
    assert.equal(
        job.error,
        "Link này không khớp với thư mục. Kiểm tra lại link.",
    );
    assert.equal(JSON.stringify(h.records), before);
    assert.equal(h.uploads.length, 0);
});

test("a different link with matching paths and different sizes is accepted", async () => {
    const old = ["a", "b", "c"].map((name) => ({
        id: name,
        type: "file",
        name,
        parent: "root",
        file_id: 1,
        size: 1,
    }));
    const h = await setup(
        old.map(({ name }) => ({ path: name, size: 2 })),
        old,
    );
    const job = h.startUpdate("root", "different");
    await h.done(job);
    assert.equal(job.status, "done");
    assert.equal(h.root.dropbox.link, "different");
    assert.equal(job.changed.length, 3);
    assert.equal(h.uploads.length, 0);
});

test("a file appearing during download is not enqueued again", async () => {
    const h = await setup([{ path: "sub/new", size: 2 }]);
    h.globals.fetch = async () => {
        h.records.push(
            { id: "sub", type: "folder", name: "sub", parent: "root" },
            {
                id: "existing",
                type: "file",
                name: "new",
                parent: "sub",
                size: 2,
                file_id: 1,
            },
        );
        return new Response(new Uint8Array(2));
    };
    const job = h.startUpdate("root");
    await h.done(job);
    assert.equal(job.status, "done");
    assert.equal(h.uploads.length, 0);
    assert.equal(job.skipped[0].reason, "đã có");
});

test("short body is retried and skipped", async () => {
    const h = await setup([{ path: "new", size: 2 }]);
    h.globals.fetch = async () => new Response(new Uint8Array(1));
    const job = h.startUpdate("root");
    await h.done(job);
    assert.equal(job.status, "done");
    assert.equal(job.files, 0);
    assert.equal(job.skipped[0].reason, "tải về không đủ, bấm cập nhật lại");
    assert.equal(h.requests.filter((x) => x === "new").length, 2);
});

test("renamed and trashed source records are not downloaded", async () => {
    const h = await setup(
        [
            { path: "old", size: 1 },
            { path: "gone", size: 1 },
        ],
        [
            {
                id: "a",
                type: "file",
                name: "renamed",
                parent: "root",
                file_id: 1,
                dropbox: { root: "root", path: "old", size: 1 },
            },
            {
                id: "b",
                type: "file",
                name: "gone",
                parent: "root",
                trashedAt: 1,
                file_id: 1,
                dropbox: { root: "root", path: "gone", size: 1 },
            },
        ],
    );
    const job = h.startUpdate("root");
    await h.done(job);
    assert.equal(job.kept, 2);
    assert.deepEqual(h.requests, ["list"]);
});

test("cut-short source is reused without encrypted resume", async () => {
    const h = await setup(
        [{ path: "old", size: 1 }],
        [
            {
                id: "cut",
                type: "file",
                name: "old",
                parent: "root",
                size: 1,
                dropbox: { root: "root", path: "old", size: 1 },
            },
        ],
    );
    h.globals.entryOf = () => ({ resume: { encrypted: true } });
    const job = h.startUpdate("root");
    await h.done(job);
    assert.equal(h.uploads[0].recordId, "cut");
    assert.equal(h.uploads[0].resume, undefined);
});

test("rate limit waits and retries", async () => {
    const h = await setup([{ path: "new", size: 1 }]);
    let calls = 0;
    h.globals.api.resolveDropboxFile = async () => {
        if (++calls === 1)
            throw Object.assign(new Error("limited"), {
                status: 429,
                retryAfter: 1,
            });
        return { url: "new" };
    };
    const job = h.startUpdate("root");
    await h.done(job);
    assert.equal(job.status, "done");
    assert.equal(calls, 2);
    assert.equal(job.files, 1);
    assert.ok(h.waits.includes(10000));
});

test("abort during pacing prevents resolving", async () => {
    const h = await setup([{ path: "new", size: 1 }]);
    h.globals.onWait = () => h.cancelImport(job.id);
    const job = h.startUpdate("root");
    await h.done(job);
    assert.ok(h.waits.length > 0);
    assert.equal(job.status, "cancelled");
    assert.equal(h.uploads.length, 0);
});

test("account switch during download prevents enqueue", async () => {
    const h = await setup([{ path: "new", size: 1 }]);
    h.globals.fetch = async () => {
        h.globals.scope = {};
        h.globals.switchAccount();
        return new Response(new Uint8Array(1));
    };
    const job = h.startUpdate("root");
    await h.done(job);
    assert.equal(job.status, "cancelled");
    assert.equal(h.uploads.length, 0);
});

for (const status of [400, 404, 422]) {
    test(`resolve ${status} skips only the bad file`, async () => {
        const files = [
            { path: "bad", size: 1 },
            { path: "good", size: 1 },
        ];
        const h = await setup(files);
        h.globals.api.resolveDropboxFile = async (_link, path) => {
            if (path === "bad")
                throw Object.assign(new Error(`resolve ${status}`), { status });
            return { url: path };
        };
        const job = h.startUpdate("root");
        await h.done(job);
        assert.equal(job.status, "done");
        assert.equal(job.skipped[0].reason, `resolve ${status}`);
        assert.equal(h.uploads[0].name, "good");
    });
}

for (const status of [400, 403, 404, 422, 499]) {
    test(`download ${status} skips only the bad file`, async () => {
        const files = [
            { path: "bad", size: 1 },
            { path: "good", size: 1 },
        ];
        const h = await setup(files);
        h.globals.fetch = async (url) =>
            url === "bad"
                ? new Response(null, { status })
                : new Response(new Uint8Array(1));
        const job = h.startUpdate("root");
        await h.done(job);
        assert.equal(job.status, "done");
        assert.equal(
            job.skipped[0].reason,
            `Dropbox không cho tải tệp này (${status})`,
        );
        assert.equal(h.uploads[0].name, "good");
    });
}

test("download 429 waits, retries, and stops after five retries", async () => {
    for (const succeeds of [true, false]) {
        const h = await setup([{ path: "new", size: 1 }]);
        let count = 0;
        h.globals.fetch = async () => {
            count++;
            if (succeeds && count === 2) return new Response(new Uint8Array(1));
            return new Response(null, {
                status: 429,
                headers: { "Retry-After": "12" },
            });
        };
        const job = h.startUpdate("root");
        await h.done(job);
        assert.equal(job.status, succeeds ? "done" : "error");
        assert.equal(count, succeeds ? 2 : 6);
        assert.equal(
            h.waits.filter((ms) => ms === 12000).length,
            succeeds ? 1 : 5,
        );
    }
});

for (const kind of ["server", "network"]) {
    test(`download ${kind} failure stops job`, async () => {
        const h = await setup([
            { path: "bad", size: 1 },
            { path: "good", size: 1 },
        ]);
        h.globals.fetch = async () => {
            if (kind === "network") throw new TypeError("offline");
            return new Response(null, { status: 500 });
        };
        const job = h.startUpdate("root");
        await h.done(job);
        assert.equal(job.status, "error");
        assert.equal(h.uploads.length, 0);
    });
}

for (const sameSize of [true, false]) {
    test(`cut-short ${
        sameSize ? "same" : "changed"
    } size controls resume and logged size`, async () => {
        const h = await setup(
            [{ path: "old", size: 2 }],
            [
                {
                    id: "cut",
                    type: "file",
                    name: "old",
                    parent: "root",
                    size: sameSize ? 2 : 1,
                    dropbox: { root: "root", path: "old", size: 1 },
                },
            ],
        );
        const resume = { pieces: [{ id: 10 }] };
        h.globals.entryOf = () => ({ resume });
        const job = h.startUpdate("root");
        await h.done(job);
        assert.equal(job.status, "done");
        assert.equal(h.uploads[0].resume, sameSize ? resume : undefined);
        assert.equal(h.records.find((r) => r.id === "cut").size, 2);
        assert.equal(h.fileLogs[0].size, 2);
    });
}

for (const phase of [
    "before-list",
    "after-list",
    "before-file",
    "before-enqueue",
]) {
    test(`missing or trashed root stops update ${phase}`, async () => {
        const h = await setup([
            { path: "one", size: 1 },
            { path: "two", size: 1 },
        ]);
        if (phase === "before-list") h.root.deleted = true;
        if (phase === "after-list")
            h.globals.api.listDropbox = async () => {
                h.root.trashedAt = 1;
                return { files: [] };
            };
        if (phase === "before-file") {
            const ancestor = {
                id: "ancestor",
                type: "folder",
                name: "ancestor",
            };
            h.records.push(ancestor);
            h.root.parent = ancestor.id;
            h.globals.fetch = async () => {
                ancestor.trashedAt = 1;
                return new Response(null, { status: 404 });
            };
        }
        if (phase === "before-enqueue")
            h.globals.fetch = async () => {
                h.root.trashedAt = 1;
                return new Response(new Uint8Array(1));
            };
        const job = h.startUpdate("root");
        await h.done(job);
        assert.equal(job.status, "error");
        assert.equal(job.error, "Thư mục này không còn nữa.");
        assert.equal(h.uploads.length, 0);
    });
}

test("resume restarts updates separately from imports", async () => {
    const source = (
        await readFile(
            new URL("../../src/services/uploadResume.js", import.meta.url),
            "utf8",
        )
    )
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport /g, "");
    const calls = [],
        scope = {};
    const entries = [
        {
            id: "one",
            kind: "import",
            tab: "old",
            parentID: "root",
            link: "link",
            update: true,
        },
        {
            id: "two",
            kind: "import",
            tab: "old",
            parentID: "root",
            link: "link",
        },
    ];
    const context = vm.createContext({
        console,
        UPLOAD_OWNER: true,
        uploadScope: () => scope,
        TAB: "new",
        exclusively: (fn) => fn(),
        liveTabs: async () => new Set(),
        readEntries: async () => entries,
        claim: () => {},
        dropEntry: () => {},
        performance,
        fileOpener: () => () => {},
        startUpdate: (...args) => calls.push(["update", ...args]),
        startImport: (...args) => calls.push(["import", ...args]),
    });
    const { resume } = vm.runInContext(`${source}\n;({resume})`, context);
    const result = await resume(
        { files: [], imports: entries, scope },
        Promise.resolve(),
    );
    assert.equal(result.links, 2);
    assert.deepEqual(
        calls.map((c) => c[0]),
        ["update", "import"],
    );
    assert.equal(calls[0][1], "root");
});
