import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { encodeColumn } from "../src/utils/rsCode.js";

const size = 64 * 1024 * 1024;
const columnSize = 512 * 1024;
const data = randomBytes(size);
for (const m of [1, 2]) {
    const start = performance.now();
    for (let offset = 0; offset < size; offset += 3 * columnSize) {
        const parts = Array.from({ length: 3 }, (_, i) =>
            data.subarray(
                offset + i * columnSize,
                offset + (i + 1) * columnSize,
            ),
        );
        encodeColumn(parts, m);
    }
    const seconds = (performance.now() - start) / 1000;
    console.log(`M=${m}: ${(size / 1024 / 1024 / seconds).toFixed(1)} MiB/s`);
}
