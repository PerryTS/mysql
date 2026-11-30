// Bounds-checked little-endian integer reads at an absolute offset.
//
// Same results as `Buffer#readUInt8` / `readInt16LE` / `readUInt32LE` / ...,
// including a RangeError past the end, but built from indexed byte reads.
// Under Perry 0.5.1665 a Buffer method call costs ~170 ns whatever its
// width, while `buf[i]` costs ~1-2 ns (Node: ~6 ns vs ~2 ns). The binary
// codecs call these once per cell.

function outOfRange(off: number, n: number, len: number): RangeError {
    return new RangeError('read of ' + n + ' byte(s) at ' + off + ' past end (' + len + ')');
}

export function readU8(b: Buffer, off: number): number {
    if (off < 0 || off + 1 > b.length) {
        throw outOfRange(off, 1, b.length);
    }
    return b[off];
}

export function readI8(b: Buffer, off: number): number {
    if (off < 0 || off + 1 > b.length) {
        throw outOfRange(off, 1, b.length);
    }
    return (b[off] << 24) >> 24;
}

export function readU16LE(b: Buffer, off: number): number {
    if (off < 0 || off + 2 > b.length) {
        throw outOfRange(off, 2, b.length);
    }
    return b[off] | (b[off + 1] << 8);
}

export function readI16LE(b: Buffer, off: number): number {
    if (off < 0 || off + 2 > b.length) {
        throw outOfRange(off, 2, b.length);
    }
    return ((b[off] | (b[off + 1] << 8)) << 16) >> 16;
}

export function readU32LE(b: Buffer, off: number): number {
    if (off < 0 || off + 4 > b.length) {
        throw outOfRange(off, 4, b.length);
    }
    return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
}

export function readI32LE(b: Buffer, off: number): number {
    if (off < 0 || off + 4 > b.length) {
        throw outOfRange(off, 4, b.length);
    }
    return b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24);
}
