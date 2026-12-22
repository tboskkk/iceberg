import { inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(buf: Buffer): number {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
    const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData));
    return Buffer.concat([length, typeAndData, crc]);
}

export function sanitizePng(input: Buffer, maxSide: number): Buffer | null {
    if (input.length < 8 || !input.subarray(0, 8).equals(SIGNATURE)) return null;

    let offset = 8;
    let header: Buffer | null = null;
    let sawEnd = false;
    const idat: Buffer[] = [];

    while (offset + 12 <= input.length) {
        const length = input.readUInt32BE(offset);
        if (length > input.length - offset - 12) return null;
        const type = input.toString("ascii", offset + 4, offset + 8);
        const data = input.subarray(offset + 8, offset + 8 + length);
        if (crc32(input.subarray(offset + 4, offset + 8 + length)) !== input.readUInt32BE(offset + 8 + length)) return null;
        offset += 12 + length;

        if (!header) {
            if (type !== "IHDR" || length !== 13) return null;
            header = Buffer.from(data);
        } else if (type === "IDAT") {
            idat.push(data);
        } else if (type === "IEND") {
            sawEnd = true;
            break;
        }
    }
    if (!header || !sawEnd || idat.length === 0) return null;

    const width = header.readUInt32BE(0);
    const height = header.readUInt32BE(4);
    const colourType = header[9];
    if (width < 1 || height < 1 || width > maxSide || height > maxSide) return null;
    if (header[8] !== 8 || (colourType !== 6 && colourType !== 2)) return null;
    if (header[10] !== 0 || header[11] !== 0 || header[12] !== 0) return null;

    const stride = width * (colourType === 6 ? 4 : 3);
    const expected = height * (stride + 1);
    const compressed = Buffer.concat(idat);
    let raw: Buffer;
    try {
        raw = inflateSync(compressed, { maxOutputLength: expected });
    } catch {
        return null;
    }
    if (raw.length !== expected) return null;
    for (let y = 0; y < height; y++) {
        if (raw[y * (stride + 1)] > 4) return null;
    }

    return Buffer.concat([
        SIGNATURE,
        chunk("IHDR", header),
        chunk("IDAT", compressed),
        chunk("IEND", Buffer.alloc(0)),
    ]);
}
