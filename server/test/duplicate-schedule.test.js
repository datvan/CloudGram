import assert from "node:assert/strict";
import test from "node:test";
import {
    nightWindow,
    startDuplicateSchedule,
} from "../../src/services/duplicateSchedule.js";

for (const [time, active] of [
    ["00:59:59", false],
    ["01:00:00", true],
    ["07:59:59", true],
    ["08:00:00", false],
    ["23:59:59", false],
]) {
    test(`Vietnam window boundary ${time}`, () => {
        const window = nightWindow(Date.parse(`2026-12-07T${time}+07:00`));
        assert.equal(window.active, active);
        assert.equal(window.day, "2026-12-07");
        assert.equal(window.end, Date.parse("2026-12-07T08:00:00+07:00"));
    });
}

function fixture(extra = {}) {
    let clock = Date.parse("2026-12-07T01:00:00+07:00");
    let tick;
    let deadline;
    let completed;
    let calls = 0;
    const states = [];
    const options = {
        now: () => clock,
        every: (fn) => {
            tick = fn;
            return 1;
        },
        cancelEvery: () => {},
        later: (fn, delay) => {
            deadline = { fn, delay };
            return 2;
        },
        cancelLater: () => {},
        ready: () => true,
        loadCompleted: () => completed,
        saveCompleted: (day) => {
            completed = day;
        },
        onState: (state) => states.push(state),
        lock: async (task) => task(),
        run: async () => {
            calls++;
            return {
                status: "complete",
                unscanned: 0,
                errors: [],
                scanned: 2,
                total: 2,
                groups: [{}],
            };
        },
        ...extra,
    };
    const stop = startDuplicateSchedule(options);
    return {
        stop,
        states,
        tick: () => tick(),
        advance: (ms) => {
            clock += ms;
        },
        get deadline() {
            return deadline;
        },
        get calls() {
            return calls;
        },
        get completed() {
            return completed;
        },
    };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("starts at 01:00, schedules 08:00 stop, runs once per completed day", async () => {
    const f = fixture();
    await settle();
    assert.equal(f.calls, 1);
    assert.equal(f.deadline.delay, 7 * 60 * 60 * 1000);
    assert.equal(f.completed, "2026-12-07");
    f.advance(120000);
    await f.tick();
    assert.equal(f.calls, 1);
    f.advance(24 * 60 * 60 * 1000);
    await f.tick();
    assert.equal(f.calls, 2);
    f.stop();
});

for (const reason of ["deadline", "logout", "disabled"]) {
    test(`${reason} aborts active scan without marking unfinished work completed`, async () => {
        let signal;
        let ready = true;
        const f = fixture({
            ready: () => ready,
            run: ({ signal: value }) => {
                signal = value;
                return new Promise((resolve) =>
                    value.addEventListener("abort", () =>
                        resolve({
                            status: "cancelled",
                            unscanned: 1,
                            errors: [],
                            scanned: 1,
                            total: 2,
                            groups: [],
                        }),
                    ),
                );
            },
        });
        await settle();
        if (reason === "deadline") f.deadline.fn();
        else if (reason === "logout") {
            ready = false;
            await f.tick();
        } else f.stop();
        await settle();
        assert.equal(signal.aborted, true);
        assert.equal(f.completed, undefined);
        f.stop();
    });
}

test("missed window never starts, active window starts when readiness recovers", async () => {
    let ready = false;
    const f = fixture({ ready: () => ready });
    await settle();
    assert.equal(f.calls, 0);
    ready = true;
    f.advance(7 * 60 * 60 * 1000);
    await f.tick();
    assert.equal(f.calls, 0);
    f.advance(17 * 60 * 60 * 1000);
    await f.tick();
    assert.equal(f.calls, 1);
    f.stop();
});

test("another tab holding lock prevents a second scan", async () => {
    const f = fixture({ lock: async () => {} });
    await settle();
    assert.equal(f.calls, 0);
    f.stop();
});

test("failure stays visible and retries only after cooldown", async () => {
    let calls = 0;
    const f = fixture({
        run: async () => {
            calls++;
            throw new Error("save_failed");
        },
    });
    await settle();
    assert.equal(f.states.at(-1).message, "save_failed");
    await f.tick();
    assert.equal(calls, 1);
    f.advance(60000);
    await f.tick();
    assert.equal(calls, 2);
    assert.equal(f.completed, undefined);
    f.stop();
});
