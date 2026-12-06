import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNightReporter } from "./night-kanzo.mjs";

test("one card per night, start before work, stop summary and durable retry", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cg-kanzo-"));
    const cards = [];
    let offline = false;
    const reporter = createNightReporter({
        directory,
        now: () => Date.parse("2026-12-07T01:00:00+07:00"),
        request: async (url, config) => {
            if (offline) throw new Error("offline");
            const body = config.body ? JSON.parse(config.body) : null;
            if (config.method === "GET") return Response.json({ tasks: cards });
            if (config.method === "POST") {
                const card = { ...body, id: 42 };
                cards.push(card);
                return Response.json(card);
            }
            Object.assign(cards[0], body);
            return Response.json(cards[0]);
        },
    });
    try {
        const report = await reporter.start();
        assert.equal(cards[0].status, "doing");
        assert.equal(report.taskId, 42);
        offline = true;
        await reporter.finish(report, {
            state: "stopped",
            reason: "08:00",
            summary: ["Đang quét đêm: 7/10 file."],
        });
        const stored = JSON.parse(
            await readFile(
                join(directory, "reports", "2026-12-07.json"),
                "utf8",
            ),
        );
        assert.equal(stored.pending, true);
        offline = false;
        await reporter.flush();
        assert.equal(cards[0].status, "review");
        assert.match(cards[0].description, /7\/10/);
        await reporter.start();
        assert.equal(cards.length, 1);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("Kanzo unavailable prevents starting an untracked nightly scan", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cg-kanzo-"));
    try {
        const reporter = createNightReporter({
            directory,
            request: async () => {
                throw new Error("offline");
            },
        });
        await assert.rejects(reporter.start(), /offline/);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
