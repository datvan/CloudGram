import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto as crypto } from "node:crypto";
import vm from "node:vm";

async function setup(limit = Infinity, thumb = null, ref = null) {
    const source = (
        await readFile(
            new URL("../../src/utils/uploadFile.js", import.meta.url),
            "utf8",
        )
    )
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport default /g, "")
        .replace(/\bexport /g, "");
    let serial = 0;
    const deleted = [];
    const uploads = [];
    const actions = [];
    const client = {
        deleteMessages: async (_peer, ids) => deleted.push(...ids),
        getMessages: async () => [],
        sendFile: async () => ({ id: ++serial }),
    };
    const { uploadFile } = vm.runInNewContext(`${source}\n;({ uploadFile })`, {
        crypto,
        Uint8Array,
        performance,
        setTimeout,
        clearTimeout,
        File,
        CHUNK: 512 * 1024,
        ENC_CHUNK: 512 * 1024 + 16,
        chunkCount: (size) => Math.max(1, Math.ceil(size / (512 * 1024))),
        encryptedSize: (size) =>
            size + 16 * Math.max(1, Math.ceil(size / (512 * 1024))),
        newFileKey: () => ({ key: `key-${++serial}` }),
        importFileKey: async () => ({}),
        FILE_ENCRYPTION: true,
        SPLIT_RAW: true,
        encryptedThumb: async () => thumb,
        storeThumb: async () => ref,
        thumbFail() {},
        sliceLimit: () => limit,
        splitSizes: (size, max) => (size > max ? [max, size - max] : [size]),
        pieceName: (name, i) => `${name}.${i}`,
        turns: () => ({ take: async () => {}, give() {} }),
        uploadParts: async (_client, _input, { resume, onProgress }) => {
            uploads.push({
                key: resume.enc.key,
                fileId: resume.fileId,
                done: resume.done,
            });
            onProgress?.(1);
            return {};
        },
        Store: { dispatch: (action) => actions.push(action) },
        queueUploadProgress: (dispatch, action) => dispatch(action),
        uploadProgress: (id, percentage) => ({
            type: "UPLOADING",
            id,
            percentage,
        }),
        errors: { RPCError: class extends Error {} },
    });
    return { uploadFile, client, deleted, uploads, actions };
}

test("quiet upload preserves callbacks without dispatching upload progress", async () => {
    const { uploadFile, client, actions } = await setup();
    const progress = [];
    await uploadFile("id", new File(["abc"], "a"), {
        client,
        quiet: true,
        onProgress: (value) => progress.push(value),
    });
    assert.deepEqual(progress, [100]);
    assert.deepEqual(actions, []);
    await uploadFile("id", new File(["abc"], "a"), { client });
    assert.equal(actions[0].type, "UPLOADING");
});

test("replacement uploads never dispatch UPLOADING for single or split records", async () => {
    const { uploadFile, client, actions } = await setup();
    const source = (
        await readFile(
            new URL("../../src/services/reencrypt.js", import.meta.url),
            "utf8",
        )
    )
        .replace(/^import .*;\r?\n/gm, "")
        .replace(/\bexport /g, "")
        .replace('import("../utils/downloadFile.js")', "Promise.resolve({})")
        .replace(
            'import("../utils/uploadFile.js")',
            "Promise.resolve({ default: testUploadFile })",
        )
        .replace('import("./drive.js")', "Promise.resolve({})");
    const { realDeps } = vm.runInNewContext(`${source}\n;({ realDeps })`, {
        testUploadFile: uploadFile,
        File,
    });
    const api = await realDeps();
    for (const parts of [undefined, [{ size: 2 }, { size: 1 }]]) {
        const progress = [];
        await api.uploadEncrypted(
            { id: "id", name: "a", parts },
            new Blob(["abc"]),
            {
                destination: client,
                resume: { encrypted: true },
                onProgress: (value) => progress.push(value),
            },
        );
        assert.equal(progress.at(-1), 100);
        assert.deepEqual(actions, []);
    }
});

test("upload stores a reference or falls back to inline thumbnail", async () => {
    for (const ref of ["ref-1", null]) {
        const { uploadFile, client } = await setup(
            Infinity,
            "data:image/jpeg;base64,AQID",
            ref,
        );
        const resume = {};
        const result = await uploadFile("id", new File(["abc"], "a"), {
            client,
            resume,
        });
        if (ref) {
            assert.equal(result.changes.thumbRef, ref);
            assert.equal("thumbData" in result.changes, false);
            assert.equal(resume.thumbRef, ref);
        } else
            assert.equal(
                result.changes.thumbData,
                "data:image/jpeg;base64,AQID",
            );
    }
});

test("resume regenerates a null encrypted thumbnail", async () => {
    const { uploadFile, client } = await setup(
        Infinity,
        "data:image/jpeg;base64,AQID",
        "ref-1",
    );
    const resume = { thumbData: null };
    const result = await uploadFile("id", new File(["abc"], "a"), {
        client,
        resume,
    });
    assert.equal(result.changes.thumbRef, "ref-1");
});

test("fingerprint match resumes; changed or missing fingerprint starts fresh", async () => {
    const { uploadFile, client, uploads } = await setup();
    const file = new File(["abc"], "a");
    const resume = {};
    await uploadFile("id", file, { client, resume });
    const original = resume.enc.key;
    resume.fileId = 42;
    await uploadFile("id", file, { client, resume });
    assert.equal(resume.enc.key, original);
    assert.equal(uploads.at(-1).fileId, 42);
    await uploadFile("id", new File(["abd"], "a"), { client, resume });
    assert.notEqual(resume.enc.key, original);
    assert.equal(uploads.at(-1).fileId, undefined);
    const changed = resume.enc.key;
    delete resume.enc.fingerprint;
    await uploadFile("id", file, { client, resume });
    assert.notEqual(resume.enc.key, changed);
});

test("missing split part clears in-flight key and progress", async () => {
    const { uploadFile, client, uploads } = await setup(512 * 1024 + 16);
    const file = new File([new Uint8Array(1024 * 1024)], "a");
    const resume = {};
    await uploadFile("id", file, { client, resume });
    const old = resume.pieces[1].enc;
    resume.pieces.length = 1;
    resume.enc = old;
    resume.name = "old";
    resume.fileId = 42;
    resume.done = new Set([0]);
    resume.verify = true;
    uploads.length = 0;
    await uploadFile("id", file, { client, resume });
    assert.notEqual(uploads[0].key, old.key);
    assert.equal(uploads[0].fileId, undefined);
    assert.equal(uploads[0].done, undefined);
});

test("changed split file deletes sent pieces and starts with a fresh key", async () => {
    const { uploadFile, client, uploads, deleted } = await setup(
        512 * 1024 + 16,
    );
    const resume = {};
    await uploadFile("id", new File([new Uint8Array(1024 * 1024)], "a"), {
        client,
        resume,
    });
    const ids = Array.from(resume.pieces, (piece) => piece.id);
    const old = resume.pieces[0].enc.key;
    const bytes = new Uint8Array(1024 * 1024);
    bytes[100] = 1;
    uploads.length = 0;
    await uploadFile("id", new File([bytes], "a"), { client, resume });
    assert.deepEqual(deleted, ids);
    assert.notEqual(uploads[0].key, old);
});
