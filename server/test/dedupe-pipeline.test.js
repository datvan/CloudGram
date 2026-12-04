import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { createHash } from "node:crypto";
import {
    checkDuplicates,
    prepareDuplicateEntries,
} from "../../src/services/dedupe.js";
import { createHashIndex } from "../../src/services/hashIndex.js";
import { buildTreeFromPaths } from "../../src/utils/buildTreeFromPaths.js";
import { applyDuplicateDecisions } from "../../src/services/duplicateDecisions.js";

const digest = (s) => createHash("sha256").update(s).digest("hex");
const file = (name, content) => Object.assign(new Blob([content]), { name });

async function pipeline(files, records, choices = {}) {
    const index = createHashIndex({
        getSnapshot: () => ({ records }),
        getScope: () => 1,
    });
    const results = await checkDuplicates(files, {
        index,
        hash: async (item) => digest(Buffer.from(await item.arrayBuffer())),
    });
    let { entries, confirmed } = prepareDuplicateEntries(
        files.map((item) => ({ file: item })),
        results,
    );
    const decisions = confirmed.map(() => ({ action: "skip" }));
    const retained = applyDuplicateDecisions(
        confirmed.map((item) => item.entry),
        decisions,
    );
    assert.equal(retained.length, 0);
    entries = entries.filter(
        (entry) => !confirmed.some((item) => item.entry === entry),
    );
    const source = (
        await readFile(
            new URL("../../src/utils/driveActions.js", import.meta.url),
            "utf8",
        )
    )
        .replace(/^import [\s\S]*?;\r?\n/gm, "")
        .replace(/\bexport /g, "");
    const queued = [];
    let offeredLink = false;
    const scope = {};
    const context = vm.createContext({
        buildTreeFromPaths: (items) => buildTreeFromPaths(items),
        getSnapshot: () => ({ records }),
        uploadScope: () => scope,
        UPLOAD_OWNER: true,
        SPLIT_RAW: true,
        uploadLimit: () => Infinity,
        batch: (fn) => fn(),
        enqueueUpload: (job) => (queued.push(job), {}),
        diag() {},
        Store: { dispatch() {} },
        KEPT: {},
        File: globalThis.File,
    });
    const { uploadEntries } = vm.runInContext(
        `${source}\n;({uploadEntries})`,
        context,
    );
    const counts = await uploadEntries(entries, null, {
        onConflict: () => choices.conflict ?? "skip",
        onElsewhere: () => {
            offeredLink = true;
            return "link";
        },
    });
    return { results, queued, counts, offeredLink, confirmed };
}

test("checked different content never links by name and size", async () => {
    const result = await pipeline(
        [file("same", "new")],
        [
            {
                id: "old",
                type: "file",
                parent: "other",
                name: "same",
                size: 3,
                file_id: 1,
                sha256: digest("old"),
                hashedSize: 3,
            },
        ],
    );
    assert.equal(result.offeredLink, false);
    assert.equal(result.queued.length, 1);
});

test("batch copies stay uploadable when first source loses name conflict", async () => {
    const result = await pipeline(
        [file("taken", "new"), file("taken", "new"), file("taken", "new")],
        [
            {
                id: "old",
                type: "file",
                name: "taken",
                size: 3,
                file_id: 1,
                sha256: digest("old"),
                hashedSize: 3,
            },
        ],
    );
    assert.equal(result.confirmed.length, 0);
    assert.deepEqual(
        result.queued.map((job) => job.file.name),
        ["taken", "taken"],
    );
    assert.equal(result.counts.skipped, 1);
});

test("candidate never resumes or skips unrelated pending file", async () => {
    const result = await pipeline(
        [file("same", "new")],
        [{ id: "pending", type: "file", name: "same", size: 3 }],
    );
    assert.equal(result.counts.resumed, 0);
    assert.equal(result.counts.skipped, 0);
    assert.equal(result.queued.length, 1);
    assert.equal(result.queued[0].recordId, undefined);
});

test("confirmed library copy can be skipped", async () => {
    const result = await pipeline(
        [file("new", "abc")],
        [
            {
                id: "old",
                type: "file",
                name: "old",
                size: 3,
                file_id: 1,
                sha256: digest("abc"),
                hashedSize: 3,
            },
        ],
    );
    assert.equal(result.confirmed.length, 1);
    assert.equal(result.queued.length, 0);
});
