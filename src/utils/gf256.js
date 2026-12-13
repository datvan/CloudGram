const exp = new Uint8Array(510);
const log = new Uint8Array(256);
let value = 1;
for (let i = 0; i < 255; i++) {
    exp[i] = value;
    log[value] = i;
    value <<= 1;
    if (value & 256) value ^= 0x11d;
}
for (let i = 255; i < exp.length; i++) exp[i] = exp[i - 255];

export function mul(a, b) {
    return a && b ? exp[log[a] + log[b]] : 0;
}

export function inv(a) {
    if (!a) throw new RangeError("Zero has no inverse in GF(256)");
    return exp[255 - log[a]];
}

const rows = new Array(256);
export function mulTable(c) {
    if (!rows[c]) {
        const row = new Uint8Array(256);
        for (let i = 0; i < 256; i++) row[i] = mul(c, i);
        rows[c] = row;
    }
    return rows[c];
}
