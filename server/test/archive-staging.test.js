import { test } from "node:test";
import assert from "node:assert/strict";
import { createArchiveStaging } from "../../src/services/archive/staging.js";

function fakeStorage(options = {}) {
    const folders = new Map();
    const root = {
        async *entries() {
            for (const [name, folder] of folders)
                yield [name, { ...folder, kind: "directory" }];
        },
        async getDirectoryHandle(name) {
            if (name === "downloads")
                throw new DOMException("missing", "NotFoundError");
            const files = new Map();
            const folder = {
                files,
                async getFileHandle(file, opts) {
                    if (opts?.create) files.set(file, null);
                    if (!files.has(file))
                        throw new DOMException("missing", "NotFoundError");
                    return {
                        async createWritable() {
                            const chunks = [];
                            return {
                                async write(chunk) {
                                    if (options.write) await options.write();
                                    chunks.push(chunk.slice());
                                },
                                async close() {
                                    files.set(file, new Blob(chunks));
                                },
                                async abort() {
                                    options.aborted?.();
                                    await options.abortWait?.();
                                },
                            };
                        },
                        async getFile() {
                            return files.get(file);
                        },
                    };
                },
                async removeEntry(file) {
                    await options.removeFile?.();
                    if (!files.delete(file))
                        throw new DOMException("missing", "NotFoundError");
                },
            };
            folders.set(name, folder);
            await options.createFolder?.();
            return folder;
        },
        async removeEntry(name, opts) {
            assert.equal(opts.recursive, true);
            await options.removeFolder?.();
            if (!folders.delete(name))
                throw new DOMException("missing", "NotFoundError");
        },
    };
    return {
        folders,
        async getDirectory() {
            return root;
        },
        async estimate() {
            return { quota: options.quota ?? 100, usage: 0 };
        },
    };
}

const stream = (...chunks) =>
    new ReadableStream({
        start(controller) {
            for (const chunk of chunks)
                controller.enqueue(Uint8Array.from(chunk));
            controller.close();
        },
    });
const create = (storage, extra = {}) =>
    createArchiveStaging({
        requiredBytes: 10,
        storage,
        memoryLimit: 0,
        ...extra,
    });
const files = (storage) => [...storage.folders.values()][0].files;

test("writes byte-perfect output, reports progress, removes and disposes", async () => {
    const storage = fakeStorage();
    const session = await create(storage);
    const progress = [];
    await session.write("../outside", stream([1, 2], [3]), {
        expectedBytes: 3,
        onProgress: (n) => progress.push(n),
    });
    assert.deepEqual(
        [
            ...new Uint8Array(
                await (await session.getFile("../outside")).arrayBuffer(),
            ),
        ],
        [1, 2, 3],
    );
    assert.deepEqual(progress, [2, 3]);
    assert.match([...files(storage).keys()][0], /^file-[\da-f-]+$/);
    await session.remove("../outside");
    assert.equal(files(storage).size, 0);
    await session.dispose();
    await session.dispose();
    assert.equal(storage.folders.size, 0);
});

test("checks support, quota, sizes and reservation", async () => {
    await assert.rejects(
        createArchiveStaging({ requiredBytes: -1, storage: {} }),
        RangeError,
    );
    const lowQuota = await create(fakeStorage({ quota: 2 }));
    await lowQuota.dispose();
    await assert.rejects(create({}), /archive_staging_unsupported/);
    const storage = fakeStorage();
    const session = await create(storage);
    for (const chunks of [[[1]], [[1, 2, 3]]]) {
        await assert.rejects(
            session.write("x", stream(...chunks), { expectedBytes: 2 }),
            /size_mismatch/,
        );
        assert.equal(files(storage).size, 0);
        await assert.rejects(session.getFile("x"), /not_ready/);
    }
    await session.write("x", stream([1]), { expectedBytes: 1 });
    assert.throws(
        () => session.write("y", stream(), { expectedBytes: 10 }),
        /no_space/,
    );
    await session.dispose();
});

test("cleans failed writes", async () => {
    const storage = fakeStorage({
        write: () => {
            throw new Error("write failed");
        },
    });
    const session = await create(storage);
    await assert.rejects(
        session.write(1, stream([1]), { expectedBytes: 1 }),
        /write failed/,
    );
    assert.equal(files(storage).size, 0);
    await session.dispose();
});

for (const phase of ["read", "write"]) {
    test(`abort during blocked ${phase} cancels and cleans session`, async () => {
        let entered;
        const started = new Promise((resolve) => {
            entered = resolve;
        });
        let cancelled = false;
        let aborted = false;
        const storage = fakeStorage({
            write:
                phase === "write"
                    ? () => {
                          entered();
                          return new Promise(() => {});
                      }
                    : undefined,
            aborted: () => {
                aborted = true;
            },
        });
        const controller = new AbortController();
        const session = await create(storage, { signal: controller.signal });
        const input =
            phase === "read"
                ? new ReadableStream(
                      {
                          pull() {
                              entered();
                              return new Promise(() => {});
                          },
                          cancel() {
                              cancelled = true;
                          },
                      },
                      { highWaterMark: 0 },
                  )
                : new ReadableStream({
                      start(c) {
                          c.enqueue(new Uint8Array([1]));
                      },
                      cancel() {
                          cancelled = true;
                      },
                  });
        const pending = session.write("x", input, { expectedBytes: 1 });
        await started;
        controller.abort();
        await assert.rejects(pending, { name: "AbortError" });
        await session.dispose();
        assert.equal(cancelled, true);
        assert.equal(aborted, true);
        assert.equal(storage.folders.size, 0);
    });
}

test("sessions are independent and abort after completion cleans only its folder", async () => {
    const storage = fakeStorage();
    const controller = new AbortController();
    const a = await create(storage, { signal: controller.signal });
    const b = await create(storage);
    await a.write("same", stream([1]), { expectedBytes: 1 });
    await b.write("same", stream([2]), { expectedBytes: 1 });
    assert.equal(storage.folders.size, 2);
    controller.abort();
    await a.dispose();
    assert.equal(storage.folders.size, 1);
    assert.deepEqual(
        [...new Uint8Array(await (await b.getFile("same")).arrayBuffer())],
        [2],
    );
    await b.dispose();
});

test("waits for writer abort before removing and preserves write error", async () => {
    let releaseAbort;
    let abortStarted;
    const started = new Promise((resolve) => (abortStarted = resolve));
    const gate = new Promise((resolve) => (releaseAbort = resolve));
    let locked = true;
    const failure = new Error("write failed");
    const storage = fakeStorage({
        write: () => {
            throw failure;
        },
        aborted: () => abortStarted(),
        abortWait: async () => {
            await gate;
            locked = false;
        },
        removeFile: () => {
            assert.equal(locked, false);
        },
    });
    const session = await create(storage);
    const pending = session.write("x", stream([1]), { expectedBytes: 1 });
    await started;
    assert.equal(files(storage).size, 1);
    releaseAbort();
    await assert.rejects(pending, (error) => error === failure);
    assert.equal(files(storage).size, 0);
    await session.dispose();
});

test("failed cleanup preserves error and releases reservation", async () => {
    const failure = new Error("write failed");
    const cleanup = new Error("remove failed");
    const storage = fakeStorage({
        write: () => {
            throw failure;
        },
        removeFile: () => {
            throw cleanup;
        },
    });
    const session = await create(storage);
    await assert.rejects(
        session.write("x", stream([1]), { expectedBytes: 1 }),
        (error) => error === failure && error.cleanupError === cleanup,
    );
    await assert.rejects(session.getFile("x"), /not_ready/);
    await assert.rejects(
        session.write("x", stream([1]), { expectedBytes: 1 }),
        /write failed/,
    );
    await session.dispose();
});

test("cancellation shares one abort operation and waits for its lock", async () => {
    let release;
    let entered;
    const started = new Promise((resolve) => (entered = resolve));
    const gate = new Promise((resolve) => (release = resolve));
    let aborts = 0;
    let locked = true;
    const storage = fakeStorage({
        write: () => {
            entered();
            return new Promise(() => {});
        },
        aborted: () => aborts++,
        abortWait: async () => {
            await gate;
            locked = false;
        },
        removeFile: () => assert.equal(locked, false),
    });
    const controller = new AbortController();
    const session = await create(storage, { signal: controller.signal });
    const pending = session.write("x", stream([1]), { expectedBytes: 1 });
    await started;
    controller.abort();
    await Promise.resolve();
    assert.equal(files(storage).size, 1);
    release();
    await assert.rejects(pending, { name: "AbortError" });
    await session.dispose();
    assert.equal(aborts, 1);
});

test("dispose retries failed removal", async () => {
    let calls = 0;
    const storage = fakeStorage({
        removeFolder: () => {
            if (++calls === 1) throw new Error("transient");
        },
    });
    const session = await create(storage);
    await assert.rejects(session.dispose(), /transient/);
    assert.throws(() => session.write("x", stream(), { expectedBytes: 0 }), {
        name: "AbortError",
    });
    await session.dispose();
    await session.dispose();
    assert.equal(calls, 2);
    assert.equal(storage.folders.size, 0);
});

test("dispose accepts an already missing folder", async () => {
    const storage = fakeStorage();
    const session = await create(storage);
    storage.folders.clear();
    await session.dispose();
    await session.dispose();
});

test("abort during folder creation retains AbortError when cleanup fails", async () => {
    const controller = new AbortController();
    const cleanup = new Error("cleanup failed");
    const storage = fakeStorage({
        createFolder: () => controller.abort(),
        removeFolder: () => {
            throw cleanup;
        },
    });
    await assert.rejects(
        create(storage, { signal: controller.signal }),
        (error) =>
            error.name === "AbortError" && error.cleanupError === cleanup,
    );
});

test("dispose waits for in-flight remove", async () => {
    let release;
    let entered;
    const started = new Promise((resolve) => (entered = resolve));
    const gate = new Promise((resolve) => (release = resolve));
    let folderRemoved = false;
    const storage = fakeStorage({
        removeFile: async () => {
            entered();
            await gate;
        },
        removeFolder: () => {
            folderRemoved = true;
        },
    });
    const session = await create(storage);
    await session.write("x", stream([1]), { expectedBytes: 1 });
    const removal = session.remove("x");
    await started;
    const disposal = session.dispose();
    await Promise.resolve();
    assert.equal(folderRemoved, false);
    release();
    await Promise.all([removal, disposal]);
    assert.equal(storage.folders.size, 0);
});

test("small entries stay in memory and never touch the folder", async () => {
    const storage = fakeStorage();
    const session = await create(storage, { memoryLimit: 100 });
    await session.write("a", stream([1, 2]), { expectedBytes: 2 });
    assert.equal(files(storage).size, 0);
    assert.deepEqual(
        [...new Uint8Array(await (await session.getFile("a")).arrayBuffer())],
        [1, 2],
    );
    await session.remove("a");
    await session.dispose();
});

test("a real quota error becomes no_space with sizes", async () => {
    const storage = fakeStorage({
        quota: 50,
        write: async () => {
            throw new DOMException("full", "QuotaExceededError");
        },
    });
    const session = await create(storage);
    await assert.rejects(
        session.write("a", stream([1, 2]), { expectedBytes: 2 }),
        (error) =>
            error.message === "archive_staging_no_space" &&
            error.neededBytes === 2 &&
            error.freeBytes === 50,
    );
    await session.dispose();
});
