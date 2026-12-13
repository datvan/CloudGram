import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { allMessageIdsOf, isRecoveryDocument } from "./recoveryIds.js";

const uuid = "12345678-1234-4123-8123-123456789abc";
const parity = `cloudgram-parity-v1-${uuid}-001.bin`;
const index = `cloudgram-recovery-index-v1-${uuid}.bin`;
class Filename {
    constructor(fileName) {
        this.fileName = fileName;
    }
}
const document = (id, name, caption = "") => ({
    id,
    date: 1000,
    message: caption,
    media: { document: { size: 10, attributes: [new Filename(name)] } },
});

async function load(path, extra = "") {
    let source = await readFile(new URL(path, import.meta.url), "utf8");
    source = source.replace(/^import\s+[\s\S]*?\s+from\s+"[^"]+";\r?\n/gm, "");
    const prelude = `
        const { allMessageIdsOf, isRecoveryDocument, client, records, added, Filename } = globalThis.recoveryTest;
        const Api = { DocumentAttributeFilename: Filename };
        const getClient = () => client;
        const getSnapshot = () => ({ records });
        const isQuickDocument = m => m.message === 'quick-key';
        const locate = media => media.document && ({ size: 10, mimeType: 'application/octet-stream' });
        const createFolder = () => ({ id: 'folder' });
        const createFile = record => { added.push(record); return { id: added.length }; };
        const update = () => {};
        const flush = async () => {};
        const encryptedSize = size => size;
    `;
    return import(
        `data:text/javascript;base64,${Buffer.from(prelude + source + extra).toString("base64")}`
    );
}

test("import excludes recovery and every referenced id, preserving ordinary files and exclusions", async () => {
    const messages = [
        document(1, parity, `cgparity1 ${uuid}`),
        document(2, index.replaceAll("-", "_"), `cgrindex1 ${uuid}`),
        document(3, parity),
        document(4, "ordinary.bin", `cgparity1 ${uuid}`),
        document(5, "part.bin"),
        document(6, "index.bin"),
        document(7, "retired.bin"),
        document(8, "cgb-0123456789abcdef-backup.bin"),
        document(9, "quick.bin", "quick-key"),
        document(10, "normal.bin"),
    ];
    const added = [];
    const records = [
        {
            trashed: true,
            parity: { parts: [{ id: 5 }], indexId: 6, retired: [7] },
        },
    ];
    globalThis.recoveryTest = {
        allMessageIdsOf,
        isRecoveryDocument,
        records,
        added,
        Filename,
        client: {
            async *iterMessages() {
                yield* messages;
            },
        },
    };
    const { importFromTelegram } = await load("../services/treeBackup.js");
    assert.deepEqual(await importFromTelegram(), { scanned: 10, added: 3 });
    assert.deepEqual(
        added.map((item) => item.name),
        [parity, "ordinary.bin", "normal.bin"],
    );
});

test("sent finder ignores recovery in both branches and reserves all referenced ids", async () => {
    const messages = [
        document(1, parity, `cgparity1 ${uuid}`),
        document(2, index, `cgrindex1 ${uuid}`),
        document(3, parity),
        document(4, "ordinary.bin", `cgparity1 ${uuid}`),
        document(5, "part.bin"),
        document(6, "index.bin"),
        document(7, "retired.bin"),
        document(8, "normal.bin"),
        document(9, "quick.bin", "quick-key"),
        document(10, "cgb-0123456789abcdef-backup.bin"),
    ];
    const records = [
        { parity: { parts: [{ id: 5 }], indexId: 6, retired: [7] } },
    ];
    const client = {
        connected: true,
        async getMessages(_peer, options) {
            if (options.ids)
                return messages.filter((m) => options.ids.includes(m.id));
            return options.offsetId ? [] : messages;
        },
    };
    globalThis.recoveryTest = {
        allMessageIdsOf,
        isRecoveryDocument,
        records,
        added: [],
        Filename,
        client,
    };
    const { sentFinder } = await load(
        "../services/uploadResume.js",
        "\nexport { sentFinder };",
    );
    const entries = messages.map((m) => ({
        messageId: m.id,
        sending: 1000000,
        record: { name: m.media.document.attributes[0].fileName, size: 10 },
    }));
    const find = await sentFinder(entries, () => {});
    assert.equal(find({ messageId: 1 }), null);
    assert.equal(
        find({ sending: 1000000, record: { name: parity, size: 10 } })?.id,
        3,
    );
    assert.equal(find(entries[1]), null);
    assert.equal(find(entries[2])?.id, 3);
    assert.equal(find(entries[3])?.id, 4);
    assert.equal(find(entries[7])?.id, 8);
    assert.equal(find(entries[8]), null);
    assert.equal(find(entries[9])?.id, 10);
    for (const name of ["part.bin", "index.bin", "retired.bin"]) {
        assert.equal(
            find({ sending: 1000000, record: { name, size: 10 } }),
            null,
        );
    }
    assert.equal(
        find({ sending: 1000000, record: { name: index, size: 10 } }),
        null,
    );
});
