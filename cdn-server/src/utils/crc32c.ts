// CRC-32C (Castagnoli), as Google Storage sends in x-goog-hash. Plain
// TypeScript: the native add-on used before crashes Bun on startup.
const TABLES = Array.from({ length: 8 }, () => new Uint32Array(256));
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
    TABLES[0]![n] = c >>> 0;
}
for (let t = 1; t < 8; t++) {
    for (let n = 0; n < 256; n++) {
        const c = TABLES[t - 1]![n]!;
        TABLES[t]![n] = ((c >>> 8) ^ TABLES[0]![c & 0xff]!) >>> 0;
    }
}
const [T0, T1, T2, T3, T4, T5, T6, T7] = TABLES as [Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array, Uint32Array];

/** CRC-32C of `buf`, continuing from `crc` (0 to start). */
export function crc32c(buf: Uint8Array, crc = 0): number {
    let c = ~crc >>> 0;
    let i = 0;
    for (const end = buf.length - 7; i < end; i += 8) {
        c ^= (buf[i]! | (buf[i + 1]! << 8) | (buf[i + 2]! << 16) | (buf[i + 3]! << 24));
        c = T7[c & 0xff]! ^ T6[(c >>> 8) & 0xff]! ^ T5[(c >>> 16) & 0xff]! ^ T4[c >>> 24]!
            ^ T3[buf[i + 4]!]! ^ T2[buf[i + 5]!]! ^ T1[buf[i + 6]!]! ^ T0[buf[i + 7]!]!;
    }
    for (; i < buf.length; i++) c = (c >>> 8) ^ T0[(c ^ buf[i]!) & 0xff]!;
    return ~c >>> 0;
}
