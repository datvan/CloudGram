import { createExtractJob } from "../extractHelper.js";

export function formatOf(name) {
    if (/\.7z$/i.test(name)) return "7z";
    if (!/\.rar$/i.test(name)) return null;
    // Multi-volume archives need all volumes and are not supported.
    const part = /\.part(\d+)\.rar$/i.exec(name);
    return part && !/^0*1$/.test(part[1]) ? null : "rar";
}

export function createHelperReader(
    source,
    { name, format, password, signal, onProgress, deps = {} },
) {
    let job;
    let pending;
    let closed = false;
    async function list(options = {}) {
        if (!pending)
            pending = (async () => {
                try {
                    job = await createExtractJob(
                        { name, size: source.blob.size, format },
                        { ...deps, signal: options.signal || signal },
                    );
                    if (closed) {
                        await job.close();
                        throw Object.assign(new Error("Reader closed"), {
                            code: "helper_failed",
                        });
                    }
                    await job.upload(source.blob, {
                        signal: options.signal || signal,
                        onProgress: (progress) =>
                            onProgress?.({ phase: "helper-send", ...progress }),
                    });
                    await job.run(options.password ?? password, {
                        signal: options.signal || signal,
                    });
                    const entries = await job.waitReady({
                        signal: options.signal || signal,
                        onProgress: (progress) =>
                            onProgress?.({
                                phase: "helper-extract",
                                ...progress,
                            }),
                    });
                    return entries.map((entry) => ({
                        id: entry.id,
                        name: entry.path,
                        nameUntrusted: true,
                        size: entry.size,
                        compressedSize: entry.size,
                        directory: entry.isDir,
                        symlink: false,
                        type: entry.isDir ? "directory" : "file",
                        encrypted: false,
                    }));
                } catch (error) {
                    await job?.close();
                    if (
                        ["needs_password", "wrong_password"].includes(
                            error.code,
                        )
                    ) {
                        error.detail = error.code;
                        error.code = "zip_password";
                    }
                    throw error;
                }
            })();
        return pending;
    }
    function extract(id, options = {}) {
        let reader;
        return new ReadableStream(
            {
                async pull(controller) {
                    try {
                        if (!reader) {
                            await list(options);
                            reader = (
                                await job.openFile(id, {
                                    signal: options.signal || signal,
                                })
                            ).getReader();
                        }
                        const result = await reader.read();
                        if (result.done) controller.close();
                        else controller.enqueue(result.value);
                    } catch (error) {
                        controller.error(error);
                    }
                },
                async cancel() {
                    await reader?.cancel();
                },
            },
            { highWaterMark: 0 },
        );
    }
    return {
        list,
        extract,
        close() {
            closed = true;
            return job?.close();
        },
    };
}
