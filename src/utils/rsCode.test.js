import test from "node:test";
import assert from "node:assert/strict";
import { inv, mul, mulTable } from "./gf256.js";
import {
    encodeColumn,
    parityMatrix,
    rebuildColumn,
    RsError,
} from "./rsCode.js";

const bytes = (values) => Uint8Array.from(values);

test("permanent format reference values", () => {
    let power = 1;
    const powers = [];
    for (let i = 0; i < 8; i++) {
        powers.push(power);
        power = mul(power, 2);
    }
    assert.deepEqual(powers, [1, 2, 4, 8, 16, 32, 64, 128]);
    assert.equal(inv(2), 142);
    assert.equal(mul(0x57, 0x83), 49);
    assert.strictEqual(mulTable(7), mulTable(7));
    assert.deepEqual(
        parityMatrix(3, 2).map((row) => Array.from(row)),
        [
            [1, 1, 1],
            [245, 143, 166],
        ],
    );
    assert.deepEqual(
        parityMatrix(4, 2).map((row) => Array.from(row)),
        [
            [1, 1, 1, 1],
            [245, 143, 166, 70],
        ],
    );
    const data = [
        [1, 2, 3, 4, 5],
        [10, 20, 30],
        [255, 0, 128, 7, 9, 11, 13],
    ].map(bytes);
    assert.deepEqual(
        Array.from(encodeColumn(data, 1)[0]),
        [244, 22, 157, 3, 12, 11, 13],
    );
    assert.deepEqual(
        Array.from(encodeColumn(data, 2)[1]),
        [54, 233, 234, 166, 249, 174, 93],
    );
    assert.deepEqual(
        Array.from(
            encodeColumn([bytes([0, 0, 0, 0]), bytes([1, 1, 1, 1])], 1)[0],
        ),
        [1, 1, 1, 1],
    );
});

test("all entries and two by two minors are nonzero", () => {
    for (const k of [2, 3, 10, 50, 253]) {
        const [a, b] = parityMatrix(k, 2);
        for (let i = 0; i < k; i++) {
            assert.ok(a[i] && b[i]);
            for (let j = i + 1; j < k; j++)
                assert.notEqual(mul(a[i], b[j]) ^ mul(a[j], b[i]), 0);
        }
    }
    assert.throws(() => parityMatrix(254, 2), RangeError);
});

let seed = 0x7219ab34;
function random(max) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
}

function verify(data, m, erased) {
    const k = data.length;
    const parity = encodeColumn(data, m);
    const length = parity[0].length;
    const parts = data.slice();
    for (const index of erased) {
        if (index < k) parts[index] = null;
        else parity[index - k] = null;
    }
    const rebuilt = rebuildColumn({ k, m, parts, parity, length });
    for (let i = 0; i < k; i++) {
        if (parts[i] !== null) assert.strictEqual(rebuilt[i], data[i]);
        else {
            const expected = new Uint8Array(length);
            expected.set(data[i]);
            assert.deepEqual(rebuilt[i], expected);
        }
    }
}

test("seeded erasures recover unequal and empty shards", () => {
    for (let run = 0; run < 45; run++) {
        const k = run < 5 ? run + 2 : 2 + random(39);
        for (const m of [1, 2]) {
            const data = Array.from({ length: k }, () =>
                Uint8Array.from({ length: random(20) }, () => random(256)),
            );
            verify(data, m, []);
            const total = k + m;
            if (k <= 6) {
                for (let i = 0; i < total; i++) {
                    verify(data, m, [i]);
                    if (m === 2)
                        for (let j = i + 1; j < total; j++)
                            verify(data, m, [i, j]);
                }
            } else {
                for (let i = 0; i < 30; i++) {
                    const first = random(total);
                    const second = (first + 1 + random(total - 1)) % total;
                    verify(
                        data,
                        m,
                        m === 1 || i % 2 ? [first] : [first, second],
                    );
                }
            }
        }
    }
});

test("different columns can lose different shards", () => {
    const data = Array.from({ length: 5 }, () =>
        Uint8Array.from({ length: 64 }, () => random(256)),
    );
    for (let column = 0; column < 4; column++) {
        const chunks = data.map((part) =>
            part.subarray(column * 16, (column + 1) * 16),
        );
        verify(chunks, 2, [column, (column + 2) % 7]);
    }
});

test("erasure limit, dimensions and zero padding", () => {
    const data = [bytes([1, 2, 3]), bytes([4]), bytes([])];
    assert.deepEqual(encodeColumn(data, 1), [bytes([5, 2, 3])]);
    assert.equal(encodeColumn([bytes([]), bytes([])], 1)[0].length, 0);
    assert.deepEqual(
        encodeColumn([bytes([9, 1, 2]).subarray(1), bytes([3])], 1),
        [bytes([2, 2])],
    );
    const unaligned = bytes([9, 4, 5]).subarray(1);
    const restored = rebuildColumn({
        k: 1,
        m: 1,
        parts: [null],
        parity: [unaligned],
        length: 2,
    });
    assert.deepEqual(restored[0], bytes([4, 5]));
    assert.throws(
        () =>
            rebuildColumn({
                k: 3,
                m: 1,
                parts: [null, null, data[2]],
                parity: [bytes([0])],
                length: 3,
            }),
        (error) =>
            error instanceof RsError &&
            error.code === "TOO_MANY_ERASURES" &&
            error.missing === 2 &&
            error.m === 1,
    );
    assert.throws(() => parityMatrix(255, 1), RangeError);
    assert.throws(() => parityMatrix(0, 1), RangeError);
});
