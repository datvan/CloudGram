import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const load = (name) =>
    readFileSync(new URL(name, import.meta.url), "utf8")
        .replace(/import\s[\s\S]*?\sfrom\s["'][^"']+["'];\s*/g, "")
        .replace(/export /g, "");
const noop = () => {};
const context = vm.createContext({
    File,
    Blob,
    DOMException,
    createFolder: noop,
    getSnapshot: noop,
    getRecord: noop,
    update: noop,
    flush: noop,
    checkDuplicates: noop,
    createHashIndex: noop,
    uploadScope: noop,
    uploadScopeSignal: noop,
    accountName: noop,
    enqueueTrackedUpload: noop,
    fetchArchiveSource: noop,
    createArchiveStaging: noop,
    createZipReader: noop,
    createHelperReader: noop,
    formatOf: () => "rar",
    probeExtractHelper: noop,
    validBasename: () => true,
});
const { extractArchive } = vm.runInContext(
    `${load("./extractPlan.js")}\n${load(
        "./extractArchive.js",
    )}\n;({extractArchive})`,
    context,
);

function fixture(failAt, priorStage) {
    const scope = {};
    const error = Object.assign(
        new Error("failure"),
        priorStage ? { stage: priorStage } : {},
    );
    const fail = (name) => {
        if (name === failAt) throw error;
    };
    const deps = {
        scope: () => scope,
        scopeSignal: () => undefined,
        probeHelper: async () => {
            fail("probe");
            return { status: "ready" };
        },
        fetchSource: async () => {
            fail("download");
            return { blob: new Blob(), dispose: noop };
        },
        createReader: (_blob, options) => ({
            list: async () => {
                fail("send");
                options.onProgress({ phase: "helper-extract" });
                fail("extract");
                return [{ id: "a", name: "a.txt", size: 1, directory: false }];
            },
            extract: () => new Blob(["a"]).stream(),
            close: noop,
        }),
        createStaging: async () => ({
            write: noop,
            getFile: async () => new Blob(["a"]),
            remove: noop,
            dispose: noop,
        }),
        siblings: () => [],
        createFolder: () => {
            fail("folder");
            return { id: "f" };
        },
        enqueueTracked: () => {
            fail("upload");
            return { completion: Promise.resolve("stored"), cancel: noop };
        },
    };
    return {
        error,
        run: () => extractArchive({ id: "r", name: "a.rar" }, { deps }),
    };
}

test("extraction errors retain their failing phase and existing tags", async () => {
    for (const stage of [
        "probe",
        "download",
        "send",
        "extract",
        "folder",
        "upload",
    ]) {
        const f = fixture(stage);
        await assert.rejects(
            f.run(),
            (error) => error === f.error && error.stage === stage,
            stage,
        );
    }
    const f = fixture("download", "extract");
    await assert.rejects(
        f.run(),
        (error) => error === f.error && error.stage === "extract",
    );
});
