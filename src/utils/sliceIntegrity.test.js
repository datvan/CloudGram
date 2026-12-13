import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
    ALG,
    isEnabled,
    hashPart,
    combineParts,
    compareSlices,
    summarize,
} from "./sliceIntegrity.js";

const hex = (bytes) =>
    Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

test("hashPart follows SHA-256 vectors", async () => {
    assert.equal(
        hex(await hashPart(new Uint8Array())),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    assert.equal(
        hex(await hashPart(new TextEncoder().encode("abc"))),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    assert.equal(ALG, "sha256-parts-512k");
});

test("combineParts preserves order and is deterministic", async () => {
    const a = await hashPart(new TextEncoder().encode("a"));
    const b = await hashPart(new TextEncoder().encode("b"));
    const combined = await combineParts([a, b]);
    assert.equal(combined, hex(await hashPart(new Uint8Array([...a, ...b]))));
    assert.equal(await combineParts([a, b]), combined);
    assert.notEqual(await combineParts([b, a]), combined);
});

test("compareSlices checks sizes, hashes, lengths and indices", () => {
    const records = [
        { size: 3, partsHash: "abc" },
        { size: 5, partsHash: "def" },
    ];
    const observed = [
        { index: 0, size: 3, partsHash: "abc" },
        { index: 1, size: 5, partsHash: "def" },
    ];
    assert.deepEqual(compareSlices(records, observed.toReversed()), {
        ok: true,
        badSlices: [],
        reason: "",
    });
    assert.deepEqual(
        compareSlices(records, [{ ...observed[0], size: 4 }, observed[1]]),
        { ok: false, badSlices: [1], reason: "Slice 1 mismatch" },
    );
    assert.deepEqual(
        compareSlices(records, [
            observed[0],
            { ...observed[1], partsHash: "wrong" },
        ]).badSlices,
        [2],
    );
    assert.equal(
        compareSlices(
            [{ size: 3 }],
            [{ index: 0, size: 3, partsHash: "other" }],
        ).ok,
        true,
    );
    assert.equal(
        compareSlices(records, [observed[0], { index: 1, size: 5 }]).ok,
        true,
    );
    assert.deepEqual(compareSlices(records, [observed[0]]).badSlices, [2]);
    assert.deepEqual(compareSlices([records[0]], observed).badSlices, [2]);
    assert.deepEqual(
        compareSlices(records, [observed[0], { index: 2, size: 5 }]).badSlices,
        [2],
    );
    assert.deepEqual(
        compareSlices(records, [observed[0], observed[0]]).badSlices,
        [1, 2],
    );
});

test("summarize reports hash coverage", () => {
    assert.equal(summarize([]), "unverified");
    assert.equal(summarize([{ size: 1 }]), "unverified");
    assert.equal(summarize([{ partsHash: "a" }, { size: 1 }]), "partial");
    assert.equal(summarize([{ partsHash: "a" }, { partsHash: "b" }]), "hashed");
    assert.equal(summarize([{ partsHash: "a", alg: "other" }]), "unverified");
});

test("different algorithms skip hash comparisons but still check size", () => {
    for (const [recordAlg, observedAlg] of [
        ["other", ALG],
        [ALG, "other"],
        [undefined, "other"],
    ]) {
        const record = { size: 3, partsHash: "a", alg: recordAlg };
        const item = { index: 0, size: 3, partsHash: "b", alg: observedAlg };
        assert.equal(compareSlices([record], [item]).ok, true);
        assert.deepEqual(
            compareSlices([record], [{ ...item, size: 4 }]).badSlices,
            [1],
        );
    }
    assert.deepEqual(
        compareSlices(
            [{ size: 3, partsHash: "a", alg: ALG }],
            [{ index: 0, size: 3, partsHash: "b", alg: ALG }],
        ).badSlices,
        [1],
    );
});

test("flag defaults on in Node and only string zero disables it", async () => {
    assert.equal(isEnabled(), true);
    const source = await readFile(
        new URL("./sliceIntegrity.js", import.meta.url),
        "utf8",
    );
    for (const [value, enabled] of [
        ["0", false],
        ["1", true],
        ["other", true],
    ]) {
        const code = source.replace(
            "import.meta.env?.VITE_FEATURE_SLICE_INTEGRITY",
            JSON.stringify(value),
        );
        const module = await import(
            `data:text/javascript,${encodeURIComponent(code)}`
        );
        assert.equal(module.isEnabled(), enabled);
    }
});
