import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

async function load(path, globals, names) {
    const source = (await readFile(new URL(path, import.meta.url), "utf8"))
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport /g, "");
    return vm.runInNewContext(`${source}\n;({${names.join(",")}})`, globals);
}

function backupHarness() {
    let scope = {};
    const records = [];
    let restored = 0;
    let messages = [];
    let onIter = () => {};
    let now = 0;
    let snapshots = 0;
    class Clock extends Date {
        static now() {
            return now;
        }
    }
    let fetch = async () =>
        new Blob([JSON.stringify({ app: "cloudgram", records: [{}] })]);
    const client = {
        getMessages: async () => [{ id: 10 }],
        async *iterMessages() {
            for (const message of messages) {
                onIter(message);
                yield message;
            }
        },
    };
    const globals = {
        UPLOAD_OWNER: true,
        uploadScope: () => scope,
        checkUploadScope: (captured) => {
            if (!captured || captured !== scope)
                throw new Error("Tài khoản đã thay đổi.");
        },
        Date: Clock,
        Api: { DocumentAttributeFilename: class {} },
        getClient: () => client,
        getSnapshot: () => {
            snapshots++;
            return { records, labels: [] };
        },
        allMessageIdsOf: (r) => (r.file_id ? [r.file_id] : []),
        isRecoveryDocument: () => false,
        isQuickDocument: () => false,
        locate: () => ({ size: 1, mimeType: "text/plain" }),
        createFolder: () => ({ id: "folder" }),
        createFile: () => {
            const r = { id: String(records.length) };
            records.push(r);
            return r;
        },
        update: (id, patch) =>
            Object.assign(
                records.find((r) => r.id === id),
                patch,
            ),
        flush: async () => {},
        restoreRecords: () => {
            restored++;
            return 1;
        },
        fetchFile: (...args) => fetch(...args),
        TextDecoder,
        TextEncoder,
        Blob,
    };
    return {
        globals,
        records,
        setMessages: (m) => {
            messages = m;
        },
        setIter: (f) => {
            onIter = f;
        },
        setFetch: (f) => {
            fetch = f;
        },
        switchAccount: () => {
            scope = {};
        },
        restored: () => restored,
        advance: (ms) => {
            now += ms;
        },
        snapshots: () => snapshots,
    };
}

const msg = (id) => ({ id, date: 1, media: {} });

test("share does not delete the previous link after account changes during flush", async () => {
    let scope = {};
    const record = { id: "a", file_id: 1, name: "a", share: { id: "old" } };
    const deleted = [];
    const globals = {
        UPLOAD_OWNER: true,
        uploadScope: () => scope,
        checkUploadScope: (captured) => {
            if (captured !== scope) throw new Error("Tài khoản đã thay đổi.");
        },
        fetchFile: async () => new Blob(["x"]),
        newShareKey: async () => ({ key: {}, secret: "secret" }),
        encryptMeta: async () => ({}),
        encryptChunk: async () => new Uint8Array(),
        putShareChunk: async () => {},
        api: {
            createShare: async () => ({ id: "new", chunkSize: 1, chunks: 1 }),
            completeShare: async () => ({}),
            deleteShare: async (id) => deleted.push(id),
        },
        getRecord: () => record,
        update: () => {},
        flush: async () => {
            scope = {};
        },
        ApiError: class extends Error {},
        Uint8Array,
    };
    const { createShare } = await load(
        "../../src/services/shares.js",
        globals,
        ["createShare"],
    );
    await assert.rejects(createShare(record, null), /Tài khoản/);
    assert.deepEqual(deleted, []);
});

for (const enabled of [true, false]) {
    test(`upload scope helper respects owner flag ${enabled}`, async () => {
        const globals = {
            UPLOAD_OWNER: enabled,
            LOG_OWNER: false,
            uuid4: () => "tab",
            navigator: {},
            AbortController,
        };
        const log = await load("../../src/services/uploadLog.js", globals, [
            "openUploadLog",
            "closeUploadLog",
            "uploadScope",
            "checkUploadScope",
        ]);
        log.openUploadLog("first", {});
        const scope = log.uploadScope();
        log.checkUploadScope(scope);
        await log.closeUploadLog();
        log.openUploadLog("second", {});
        if (enabled) {
            assert.throws(() => log.checkUploadScope(scope), /Tài khoản/);
            assert.throws(() => log.checkUploadScope(null), /Tài khoản/);
        } else {
            log.checkUploadScope(scope);
            log.checkUploadScope(null);
        }
    });
}

test("import ignores newer messages and live tree additions", async () => {
    const h = backupHarness();
    h.setMessages([msg(1), msg(1), msg(2), msg(11), msg(3)]);
    let visited = 0;
    h.setIter((m) => {
        visited++;
        if (m.id === 2) {
            h.records.push({ id: "concurrent", file_id: 2 });
            h.advance(1001);
        }
    });
    const { importFromTelegram } = await load(
        "../../src/services/treeBackup.js",
        h.globals,
        ["importFromTelegram"],
    );
    const result = await importFromTelegram();
    assert.equal(result.added, 1);
    assert.deepEqual(
        h.records.map((r) => r.file_id),
        [1, 2],
    );
    assert.equal(visited, 4);
    assert.equal(h.snapshots(), 2);
});

test("import and restore stop before writing after account switch", async () => {
    const h = backupHarness();
    h.setMessages([msg(1)]);
    h.setIter(() => h.switchAccount());
    const service = await load("../../src/services/treeBackup.js", h.globals, [
        "importFromTelegram",
        "restoreBackup",
    ]);
    await assert.rejects(service.importFromTelegram(), /Tài khoản/);
    assert.equal(h.records.length, 0);
    h.setFetch(async () => {
        h.switchAccount();
        return new Blob([JSON.stringify({ app: "cloudgram", records: [{}] })]);
    });
    await assert.rejects(service.restoreBackup(1), /Tài khoản/);
    assert.equal(h.restored(), 0);
});

for (const changed of [false, true]) {
    test(`share cleans up when record ${
        changed ? "changes" : "disappears"
    }`, async () => {
        const record = { id: "a", file_id: 1, name: "a" };
        let current = record;
        let deleted = null;
        let writes = 0;
        const globals = {
            UPLOAD_OWNER: true,
            uploadScope: () => scope,
            Blob,
            Uint8Array,
            checkUploadScope: (captured) => {
                if (!captured || captured !== scope)
                    throw new Error("Tài khoản đã thay đổi.");
            },
            fetchFile: async () => new Blob(["x"]),
            newShareKey: async () => ({ key: {}, secret: "secret" }),
            encryptMeta: async () => ({}),
            encryptChunk: async () => new Uint8Array(),
            putShareChunk: async () => {
                current = changed ? { ...record, file_id: 2 } : undefined;
            },
            api: {
                createShare: async () => ({
                    id: "share",
                    chunkSize: 1,
                    chunks: 1,
                }),
                completeShare: async () => ({}),
                deleteShare: async (id) => {
                    deleted = id;
                },
            },
            getRecord: () => current,
            update: () => {
                writes++;
            },
            flush: async () => {},
            ApiError: class extends Error {},
        };
        const scope = {};
        const { createShare } = await load(
            "../../src/services/shares.js",
            globals,
            ["createShare"],
        );
        await assert.rejects(
            createShare(record, null),
            changed ? /Tệp đã thay đổi/ : /Tệp đã bị xoá/,
        );
        assert.equal(deleted, "share");
        assert.equal(writes, 0);
    });
}
