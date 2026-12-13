import test from "node:test";
import assert from "node:assert/strict";
import {
    PARITY_NAME_PREFIX,
    INDEX_NAME_PREFIX,
    PARITY_CAPTION,
    INDEX_CAPTION,
    buildParityName,
    buildIndexName,
    buildCaption,
    isRecoveryDocument,
    parityMessageIdsOf,
    allMessageIdsOf,
    validateParity,
} from "./recoveryIds.js";

const uuid = "12345678-1234-4abc-8def-123456789abc";
const other = "12345678-1234-4abc-adef-123456789abc";
const valid = () => ({
    v: 1,
    alg: "rs256-cauchy",
    k: 3,
    m: 1,
    partSize: 524288,
    shardSize: 100,
    uuid,
    parts: [{ id: 10, size: 100 }],
    indexId: 11,
});

test("recovery names and captions require both matching identity and marker", () => {
    assert.equal(PARITY_NAME_PREFIX, "cloudgram-parity-v1-");
    assert.equal(INDEX_NAME_PREFIX, "cloudgram-recovery-index-v1-");
    assert.equal(PARITY_CAPTION, "cgparity1");
    assert.equal(INDEX_CAPTION, "cgrindex1");
    const parity = buildParityName(uuid, 1);
    const index = buildIndexName(uuid);
    assert.equal(parity, `cloudgram-parity-v1-${uuid}-001.bin`);
    assert.equal(index, `cloudgram-recovery-index-v1-${uuid}.bin`);
    assert.equal(buildCaption("parity", uuid), `cgparity1 ${uuid}`);
    assert.equal(buildCaption("index", uuid), `cgrindex1 ${uuid}`);
    assert.equal(
        isRecoveryDocument(parity, buildCaption("parity", uuid)),
        "parity",
    );
    assert.equal(
        isRecoveryDocument(index, buildCaption("index", uuid)),
        "index",
    );
    for (const [name, caption] of [
        [parity, ""],
        ["", buildCaption("parity", uuid)],
        [parity, buildCaption("parity", other)],
        [index, buildCaption("parity", uuid)],
        [`cgb-${uuid}.bin`, buildCaption("index", uuid)],
        [`cloudgram-quick-key-v1-${uuid}.bin`, buildCaption("parity", uuid)],
        [buildParityName(uuid, 0), buildCaption("parity", uuid)],
    ])
        assert.equal(isRecoveryDocument(name, caption), null);
});

test("recovery names accept underscore and mixed separators with exact captions", () => {
    const index = buildIndexName(uuid).replaceAll("-", "_");
    const parity = buildParityName(uuid, 1).replaceAll("-", "_");
    assert.equal(
        isRecoveryDocument(index, buildCaption("index", uuid)),
        "index",
    );
    assert.equal(
        isRecoveryDocument(parity, buildCaption("parity", uuid)),
        "parity",
    );
    assert.equal(
        isRecoveryDocument(
            `cloudgram-recovery_index-v1_${uuid}.bin`,
            buildCaption("index", uuid),
        ),
        "index",
    );
    assert.equal(isRecoveryDocument(index, "wrong"), null);
    assert.equal(isRecoveryDocument(index, ""), null);
    assert.equal(isRecoveryDocument(index, buildCaption("index", other)), null);
});

test("parity IDs include retired IDs, filter invalid values and deduplicate", () => {
    assert.deepEqual(
        parityMessageIdsOf({
            parity: {
                parts: [{ id: 1 }, { id: 2 }, { id: -1 }, null],
                indexId: 2,
                retired: [3, 1, 0, 1.5, Infinity, "4"],
            },
        }),
        [1, 2, 3],
    );
    for (const record of [
        null,
        {},
        { parity: null },
        { parity: {} },
        { parity: { parts: {}, retired: [] } },
        { parity: { parts: [], retired: 3 } },
    ])
        assert.deepEqual(parityMessageIdsOf(record), []);
});

test("all IDs preserve existing data and media derivation without parity", () => {
    assert.deepEqual(allMessageIdsOf({ file_id: 1 }), [1]);
    assert.deepEqual(
        allMessageIdsOf({ file_id: 1, parts: [{ id: 1 }, { id: 2 }] }),
        [1, 2],
    );
    assert.deepEqual(
        allMessageIdsOf({
            file_id: 1,
            thumbnail: 3,
            thumbnailBlob: { message: 4 },
            storyboard: { message: 5 },
        }),
        [1, 3, 4, 5],
    );
    assert.deepEqual(
        allMessageIdsOf({
            file_id: 1,
            thumbnail: 2,
            parity: { parts: [{ id: 2 }], indexId: 3, retired: [1, 4] },
        }),
        [1, 2, 3, 4],
    );
});

test("validate parity shape and format bounds", () => {
    assert.deepEqual(validateParity(valid()), { ok: true, reason: null });
    assert.equal(
        validateParity({
            ...valid(),
            m: 2,
            parts: [
                {
                    id: 10,
                    size: 100,
                    partsHash: "hash",
                    alg: "sha256-parts-512k",
                    hashSource: "upload",
                },
                { id: 12, size: 100 },
            ],
            retired: [13],
            indexHash: "hash",
        }).ok,
        true,
    );
    for (const bad of [
        null,
        {},
        { ...valid(), v: 2 },
        { ...valid(), alg: "other" },
        { ...valid(), k: 1 },
        { ...valid(), k: 255 },
        { ...valid(), m: 3 },
        { ...valid(), partSize: 1 },
        { ...valid(), shardSize: 0 },
        { ...valid(), uuid: uuid.toUpperCase() },
        { ...valid(), uuid: uuid.replace("4abc", "1abc") },
        { ...valid(), parts: [] },
        { ...valid(), parts: [{ id: 0, size: 100 }] },
        { ...valid(), parts: [{ id: 10, size: 99 }] },
        { ...valid(), indexId: 0 },
        { ...valid(), retired: [NaN] },
    ]) {
        const result = validateParity(bad);
        assert.equal(result.ok, false);
        assert.equal(typeof result.reason, "string");
    }
});
