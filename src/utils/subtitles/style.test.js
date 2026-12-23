import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_STYLE, validStyle, styleCss, stepSize } from "./style.js";

test("validates each style field independently", () => {
    assert.deepEqual(validStyle({ size: 150, color: "junk", opacity: 25 }), {
        ...DEFAULT_STYLE,
        size: 150,
        opacity: 25,
    });
    assert.deepEqual(validStyle(null), DEFAULT_STYLE);
});
test("generates CSS and steps within size bounds", () => {
    const css = styleCss({
        ...DEFAULT_STYLE,
        size: 200,
        opacity: 50,
        backgroundOpacity: 0,
    });
    assert.equal(
        css.fontSize,
        "calc(clamp(13px, min(4.8cqh, 3cqw), 48px) * 2)",
    );
    assert.equal(css.color, "rgba(255, 255, 255, 0.5)");
    assert.equal(css.backgroundColor, "rgba(8, 8, 8, 0)");
    assert.equal(stepSize(100, 1), 125);
    assert.equal(stepSize(50, -1), 50);
    assert.equal(stepSize(300, 1), 300);
});
