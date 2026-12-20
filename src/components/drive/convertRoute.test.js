import test from "node:test";
import assert from "node:assert/strict";
import { needsHelperConvert } from "./convertRoute.js";

const limit = 300 * 1024 * 1024;
const options = { localHelper: true, limitMiB: 300 };
const video = { name: "movie.avi", file_id: 1, size: limit + 1 };

test("uses the browser at the limit and the helper one byte over", () => {
    assert.equal(
        needsHelperConvert({ ...video, size: limit }, "video", options),
        false,
    );
    assert.equal(needsHelperConvert(video, "video", options), true);
});

test("does not route unsupported cases to the helper", () => {
    assert.equal(
        needsHelperConvert({ ...video, name: "movie.mp4" }, "video", options),
        false,
    );
    assert.equal(needsHelperConvert(video, "audio", options), false);
    assert.equal(
        needsHelperConvert({ ...video, file_id: null }, "video", options),
        false,
    );
    assert.equal(
        needsHelperConvert(video, "video", { ...options, localHelper: false }),
        false,
    );
    assert.equal(
        needsHelperConvert({ ...video, size: undefined }, "video", options),
        false,
    );
});
