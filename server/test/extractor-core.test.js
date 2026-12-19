import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
process.env.CLOUDGRAM_HELPER_NO_START = "1";
const {
    findExtractors,
    pickExtractor,
    parseListing,
    validateListing,
    buildExtractArgs,
    buildListArgs,
    runExtractor,
    classifyFailure,
    verifyExtracted,
    makeJobDir,
    removeJobDir,
} = await import("../../public/helper/cloudgram-helper.mjs");

const fixture = (name) =>
    fileURLToPath(new URL(`./fixtures/extractor/${name}`, import.meta.url));
const parseFixture = (name) =>
    parseListing(fs.readFileSync(fixture(name), "utf8"));
const entry = (name, extra = {}) => ({
    path: name,
    rawPath: name,
    size: 1,
    ...extra,
});
const validate = (entries, options = {}) =>
    validateListing({ entries }, { archiveSize: 100, ...options });

for (const [name, expected] of [
    [
        "list-7z-plain.txt",
        [
            ["sub", 0, true],
            ["a.txt", 7, false],
            ["sub/b.txt", 10, false],
        ],
    ],
    [
        "list-rar5-plain.txt",
        [
            ["src/a.txt", 7, false],
            ["src/sub/b.txt", 10, false],
            ["src/sub", 0, true],
        ],
    ],
    [
        "list-7z-encrypted-files.txt",
        [
            ["sub", 0, true],
            ["a.txt", 7, false],
            ["sub/b.txt", 10, false],
        ],
    ],
])
    test(`parse ${name}`, () => {
        const listing = parseFixture(name);
        assert.deepEqual(
            listing.entries.map(({ path, size, isDir }) => [path, size, isDir]),
            expected,
        );
        assert.equal(listing.headerEncrypted, false);
        assert.equal(
            listing.entries.filter((e) => e.encrypted).length,
            name.includes("encrypted") ? 2 : 0,
        );
    });

test("reject hostile listings", () => {
    const cases = [
        [
            "too_many_entries",
            [entry("a"), entry("b")],
            { limits: { entries: 1 } },
        ],
        ["too_large", [entry("a", { size: 10 })], { limits: { totalSize: 9 } }],
        [
            "ratio",
            [entry("a", { size: 10 })],
            { archiveSize: 1, limits: { ratioThreshold: 0, ratio: 2 } },
        ],
        ["too_deep", [entry("a/b")], { limits: { depth: 1 } }],
        ["link", [entry("a", { isSymlink: true })]],
        ["stream", [entry("file:stream")]],
        ["needs_password", [entry("a", { encrypted: true })]],
        ["duplicate_path", [entry("A"), entry("a")]],
    ];
    for (const [code, entries, options] of cases)
        assert.equal(validate(entries, options).code, code);
    for (const name of [
        "",
        "/a",
        "\\\\host\\a",
        "C:/a",
        "a/../b",
        "a/CON.txt",
        "a/b.",
        "a/b ",
        "a/\u0001",
        "a\\b",
    ])
        assert.equal(validate([entry(name)]).code, "unsafe_path", name);
    assert.deepEqual(validate([entry("a")]), { ok: true });
    assert.deepEqual(
        validate([entry("a", { encrypted: true })], { password: "1234" }),
        { ok: true },
    );
});

test("listing flags links and streams", () => {
    for (const [field, flag] of [
        ["Symbolic Link = target", "isSymlink"],
        ["Hard Link = target", "isHardlink"],
        ["Copy Link = target", "isHardlink"],
        ["Alternate Stream = +", "isAlternateStream"],
        ["Attributes = lrwxrwxrwx", "isSymlink"],
        ["Attributes = L", "isSymlink"],
    ]) {
        const parsed = parseListing(
            `Type = 7z\n----------\nPath = file\nSize = 1\n${field}\n`,
        );
        assert.equal(parsed.entries[0][flag], true, field);
    }
});

test("argv and failure classification", () => {
    const extractor = { id: "7z", path: "7z" };
    const spec = buildExtractArgs(extractor, {
        archivePath: "-a.7z",
        outDir: "a b",
        password: "secret",
    });
    assert.deepEqual(spec.args.slice(-2), ["--", "-a.7z"]);
    assert.ok(spec.args.includes("-oa b"));
    assert.ok(!spec.args.join(" ").includes("secret"));
    assert.equal(spec.passwordViaStdin, true);
    assert.deepEqual(
        buildListArgs(extractor, { archivePath: "-a" }).args.slice(-2),
        ["--", "-a"],
    );
    for (const [stderr, result] of [
        ["Data Error in encrypted file. Wrong password?", "wrong_password"],
        ["Break signaled", "needs_password"],
        ["Enter password (will not be echoed):", "needs_password"],
        ["unsupported method", "unsupported"],
        ["CRC failed", "corrupt"],
        ["other", "unknown"],
    ])
        assert.equal(classifyFailure({ code: 2, stderr }), result);
});

test("verify extracted files and guard removal", (t) => {
    const job = makeJobDir();
    t.after(() => removeJobDir(job.root));
    const listing = { entries: [entry("a", { size: 3 })] };
    fs.writeFileSync(path.join(job.outDir, "a"), "abc");
    assert.equal(verifyExtracted(job.outDir, listing).ok, true);
    fs.writeFileSync(path.join(job.outDir, "extra"), "x");
    assert.equal(verifyExtracted(job.outDir, listing).ok, false);
    fs.rmSync(path.join(job.outDir, "extra"));
    fs.writeFileSync(path.join(job.outDir, "a"), "x");
    assert.equal(verifyExtracted(job.outDir, listing).ok, false);
    fs.rmSync(path.join(job.outDir, "a"));
    try {
        fs.symlinkSync(os.tmpdir(), path.join(job.outDir, "link"), "dir");
        assert.equal(verifyExtracted(job.outDir, listing).ok, false);
    } catch (error) {
        if (!["EPERM", "EACCES"].includes(error.code)) throw error;
        t.diagnostic("Symlink creation unavailable");
    }
    assert.throws(() => removeJobDir(os.tmpdir()));
});

test("discovery prefers fixed candidates", async () => {
    const execFile = (cmd, args, options, cb) =>
        cb(
            cmd.includes("7-Zip") ? null : new Error("absent"),
            "7-Zip 26.06\nFormats:\n 0 C...F w...0  7z       7z\n 0 ...F  Rar5     rar\nCodecs:\n",
            "",
        );
    const found = await findExtractors(
        { ProgramFiles: "C:/Program Files" },
        { execFile },
    );
    assert.equal(pickExtractor(found, "7z").id, "7z");
    assert.equal(pickExtractor(found, "rar").id, "7z");
    assert.equal(pickExtractor(found, "zip"), null);
});

const extractors = await findExtractors();
const seven = extractors.find((item) => item.id === "7z");
for (const name of ["test.7z", "test.rar", "solid.7z", "enc.7z"])
    test(`integration ${name}`, { skip: !seven }, async (t) => {
        const job = makeJobDir();
        t.after(() => removeJobDir(job.root));
        const archivePath = fixture(name);
        const listed = await runExtractor(
            buildListArgs(seven, { archivePath }),
            { timeoutMs: 10000 },
        );
        assert.equal(listed.code, 0, listed.stderr);
        const listing = parseListing(listed.stdout);
        const password = name === "enc.7z" ? "1234" : undefined;
        assert.deepEqual(
            validateListing(listing, {
                archiveSize: fs.statSync(archivePath).size,
                password,
            }),
            { ok: true },
        );
        const result = await runExtractor(
            buildExtractArgs(seven, { archivePath, outDir: job.outDir }),
            { password, timeoutMs: 10000 },
        );
        assert.equal(result.code, 0, result.stderr);
        const verified = verifyExtracted(job.outDir, listing);
        assert.equal(verified.ok, true, JSON.stringify(verified));
        const prefix = name === "test.rar" ? "src/" : "";
        assert.match(
            fs.readFileSync(verified.files[`${prefix}a.txt`].abs, "utf8"),
            /^hello\r?\n$/,
        );
        assert.match(
            fs.readFileSync(verified.files[`${prefix}sub/b.txt`].abs, "utf8"),
            /^xin chao\r?\n$/,
        );
    });

test("PATH discovery ignores relative entries and stores absolute paths", async () => {
    const directory = path.resolve("trusted-extractor-path");
    const seen = [];
    const found = await findExtractors(
        { PATH: [".", "relative", directory].join(path.delimiter) },
        {
            statSync: (file) => ({
                isFile: () =>
                    path.dirname(file) === directory &&
                    /^7z(?:\.exe)?$/.test(path.basename(file)),
            }),
            execFile: (file, args, options, cb) => {
                seen.push(file);
                cb(
                    null,
                    "7-Zip\nFormats:\n 0 C...F w...0  7z       7z\nCodecs:\n",
                    "",
                );
            },
        },
    );
    assert.equal(found.length, 1);
    assert.ok(path.isAbsolute(found[0].path));
    assert.deepEqual(seen, [found[0].path]);
});

test("extractor rejects framed passwords before spawning", async () => {
    let spawned = false;
    await assert.rejects(
        runExtractor(
            { command: "unused", args: [] },
            { password: "a\nb" },
            {
                spawn: () => {
                    spawned = true;
                },
            },
        ),
        /unsupported characters/,
    );
    assert.equal(spawned, false);
});

test("integration wrong and missing passwords", { skip: !seven }, async (t) => {
    const job = makeJobDir();
    t.after(() => removeJobDir(job.root));
    const wrong = await runExtractor(
        buildExtractArgs(seven, {
            archivePath: fixture("enc.7z"),
            outDir: job.outDir,
        }),
        { password: "wrong", timeoutMs: 10000 },
    );
    assert.equal(classifyFailure(wrong), "wrong_password");
    const missing = await runExtractor(
        buildListArgs(seven, { archivePath: fixture("enchdr.7z") }),
        { timeoutMs: 10000 },
    );
    assert.equal(classifyFailure(missing), "needs_password");
});
