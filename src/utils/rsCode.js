import { inv, mul, mulTable } from "./gf256.js";

export class RsError extends Error {
    constructor(missing, m) {
        super(`Too many erasures: ${missing} (maximum ${m})`);
        this.name = "RsError";
        this.code = "TOO_MANY_ERASURES";
        this.missing = missing;
        this.m = m;
    }
}

export function parityMatrix(k, m) {
    if (
        !Number.isInteger(k) ||
        !Number.isInteger(m) ||
        k < 1 ||
        m < 1 ||
        k + m > 255
    ) {
        throw new RangeError("Invalid Reed-Solomon dimensions");
    }
    return Array.from({ length: m }, (_, i) =>
        Uint8Array.from({ length: k }, (_, j) => mul(m + j, inv(i ^ (m + j)))),
    );
}

function addInto(output, input, coefficient) {
    const length = Math.min(output.length, input.length);
    let i = 0;
    if (coefficient === 1) {
        if (output.byteOffset % 4 === input.byteOffset % 4) {
            while (i < length && (output.byteOffset + i) % 4) {
                output[i] ^= input[i];
                i++;
            }
            const words = Math.floor((length - i) / 4);
            if (words) {
                const outWords = new Uint32Array(
                    output.buffer,
                    output.byteOffset + i,
                    words,
                );
                const inWords = new Uint32Array(
                    input.buffer,
                    input.byteOffset + i,
                    words,
                );
                for (let w = 0; w < words; w++) outWords[w] ^= inWords[w];
            }
            i += words * 4;
        }
        for (; i < length; i++) output[i] ^= input[i];
    } else if (coefficient) {
        const table = mulTable(coefficient);
        for (; i < length; i++) output[i] ^= table[input[i]];
    }
}

export function encodeColumn(dataParts, m) {
    const matrix = parityMatrix(dataParts.length, m);
    const length = Math.max(...dataParts.map((part) => part.length));
    const result = Array.from({ length: m }, () => new Uint8Array(length));
    for (let row = 0; row < m; row++) {
        for (let j = 0; j < dataParts.length; j++) {
            addInto(result[row], dataParts[j], matrix[row][j]);
        }
    }
    return result;
}

export function rebuildColumn({ k, m, parts, parity, length }) {
    const matrix = parityMatrix(k, m);
    if (
        parts.length !== k ||
        parity.length !== m ||
        !Number.isInteger(length) ||
        length < 0
    ) {
        throw new RangeError("Invalid Reed-Solomon parts or length");
    }
    const missing = parts.reduce((indices, part, i) => {
        if (part === null) indices.push(i);
        return indices;
    }, []);
    const count =
        missing.length + parity.filter((part) => part === null).length;
    if (count > m) throw new RsError(count, m);
    if (!missing.length) return parts.slice();

    const selected = [];
    for (let i = 0; i < m && selected.length < missing.length; i++) {
        if (parity[i] !== null) selected.push(i);
    }
    const n = missing.length;
    const equations = selected.map((row) => {
        const coefficients = new Uint8Array(n * 2);
        for (let j = 0; j < n; j++) coefficients[j] = matrix[row][missing[j]];
        coefficients[n + selected.indexOf(row)] = 1;
        return coefficients;
    });
    for (let col = 0; col < n; col++) {
        let pivot = col;
        while (pivot < n && !equations[pivot][col]) pivot++;
        if (pivot === n) throw new Error("Singular Reed-Solomon matrix");
        [equations[col], equations[pivot]] = [equations[pivot], equations[col]];
        const scale = inv(equations[col][col]);
        for (let j = 0; j < n * 2; j++)
            equations[col][j] = mul(equations[col][j], scale);
        for (let row = 0; row < n; row++) {
            if (row === col) continue;
            const factor = equations[row][col];
            for (let j = 0; j < n * 2; j++)
                equations[row][j] ^= mul(factor, equations[col][j]);
        }
    }
    const rhs = selected.map((row) => {
        const output = new Uint8Array(length);
        addInto(output, parity[row], 1);
        for (let j = 0; j < k; j++) {
            if (parts[j] !== null) addInto(output, parts[j], matrix[row][j]);
        }
        return output;
    });
    const result = parts.slice();
    for (let i = 0; i < n; i++) {
        const output = new Uint8Array(length);
        for (let j = 0; j < n; j++)
            addInto(output, rhs[j], equations[i][n + j]);
        result[missing[i]] = output;
    }
    return result;
}
