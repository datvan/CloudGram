import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBrowser, taskXml } from "./night-scanner.mjs";

test("scheduled task runs node through headless conhost", () => {
    const escape = (value) =>
        value
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll('"', "&quot;");
    const command = escape(
        join(process.env.SystemRoot, "System32", "conhost.exe"),
    );
    const node = escape(process.execPath);
    const script = escape(
        fileURLToPath(new URL("./night-scanner.mjs", import.meta.url)),
    );
    assert.ok(
        taskXml().includes(
            `<Exec><Command>${command}</Command><Arguments>--headless &quot;${node}&quot; &quot;${script}&quot; run</Arguments>`,
        ),
    );
});

test(
    "dedicated hidden Chrome enables scheduler through UI and closes without user tabs",
    { timeout: 25000 },
    async () => {
        let enabled = false;
        const server = createServer((req, res) => {
            if (req.url === "/enabled") {
                enabled = true;
                res.end("ok");
                return;
            }
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(
                `<!doctype html><meta charset="utf-8"><button onclick="document.querySelector('[role=dialog]').hidden=false">Tìm file trùng</button><div role="dialog" hidden><label><input type="checkbox" onchange="fetch('/enabled')">Tự quét toàn thư viện</label><p>Đang quét đêm: 2/2 file.</p></div><script>document.querySelector('button').onclick=()=>document.querySelector('[role=dialog]').removeAttribute('hidden');</script>`,
            );
        });
        await new Promise((done) => server.listen(0, "127.0.0.1", done));
        const directory = await mkdtemp(join(tmpdir(), "cg-night-test-"));
        try {
            const result = await runBrowser({
                directory,
                url: `http://127.0.0.1:${server.address().port}`,
                test: true,
            });
            assert.equal(result.state, "scheduled");
            assert.equal(enabled, true);
            assert.deepEqual(result.summary, ["Đang quét đêm: 2/2 file."]);
            assert.equal(
                (
                    await readFile(join(directory, "status.json"), "utf8")
                ).includes("scheduled"),
                true,
            );
            await assert.rejects(readFile(join(directory, "running.lock")), {
                code: "ENOENT",
            });
        } finally {
            server.closeAllConnections();
            await new Promise((done) => server.close(done));
            // Chrome may take a moment to release its profile after Browser.close.
            await rm(directory, {
                recursive: true,
                force: true,
                maxRetries: 10,
                retryDelay: 200,
            });
        }
    },
);
