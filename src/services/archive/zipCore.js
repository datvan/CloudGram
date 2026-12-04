import {
    BlobReader,
    ZipReader,
    ERR_INVALID_PASSWORD,
    ERR_ENCRYPTED,
    ERR_INVALID_CRC32,
} from "@zip.js/zip.js";

export const DEFAULT_LIMITS = {
    maxEntries: 5000,
    maxCentralDirectoryBytes: 16 * 1024 ** 2,
    maxBytes: 4 * 1024 ** 3,
    maxRatio: 200,
    deadlineMs: 120000,
};

export function zipError(code, message) {
    return Object.assign(new Error(message), { code });
}

export function limitsFor(options = {}) {
    const limits = { ...DEFAULT_LIMITS, ...options };
    for (const key of Object.keys(DEFAULT_LIMITS)) {
        if (!Number.isFinite(limits[key]) || limits[key] <= 0)
            throw zipError("zip_options", `Invalid ${key}`);
    }
    return limits;
}

export function mapZipError(error) {
    if (error.code) return error;
    if (
        error.message === ERR_INVALID_PASSWORD ||
        error.message === ERR_ENCRYPTED
    )
        return zipError("zip_password", "Incorrect or missing ZIP password");
    if (error.message === ERR_INVALID_CRC32)
        return zipError("zip_crc", "ZIP CRC check failed");
    if (error.message === "Invalid uncompressed size")
        return zipError(
            "zip_size_limit",
            "ZIP actual size differs from advertised size",
        );
    return zipError("zip_invalid", error.message || "Invalid ZIP archive");
}

async function preflight(blob, limits) {
    const invalid = () => zipError("zip_invalid", "Invalid ZIP directory");
    const read = async (start, length) => {
        if (
            !Number.isSafeInteger(start) ||
            start < 0 ||
            start + length > blob.size
        )
            throw invalid();
        const bytes = await blob.slice(start, start + length).arrayBuffer();
        if (bytes.byteLength !== length) throw invalid();
        return new DataView(bytes);
    };
    if (!Number.isSafeInteger(blob.size) || blob.size < 22) throw invalid();
    const tailStart = Math.max(0, blob.size - 22 - 65535);
    const tail = await read(tailStart, blob.size - tailStart);
    let end = -1;
    for (let i = tail.byteLength - 22; i >= 0; i--) {
        if (
            tail.getUint32(i, true) === 0x06054b50 &&
            tailStart + i + 22 + tail.getUint16(i + 20, true) === blob.size
        ) {
            if (end !== -1) throw invalid();
            end = i;
        }
    }
    if (end < 0) throw invalid();
    const endOffset = tailStart + end;
    const disk = tail.getUint16(end + 4, true);
    const directoryDisk = tail.getUint16(end + 6, true);
    const diskEntries = tail.getUint16(end + 8, true);
    let count = tail.getUint16(end + 10, true);
    let size = tail.getUint32(end + 12, true);
    let offset = tail.getUint32(end + 16, true);
    let directoryEnd = endOffset;
    if (
        (disk !== 0 && disk !== 0xffff) ||
        (directoryDisk !== 0 && directoryDisk !== 0xffff) ||
        (diskEntries !== 0xffff && count !== 0xffff && diskEntries !== count)
    )
        throw invalid();
    if (
        (disk === 0xffff || diskEntries === 0xffff) &&
        directoryDisk !== 0xffff &&
        count !== 0xffff &&
        size !== 0xffffffff &&
        offset !== 0xffffffff
    )
        throw invalid();
    if (
        disk === 0xffff ||
        directoryDisk === 0xffff ||
        diskEntries === 0xffff ||
        count === 0xffff ||
        size === 0xffffffff ||
        offset === 0xffffffff
    ) {
        const locatorOffset = endOffset - 20;
        const locator = await read(locatorOffset, 20);
        if (
            locator.getUint32(0, true) !== 0x07064b50 ||
            locator.getUint32(4, true) !== 0 ||
            locator.getUint32(16, true) !== 1
        )
            throw invalid();
        const safe64 = (view, at) => {
            const value = view.getBigUint64(at, true);
            if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid();
            return Number(value);
        };
        const zip64Offset = safe64(locator, 8);
        if (zip64Offset > locatorOffset - 56) throw invalid();
        const zip64 = await read(zip64Offset, 56);
        if (
            zip64.getUint32(0, true) !== 0x06064b50 ||
            safe64(zip64, 4) !== 44 ||
            zip64Offset + 56 !== locatorOffset ||
            zip64.getUint32(16, true) !== 0 ||
            zip64.getUint32(20, true) !== 0
        )
            throw invalid();
        const entriesOnDisk = safe64(zip64, 24);
        const zip64Count = safe64(zip64, 32);
        const zip64Size = safe64(zip64, 40);
        const zip64DirectoryOffset = safe64(zip64, 48);
        if (
            entriesOnDisk !== zip64Count ||
            (diskEntries !== 0xffff && diskEntries !== zip64Count) ||
            (count !== 0xffff && count !== zip64Count) ||
            (size !== 0xffffffff && size !== zip64Size) ||
            (offset !== 0xffffffff && offset !== zip64DirectoryOffset)
        )
            throw invalid();
        count = zip64Count;
        size = zip64Size;
        offset = zip64DirectoryOffset;
        directoryEnd = zip64Offset;
    }
    if (count > limits.maxEntries)
        throw zipError("zip_entries_limit", "ZIP entry count limit exceeded");
    if (size > limits.maxCentralDirectoryBytes)
        throw zipError(
            "zip_directory_limit",
            "ZIP central directory size limit exceeded",
        );
    if (
        offset > directoryEnd ||
        size !== directoryEnd - offset ||
        (count === 0) !== (size === 0)
    )
        throw invalid();
    if (
        size &&
        (size < 46 || (await read(offset, 4)).getUint32(0, true) !== 0x02014b50)
    )
        throw invalid();
}

export async function openZip(blob, options = {}) {
    const limits = limitsFor(options);
    await preflight(blob, limits);
    const reader = new ZipReader(new BlobReader(blob), {
        useWebWorkers: false,
        filenameValidation: "tolerant",
        normalizeFilename: false,
    });
    const entries = [];
    let total = 0;
    try {
        for await (const entry of reader.getEntriesGenerator()) {
            if (entries.length >= limits.maxEntries)
                throw zipError(
                    "zip_entries_limit",
                    "ZIP entry count limit exceeded",
                );
            total += entry.uncompressedSize;
            if (!Number.isSafeInteger(total) || total > limits.maxBytes)
                throw zipError(
                    "zip_size_limit",
                    "ZIP uncompressed size limit exceeded",
                );
            if (entry.uncompressedSize > entry.compressedSize * limits.maxRatio)
                throw zipError(
                    "zip_ratio_limit",
                    "ZIP compression ratio limit exceeded",
                );
            entries.push(entry);
        }
    } catch (error) {
        await reader.close();
        throw mapZipError(error);
    }
    return {
        entries: entries.map((entry, id) => {
            const modeType = (entry.externalFileAttributes >>> 16) & 0o170000;
            return {
                id,
                name: entry.filename,
                nameUntrusted: true,
                size: entry.uncompressedSize,
                compressedSize: entry.compressedSize,
                directory: entry.directory,
                symlink: Boolean(entry.symlink),
                // Unknown nonzero mode types are rejected, including non-UNIX metadata.
                type:
                    modeType === 0o100000
                        ? "file"
                        : modeType === 0o040000
                        ? "directory"
                        : modeType === 0
                        ? undefined
                        : "unsupported",
                encrypted: entry.encrypted,
            };
        }),
        async checkPassword(password, signal) {
            try {
                for (const entry of entries)
                    if (entry.encrypted)
                        await entry.getData(null, {
                            password,
                            signal,
                            checkPasswordOnly: true,
                            useWebWorkers: false,
                        });
            } catch (error) {
                throw mapZipError(error);
            }
        },
        async extract(id, write, { password, signal } = {}) {
            const entry = entries[id];
            if (!Number.isInteger(id) || !entry || entry.directory)
                throw zipError("zip_entry", "Invalid ZIP file entry");
            let actual = 0;
            try {
                await entry.getData(
                    new WritableStream({
                        async write(chunk) {
                            actual += chunk.byteLength;
                            if (
                                actual > limits.maxBytes ||
                                actual > entry.uncompressedSize
                            )
                                throw zipError(
                                    "zip_size_limit",
                                    "ZIP actual size limit exceeded",
                                );
                            if (actual > entry.compressedSize * limits.maxRatio)
                                throw zipError(
                                    "zip_ratio_limit",
                                    "ZIP actual compression ratio limit exceeded",
                                );
                            await write(chunk);
                        },
                    }),
                    {
                        password,
                        signal,
                        useWebWorkers: false,
                        checkCrc32: true,
                    },
                );
                if (actual !== entry.uncompressedSize)
                    throw zipError(
                        "zip_size_limit",
                        "ZIP actual size differs from advertised size",
                    );
            } catch (error) {
                throw mapZipError(error);
            }
        },
        close: () => reader.close(),
    };
}
