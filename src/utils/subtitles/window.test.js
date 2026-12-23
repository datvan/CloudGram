import { test } from "node:test";
import assert from "node:assert/strict";
import { subtitleWindow } from "./window.js";

test("plans initial, extension and seek windows", () => {
    assert.deepEqual(subtitleWindow(4, null), {
        from: 4,
        to: 19,
        replace: true,
    });
    const loaded = { from: 0, to: 64 };
    assert.equal(subtitleWindow(43, loaded), null);
    assert.deepEqual(subtitleWindow(44, loaded), {
        from: 64,
        to: 74,
        replace: false,
    });
    assert.deepEqual(subtitleWindow(200, loaded), {
        from: 200,
        to: 215,
        replace: true,
    });
    assert.deepEqual(subtitleWindow(2, { from: 20, to: 90 }), {
        from: 2,
        to: 17,
        replace: true,
    });
    const first = subtitleWindow(4, null);
    const extension = subtitleWindow(4, first);
    assert.deepEqual(extension, { from: 19, to: 34, replace: false });
    assert.equal(
        subtitleWindow(4, { from: first.from, to: extension.to }),
        null,
    );
    assert.deepEqual(subtitleWindow(64, loaded), {
        from: 64,
        to: 79,
        replace: true,
    });
});
