import { test } from "node:test";
import assert from "node:assert/strict";
import { readDeletePref, writeDeletePref } from "./deletePrefs.js";

test("delete preferences default on and remember each account and option", () => {
    const values = new Map();
    const original = Object.getOwnPropertyDescriptor(
        globalThis,
        "localStorage",
    );
    globalThis.localStorage = {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
    };
    try {
        assert.equal(readDeletePref("alice", "duplicate-auto", false), false);
        writeDeletePref("alice", "duplicate-auto", true);
        assert.equal(readDeletePref("alice", "duplicate-auto", false), true);
        assert.equal(readDeletePref("bob", "duplicate-auto", false), false);
        assert.equal(readDeletePref("alice", "extract"), true);
        writeDeletePref("alice", "extract", false);
        assert.equal(readDeletePref("alice", "extract"), false);
        assert.equal(readDeletePref("alice", "upload"), true);
        assert.equal(readDeletePref("bob", "extract"), true);
        writeDeletePref("alice", "upload", false);
        assert.equal(readDeletePref("alice", "upload"), false);
        assert.equal(readDeletePref("bob", "upload"), true);
        writeDeletePref("alice", "extract", true);
        assert.equal(readDeletePref("alice", "extract"), true);
        values.set(
            `cloudgram:delete-pref:${JSON.stringify(["alice", "extract"])}`,
            "{",
        );
        assert.equal(readDeletePref("alice", "extract"), true);
    } finally {
        if (original)
            Object.defineProperty(globalThis, "localStorage", original);
        else delete globalThis.localStorage;
    }
});

test("delete preferences tolerate blocked or missing storage", () => {
    const original = Object.getOwnPropertyDescriptor(
        globalThis,
        "localStorage",
    );
    globalThis.localStorage = {
        getItem: () => {
            throw new Error("blocked");
        },
        setItem: () => {
            throw new Error("blocked");
        },
    };
    try {
        assert.equal(readDeletePref("alice", "extract"), true);
        writeDeletePref("alice", "extract", false);
        delete globalThis.localStorage;
        assert.equal(readDeletePref("alice", "extract"), true);
        writeDeletePref("alice", "extract", false);
    } finally {
        if (original)
            Object.defineProperty(globalThis, "localStorage", original);
        else delete globalThis.localStorage;
    }
});
