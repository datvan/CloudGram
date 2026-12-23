import { test } from "node:test";
import assert from "node:assert/strict";
import { nextStreamQueue } from "./streamSchedule.js";

const empty = {
    urgent: 0,
    subtitle: 0,
    ahead: 0,
    idle: 0,
    active: 0,
    subtitleActive: 0,
    idleActive: 0,
    limit: 4,
};

test("urgent playback precedes subtitles, which precede speculative work", () => {
    const queues = { ...empty, urgent: 1, subtitle: 1, ahead: 1, idle: 1 };
    assert.equal(nextStreamQueue(queues), "urgent");
    assert.equal(nextStreamQueue({ ...queues, urgent: 0 }), "subtitle");
    assert.equal(
        nextStreamQueue({ ...queues, urgent: 0, subtitleActive: 1 }),
        "ahead",
    );
    assert.equal(
        nextStreamQueue({ ...queues, urgent: 0, subtitle: 0, ahead: 0 }),
        "idle",
    );
});

test("subtitles wait for a reserved slot, not for read-ahead to drain", () => {
    const queues = { ...empty, subtitle: 1, ahead: 20, idle: 1, active: 3 };
    assert.equal(nextStreamQueue(queues), null);
    assert.equal(nextStreamQueue({ ...queues, active: 2 }), "subtitle");
    assert.equal(nextStreamQueue({ ...queues, urgent: 1 }), "urgent");
    assert.equal(nextStreamQueue({ ...queues, active: 4, urgent: 1 }), null);
    assert.equal(nextStreamQueue({ ...empty, idle: 1, idleActive: 1 }), null);
});
