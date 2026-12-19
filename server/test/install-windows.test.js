import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const script = path.join(root, "public/helper/install-windows.ps1");
const source = path.join(root, "public/helper/cloudgram-helper.mjs");
const available =
    process.platform === "win32" &&
    !spawnSync("powershell.exe", ["-NoProfile", "-Command", "exit 0"]).error;
const psQuote = (value) => `'${value.replaceAll("'", "''")}'`;

test("installer source and dist-style content are ASCII without a BOM", () => {
    const sourceBytes = fs.readFileSync(script);
    const distBytes = Buffer.from(
        sourceBytes
            .toString("utf8")
            .replaceAll("__CLOUDGRAM_ORIGIN__", "https://example.com"),
    );
    for (const bytes of [sourceBytes, distBytes]) {
        assert.notEqual(bytes[0], 0xef);
        assert.ok(bytes.every((byte) => byte < 0x80));
    }
});

for (const contentType of [
    "application/octet-stream",
    "text/plain",
    "text/plain; charset=utf-8",
]) {
    test(
        `piped installer and uninstall with ${contentType}`,
        { skip: !available },
        async () => {
            const temp = fs.mkdtempSync(
                path.join(os.tmpdir(), "cloudgram install "),
            );
            const install = path.join(temp, "helper files");
            const startup = path.join(temp, "startup files");
            const helper = path.join(install, "cloudgram-helper.mjs");
            const lnk = path.join(startup, "CloudGram Helper.lnk");
            const server = http.createServer((_req, res) => {
                res.writeHead(200, { "Content-Type": contentType });
                res.end(
                    fs
                        .readFileSync(script, "utf8")
                        .replaceAll(
                            "__CLOUDGRAM_ORIGIN__",
                            `http://127.0.0.1:${server.address().port}`,
                        ),
                );
            });
            const env = {
                ...process.env,
                CLOUDGRAM_INSTALL_DIR: install,
                CLOUDGRAM_STARTUP_DIR: startup,
                CLOUDGRAM_SOURCE_FILE: source,
                CLOUDGRAM_NO_START: "1",
                CLOUDGRAM_UNINSTALL: "0",
            };
            try {
                server.listen(0, "127.0.0.1");
                await once(server, "listening");
                const run = async (extra = {}) => {
                    const child = spawn(
                        "powershell.exe",
                        [
                            "-NoProfile",
                            "-Command",
                            `irm http://127.0.0.1:${
                                server.address().port
                            }/install-windows.ps1 | iex`,
                        ],
                        { env: { ...env, ...extra } },
                    );
                    let output = "";
                    child.stdout.on("data", (data) => (output += data));
                    child.stderr.on("data", (data) => (output += data));
                    const [status] = await once(child, "close");
                    assert.equal(status, 0, output);
                };
                await run();
                assert.ok(fs.existsSync(helper));
                assert.ok(fs.existsSync(lnk));
                await run({ CLOUDGRAM_UNINSTALL: "1" });
                assert.equal(fs.existsSync(helper), false);
                assert.equal(fs.existsSync(lnk), false);
            } finally {
                await new Promise((resolve) => server.close(resolve));
                fs.rmSync(temp, { recursive: true, force: true });
            }
        },
    );
}

test(
    "Windows installer, repeat installation, iex and uninstall",
    { skip: !available },
    () => {
        const temp = fs.mkdtempSync(
            path.join(os.tmpdir(), "cloudgram install "),
        );
        const install = path.join(temp, "helper files");
        const startup = path.join(temp, "startup files");
        const helper = path.join(install, "cloudgram-helper.mjs");
        const vbs = path.join(install, "cloudgram-helper-run.vbs");
        const lnk = path.join(startup, "CloudGram Helper.lnk");
        const env = {
            ...process.env,
            CLOUDGRAM_INSTALL_DIR: install,
            CLOUDGRAM_STARTUP_DIR: startup,
            CLOUDGRAM_SOURCE_FILE: source,
            CLOUDGRAM_NO_START: "1",
            CLOUDGRAM_UNINSTALL: "0",
        };
        function run(args, extra = {}) {
            const result = spawnSync(
                "powershell.exe",
                ["-NoProfile", ...args],
                {
                    env: { ...env, ...extra },
                    encoding: "utf8",
                },
            );
            assert.equal(result.status, 0, result.stderr || result.stdout);
            return result.stdout;
        }
        try {
            const installFile = () =>
                run(["-ExecutionPolicy", "Bypass", "-File", script]);
            installFile();
            assert.deepEqual(fs.readFileSync(helper), fs.readFileSync(source));
            const launcher = fs.readFileSync(vbs, "ascii");
            assert.match(launcher, /\r\n$/);
            assert.doesNotMatch(launcher, /(?<!\r)\n/);
            assert.ok(
                launcher.toLowerCase().includes(process.execPath.toLowerCase()),
            );
            assert.ok(launcher.includes(helper));
            assert.ok(fs.existsSync(lnk));
            const link = JSON.parse(
                run([
                    "-Command",
                    `$s=(New-Object -ComObject WScript.Shell).CreateShortcut(${psQuote(
                        lnk,
                    )}); @{target=$s.TargetPath; arguments=$s.Arguments} | ConvertTo-Json -Compress`,
                ]),
            );
            assert.equal(
                link.target.toLowerCase(),
                path
                    .join(process.env.SystemRoot, "System32", "wscript.exe")
                    .toLowerCase(),
            );
            assert.equal(link.arguments, `//B //Nologo "${vbs}"`);
            installFile();
            assert.deepEqual(fs.readFileSync(helper), fs.readFileSync(source));
            run([
                "-Command",
                `Get-Content -Raw -Encoding UTF8 ${psQuote(script)} | iex`,
            ]);
            assert.deepEqual(fs.readFileSync(helper), fs.readFileSync(source));
            run(["-ExecutionPolicy", "Bypass", "-File", script], {
                CLOUDGRAM_UNINSTALL: "1",
            });
            assert.equal(fs.existsSync(install), false);
            assert.equal(fs.existsSync(lnk), false);
            run(["-ExecutionPolicy", "Bypass", "-File", script], {
                CLOUDGRAM_UNINSTALL: "1",
            });
        } finally {
            fs.rmSync(temp, { recursive: true, force: true });
        }
    },
);
