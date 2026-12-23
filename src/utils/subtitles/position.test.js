import test from "node:test";
import assert from "node:assert/strict";
import {
    validPosition,
    clampBlock,
    locateBlock,
    saveBlock,
} from "./position.js";

const player = { width: 1000, height: 500 };
const block = { width: 200, height: 40 };

test("rejects invalid saved positions", () => {
    for (const value of [
        null,
        {},
        { x: NaN, y: 0, edge: "top" },
        { x: 1.1, y: 0, edge: "top" },
        { x: 0, y: -1, edge: "bottom" },
        { x: 0, y: 0, edge: "left" },
    ])
        assert.equal(validPosition(value), null);
    assert.deepEqual(
        validPosition({ x: 0.4, y: 0.8, edge: "bottom", extra: 1 }),
        { x: 0.4, y: 0.8, edge: "bottom" },
    );
});

test("clamps edges and keeps bottom or top anchored as cues change", () => {
    assert.deepEqual(clampBlock(-10, 900, player, block), {
        left: 0,
        top: 460,
    });
    const bottom = saveBlock(900, 450, player, block);
    assert.deepEqual(bottom, { x: 0.9, y: 0.98, edge: "bottom" });
    assert.deepEqual(locateBlock(bottom, player, { width: 400, height: 80 }), {
        left: 600,
        top: 410,
    });
    const top = saveBlock(100, 20, player, block);
    assert.deepEqual(top, { x: 0.2, y: 0.04, edge: "top" });
    assert.equal(locateBlock(top, player, { width: 200, height: 80 }).top, 20);
    assert.deepEqual(locateBlock(top, { width: 300, height: 100 }, block), {
        left: 0,
        top: 4,
    });
});

test("lifts overlapping captions only while controls are visible", () => {
    assert.deepEqual(locateBlock(null, player, block), { left: 400, top: 450 });
    assert.deepEqual(locateBlock(null, player, block, 80), {
        left: 400,
        top: 380,
    });
    const saved = { x: 0.5, y: 0.98, edge: "bottom" };
    assert.equal(locateBlock(saved, player, block, 80).top, 380);
    assert.equal(locateBlock(saved, player, block, 0).top, 450);
    assert.equal(
        locateBlock({ x: 0.5, y: 0.1, edge: "top" }, player, block, 80).top,
        50,
    );
});
