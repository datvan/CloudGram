import test from "node:test";
import assert from "node:assert/strict";
import {
    lockArchiveTemp,
    recoverArchiveTemps,
} from "../../src/services/archive/archiveTemp.js";
import { createArchiveStaging } from "../../src/services/archive/staging.js";

function locksFixture() {
    const held = new Set();
    return {
        held,
        async request(name, options, callback) {
            if (held.has(name)) {
                assert.equal(options.ifAvailable, true);
                return callback(null);
            }
            held.add(name);
            try {
                return await callback({ name });
            } finally {
                held.delete(name);
            }
        },
    };
}
const name = (n) =>
    `archive-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function storageFixture() {
    const folders = new Map();
    const files = new Map();
    let failure;
    const removals = [];
    const downloads = {
        async *entries() {
            yield* files;
        },
        async removeEntry(key, options) {
            assert.equal(options.recursive, false);
            removals.push(key);
            if (failure) throw failure;
            files.delete(key);
        },
    };
    const root = {
        async *entries() {
            yield* folders;
        },
        async getDirectoryHandle(key, options) {
            if (key === "downloads") return downloads;
            assert.equal(options.create, true);
            const folder = { kind: "directory" };
            folders.set(key, folder);
            return folder;
        },
        async removeEntry(key, options) {
            assert.equal(options.recursive, true);
            removals.push(key);
            if (failure) throw failure;
            folders.delete(key);
        },
    };
    return {
        folders,
        files,
        removals,
        fail(error) {
            failure = error;
        },
        async getDirectory() {
            return root;
        },
        async estimate() {
            return { quota: 100, usage: folders.size * 100 };
        },
    };
}

test("recovery removes only exact stale archive resources and skips active locks", async () => {
    const storage = storageFixture();
    const locks = locksFixture();
    storage.folders.set(name(1), { kind: "directory" });
    storage.folders.set(name(2), { kind: "directory" });
    storage.folders.set("archive-not-a-uuid", { kind: "directory" });
    storage.folders.set(name(3), { kind: "file" });
    storage.files.set(name(4), { kind: "file" });
    storage.files.set(name(5), { kind: "file" });
    storage.files.set(name(6), { kind: "directory" });
    storage.files.set(`${name(7)}-extra`, { kind: "file" });
    const releaseFolder = await lockArchiveTemp(name(2), locks);
    const releaseFile = await lockArchiveTemp(`downloads/${name(5)}`, locks);
    await recoverArchiveTemps(storage, locks);
    assert.deepEqual(storage.removals, [name(1), name(4)]);
    assert.ok(storage.folders.has(name(2)));
    assert.ok(storage.files.has(name(5)));
    await releaseFolder();
    await releaseFile();
    await recoverArchiveTemps(storage, locks);
    assert.equal(storage.folders.has(name(2)), false);
    assert.equal(storage.files.has(name(5)), false);
});

test("unsupported locks do not inspect or remove any resource", async () => {
    const storage = {
        getDirectory() {
            throw new Error("must not inspect");
        },
    };
    await recoverArchiveTemps(storage, {});
    const release = await lockArchiveTemp(name(1), {});
    await release();
});

test("failed recovery is retried on the next attempt", async () => {
    const storage = storageFixture();
    const locks = locksFixture();
    storage.files.set(name(1), { kind: "file" });
    storage.fail(new Error("busy"));
    await recoverArchiveTemps(storage, locks);
    assert.ok(storage.files.has(name(1)));
    assert.equal(locks.held.size, 0);
    storage.fail(undefined);
    await recoverArchiveTemps(storage, locks);
    assert.equal(storage.files.size, 0);
});

test("staging recovers before quota estimate and failed terminal disposal is recoverable", async () => {
    const storage = storageFixture();
    const locks = locksFixture();
    storage.folders.set(name(1), { kind: "directory" });
    const session = await createArchiveStaging({
        requiredBytes: 1,
        storage,
        locks,
    });
    const owned = [...storage.folders.keys()][0];
    assert.equal(storage.folders.has(name(1)), false);
    await recoverArchiveTemps(storage, locks);
    assert.ok(storage.folders.has(owned));
    storage.fail(new Error("busy"));
    await assert.rejects(session.dispose(), /busy/);
    assert.equal(locks.held.size, 0);
    await recoverArchiveTemps(storage, locks);
    assert.ok(storage.folders.has(owned));
    storage.fail(undefined);
    await recoverArchiveTemps(storage, locks);
    assert.equal(storage.folders.has(owned), false);
    await session.dispose();
    await session.dispose();
    assert.equal(storage.folders.size, 0);
    assert.equal(locks.held.size, 0);
});
