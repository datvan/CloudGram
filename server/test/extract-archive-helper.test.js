import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import {
    createHelperReader,
    formatOf,
} from "../../src/services/archive/helperReader.js";
import { probeExtractHelper } from "../../src/services/extractHelper.js";
import { createArchiveStaging } from "../../src/services/archive/staging.js";

const load = (file) =>
    fs
        .readFileSync(new URL(file, import.meta.url), "utf8")
        .replace(/import\s[\s\S]*?\sfrom\s["'][^"']+["'];\s*/g, "")
        .replace(/export /g, "");
const context = vm.createContext({
    File,
    Blob,
    DOMException,
    ReadableStream,
    Response,
    formatOf,
    createHelperReader,
    probeExtractHelper,
    createZipReader: () => {
        throw new Error("unexpected ZIP reader");
    },
    createFolder() {},
    getRecord() {},
    update() {},
    flush() {},
    uploadScope() {},
    uploadScopeSignal() {},
    enqueueTrackedUpload() {},
    fetchArchiveSource() {},
    createArchiveStaging() {},
    validBasename: (name) =>
        typeof name === "string" && !!name.trim() && !/[\\/]/.test(name),
});
const { extractArchive } = vm.runInContext(
    `${load("../../src/services/archive/extractPlan.js")}\n${load(
        "../../src/services/archive/extractArchive.js",
    )}\n;({extractArchive})`,
    context,
);

function fixture(name, blob = new Blob(["archive"])) {
    let record = { id: "r", name, parent: null };
    const events = [];
    const uploaded = [];
    const files = new Map();
    const scope = {};
    const deps = {
        scope: () => scope,
        scopeSignal: () => undefined,
        getRecord: () => record,
        siblings: () => [],
        probeHelper: async () => ({ status: "ready" }),
        fetchSource: async () => {
            events.push("fetch");
            return { blob, dispose: async () => events.push("dispose") };
        },
        createStaging: async () => ({
            write: async (id, stream) =>
                files.set(id, await new Response(stream).blob()),
            getFile: async (id) => files.get(id),
            remove: async (id) => files.delete(id),
            dispose: async () => events.push("staging-dispose"),
        }),
        createFolder: () => ({ id: "folder" }),
        enqueueTracked: ({ file, name: entryName }) => {
            events.push("upload");
            uploaded.push({ file, name: entryName });
            return {
                completion: Promise.resolve("stored"),
                cancel: async () => {},
            };
        },
        flush: async () => events.push("flush"),
        markTrashPending: () => () => {},
        trash: () => {
            events.push("trash");
            record = { ...record, trashedAt: 1 };
        },
        update: (_id, patch) => {
            record = { ...record, ...patch };
        },
    };
    return {
        deps,
        events,
        uploaded,
        run: (options = {}) => extractArchive(record, { deps, ...options }),
    };
}
const one = [{ id: "a", name: "a.txt", size: 1, directory: false }];
function reader(events, list = async () => one) {
    return {
        list,
        extract: () => new Blob(["a"]).stream(),
        close: () => events.push("close"),
    };
}

test("format routing and probe ordering", async () => {
    for (const [name, expected] of [
        ["a.7z", "7z"],
        ["a.rar", "rar"],
        ["a.zip", null],
        ["a.txt", null],
    ]) {
        const f = fixture(name);
        f.deps.probeHelper = async (format) => {
            f.events.push(`probe:${format}`);
            return { status: "ready" };
        };
        f.deps.createReader = (_blob, options) => {
            assert.equal(options.format, expected);
            return reader(f.events);
        };
        const phases = [];
        await f.run({ onProgress: ({ phase }) => phases.push(phase) });
        assert.equal(f.events[0], expected ? `probe:${expected}` : "fetch");
        assert.equal(phases[0], expected ? "helper-check" : "download");
        assert.equal(f.events.filter((v) => v === "close").length, 1);
    }
});

test("multi-volume names are rejected before probing or downloading", async () => {
    for (const name of [
        "a.part1.rar",
        "a.part01.RAR",
        "a.part2.rar",
        "a.r00",
        "a.R99",
        "a.7z.001",
        "a.ZIP.123",
        "a.z01",
    ]) {
        const f = fixture(name);
        f.deps.probeHelper = () => {
            throw new Error("unexpected probe");
        };
        await assert.rejects(f.run(), { code: "archive_multivolume" });
        assert.deepEqual(f.events, []);
    }
});

test("archive folder names strip one supported extension", () => {
    const folderName = vm.runInContext("archiveFolderName", context);
    for (const [name, expected] of [
        ["abc.zip", "abc"],
        ["abc.7z", "abc"],
        ["archive.tar.7z", "archive.tar"],
        ["A.RAR", "A"],
        ["archive.zip.rar", "archive.zip"],
        ["archive.tar", "archive.tar"],
    ])
        assert.equal(folderName(name, []), expected);
});

test("truncated helper stream fails real staging and retains the source", async () => {
    const f = fixture("x.7z");
    const root = {
        getDirectoryHandle: async () => ({}),
        removeEntry: async () => {},
    };
    f.deps.createStaging = (options) =>
        createArchiveStaging({
            ...options,
            storage: { getDirectory: async () => root },
            locks: {},
        });
    f.deps.createReader = () => ({
        list: async () => [{ ...one[0], size: 2 }],
        extract: () => new Blob(["a"]).stream(),
        close: () => f.events.push("close"),
    });
    await assert.rejects(f.run({ trashOriginal: true }), {
        message: "archive_staging_size_mismatch",
    });
    assert.deepEqual(f.uploaded, []);
    assert.ok(!f.events.includes("trash"));
    assert.ok(f.events.includes("close"));
});

test("default reader selects ZIP or helper", async () => {
    const zipReader = context.createZipReader;
    const helperReader = context.createHelperReader;
    try {
        for (const [name, expected] of [
            ["x.zip", null],
            ["x.7z", "7z"],
            ["x.rar", "rar"],
        ]) {
            const f = fixture(name);
            context.createZipReader = () => {
                assert.equal(expected, null);
                return reader(f.events);
            };
            context.createHelperReader = ({ blob }, options) => {
                assert.equal(options.format, expected);
                assert.equal(options.name, name);
                assert.ok(blob instanceof Blob);
                return reader(f.events);
            };
            await f.run();
            assert.equal(
                f.events.filter((event) => event === "close").length,
                1,
            );
        }
    } finally {
        context.createZipReader = zipReader;
        context.createHelperReader = helperReader;
    }
});

test("probe failures precede download", async () => {
    for (const [result, code] of [
        [{ status: "unreachable" }, "helper_missing"],
        [{ status: "outdated" }, "helper_outdated"],
        [{ status: "no_extractor" }, "no_extractor"],
        [{ status: "ready", formats: { rar: true } }, "no_extractor"],
        [{ status: "ready", busy: true }, "helper_busy"],
    ]) {
        const f = fixture("x.7z");
        f.deps.probeHelper = async () => result;
        await assert.rejects(f.run(), { code });
        assert.deepEqual(f.events, []);
    }
});

test("list errors preserve identity and clean up without trashing", async () => {
    for (const code of [
        "archive_unsafe",
        "corrupt",
        "unsupported",
        "too_large",
        "helper_busy",
        "timeout",
        "aborted",
    ]) {
        const f = fixture("x.rar");
        const error = Object.assign(new Error(code), { code });
        f.deps.createReader = () =>
            reader(f.events, async () => {
                throw error;
            });
        await assert.rejects(
            f.run({ trashOriginal: true }),
            (actual) => actual === error,
        );
        assert.deepEqual(f.events, ["fetch", "close", "dispose"]);
    }
});

test("abort during list closes the reader", async () => {
    const f = fixture("x.7z");
    const controller = new AbortController();
    f.deps.createReader = () =>
        reader(f.events, async () => {
            controller.abort();
            controller.signal.throwIfAborted();
        });
    await assert.rejects(f.run({ signal: controller.signal }), {
        name: "AbortError",
    });
    assert.deepEqual(f.events, ["fetch", "close", "dispose"]);
});

test("password request can be retried", async () => {
    const f = fixture("x.7z");
    f.deps.createReader = (_blob, options) =>
        reader(f.events, async () => {
            if (options.password !== "1234")
                throw Object.assign(new Error("password"), {
                    code: "zip_password",
                });
            return one;
        });
    await assert.rejects(f.run(), { code: "zip_password" });
    assert.equal((await f.run({ password: "1234" })).stored, 1);
    assert.equal(f.events.filter((v) => v === "close").length, 2);
});

process.env.CLOUDGRAM_HELPER_NO_START = "1";
process.env.CLOUDGRAM_ORIGINS = "https://cloudgram.test";
const { startHelper, findExtractors } = await import(
    "../../public/helper/cloudgram-helper.mjs"
);
const base = fs.mkdtempSync(path.join(process.cwd(), ".archive-helper-test-"));
let server;
after(async () => {
    if (server)
        await new Promise((resolve) => {
            server.closeAllConnections?.();
            server.close(resolve);
        });
    fs.rmSync(base, { recursive: true, force: true });
});

test("real helper extracts archives and handles passwords", async (t) => {
    const extractors = await findExtractors();
    if (!extractors.some((item) => item.canList))
        return t.skip("7-Zip unavailable");
    server = await startHelper({
        port: 0,
        deps: {
            jobBase: base,
            extractors,
            statfs: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
        },
    });
    const client = {
        fetch: (url, init) => {
            const target = new URL(url);
            target.port = server.address().port;
            return fetch(target, {
                ...init,
                headers: { ...init.headers, Origin: "https://cloudgram.test" },
            });
        },
    };
    for (const [name, password] of [
        ["test.7z"],
        ["test.rar"],
        ["enc.7z"],
        ["enc.7z", "1234"],
    ]) {
        await t.test(`${name} ${password || "no password"}`, async () => {
            const f = fixture(
                name,
                new Blob([
                    fs.readFileSync(`server/test/fixtures/extractor/${name}`),
                ]),
            );
            f.deps.probeHelper = () => probeExtractHelper(client);
            f.deps.createReader = (blob, options) =>
                createHelperReader({ blob }, { ...options, deps: client });
            const progress = [];
            const run = f.run({
                password,
                trashOriginal: true,
                onProgress: (item) => progress.push(item),
            });
            if (name === "enc.7z" && !password) {
                await assert.rejects(run, { code: "zip_password" });
                assert.ok(!f.events.includes("trash"));
            } else {
                const result = await run;
                assert.equal(result.stored, 2);
                assert.equal(result.sourceTrashed, true);
                assert.ok(
                    f.events.indexOf("trash") > f.events.lastIndexOf("upload"),
                );
                assert.ok(
                    progress.some(
                        (item) =>
                            item.phase === "helper-send" &&
                            item.sent === item.total,
                    ),
                );
                for (const item of f.uploaded) {
                    const text = await item.file.text();
                    assert.ok(["a.txt", "b.txt"].includes(item.name));
                    const expected =
                        item.name === "a.txt" ? "hello\r\n" : "xin chao\r\n";
                    assert.equal(text, expected);
                    assert.equal(item.file.size, Buffer.byteLength(expected));
                }
            }
            assert.deepEqual(
                fs.readdirSync(path.join(base, "cloudgram-helper-extract")),
                [],
            );
        });
    }
});
