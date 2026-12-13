import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import test from "node:test";

test("integrity and protection rows have distinct prefixed keys", async () => {
    const source = await readFile(
        new URL("../components/drive/DetailsPanel.jsx", import.meta.url),
        "utf8",
    );
    const keys = ["IntegrityRow", "ProtectionRow"].map((name) => {
        const mounts = [
            ...source.matchAll(new RegExp(`<${name}\\b[\\s\\S]*?/>`, "g")),
        ];
        assert.equal(mounts.length, 1, `expected one ${name} mount`);
        const key = mounts[0][0].match(/\bkey=\{(`[^`]*`|[^}]+)\}/);
        assert.ok(key, `expected a key on ${name}`);
        return key[1];
    });
    assert.equal(new Set(keys).size, keys.length);
    assert.match(keys[0], /^`integrity-\$\{single\.id\}`$/);
    assert.match(keys[1], /^`protection-\$\{single\.id\}`$/);
});
