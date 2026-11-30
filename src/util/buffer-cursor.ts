// Sequential little-endian reader over a Buffer, tracking position.
//
// MySQL is little-endian in every integer field (packet length, status
// flags, capabilities, column counts, stmt ids, …). This cursor is the
// mirror of `@perryts/postgres`'s BufferCursor — same shape, different
// endianness. It lives in its own module because sharing between drivers
// would require a byte-order flag on every read, which is both slower
// (extra branch per call) and more error-prone.
//
// Perry AOT performance: fixed-width integer reads use indexed byte access
// (`buf[i]`) and compose the value with shifts. Under Perry 0.5.1665 a
// `Buffer` method call (`readUInt8`, `readUInt16LE`, ...) costs ~170 ns
// regardless of width; an indexed read costs ~1-2 ns. (Older Perry
// releases returned `undefined` for `buf[i]`; that is fixed — see
// tests/perry/smoke.ts, which checks it on every Perry build.)
//
// Indexed reads outside the buffer return `undefined` instead of throwing,
// so every read checks bounds (including a negative position) first and throws a RangeError like the Buffer
// methods do. Truncated packets must keep failing loudly.
//
// Floats, doubles and 64-bit bigints stay on the Buffer methods: there is
// no cheaper way to assemble them, and they are one call per cell.

function outOfRange(pos: number, n: number, len: number): RangeError {
    return new RangeError('BufferCursor: read of ' + n + ' byte(s) at ' + pos + ' past end (' + len + ')');
}

export class BufferCursor {
    public pos: number = 0;
    public buf: Buffer = Buffer.alloc(0);

    constructor(buf: Buffer, startPos: number = 0) {
        this.buf = buf;
        this.pos = startPos;
    }

    readUInt8(): number {
        const b = this.buf;
        const p = this.pos;
        if (p < 0 || p + 1 > b.length) {
            throw outOfRange(p, 1, b.length);
        }
        this.pos = p + 1;
        return b[p];
    }

    readInt8(): number {
        const b = this.buf;
        const p = this.pos;
        if (p < 0 || p + 1 > b.length) {
            throw outOfRange(p, 1, b.length);
        }
        this.pos = p + 1;
        return (b[p] << 24) >> 24;
    }

    readUInt16LE(): number {
        const b = this.buf;
        const p = this.pos;
        if (p < 0 || p + 2 > b.length) {
            throw outOfRange(p, 2, b.length);
        }
        this.pos = p + 2;
        return b[p] | (b[p + 1] << 8);
    }

    readInt16LE(): number {
        const b = this.buf;
        const p = this.pos;
        if (p < 0 || p + 2 > b.length) {
            throw outOfRange(p, 2, b.length);
        }
        this.pos = p + 2;
        return ((b[p] | (b[p + 1] << 8)) << 16) >> 16;
    }

    /** Unsigned 24-bit LE — used by the packet length field. */
    readUInt24LE(): number {
        const b = this.buf;
        const p = this.pos;
        if (p < 0 || p + 3 > b.length) {
            throw outOfRange(p, 3, b.length);
        }
        this.pos = p + 3;
        return b[p] | (b[p + 1] << 8) | (b[p + 2] << 16);
    }

    readUInt32LE(): number {
        const b = this.buf;
        const p = this.pos;
        if (p < 0 || p + 4 > b.length) {
            throw outOfRange(p, 4, b.length);
        }
        this.pos = p + 4;
        return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
    }

    readInt32LE(): number {
        const b = this.buf;
        const p = this.pos;
        if (p < 0 || p + 4 > b.length) {
            throw outOfRange(p, 4, b.length);
        }
        this.pos = p + 4;
        return b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24);
    }

    readBigUInt64LE(): bigint {
        const v = this.buf.readBigUInt64LE(this.pos);
        this.pos += 8;
        return v;
    }

    readBigInt64LE(): bigint {
        const v = this.buf.readBigInt64LE(this.pos);
        this.pos += 8;
        return v;
    }

    readFloatLE(): number {
        const v = this.buf.readFloatLE(this.pos);
        this.pos += 4;
        return v;
    }

    readDoubleLE(): number {
        const v = this.buf.readDoubleLE(this.pos);
        this.pos += 8;
        return v;
    }

    /**
     * Read `n` bytes as a subarray view into the underlying buffer.
     * The slice shares memory with the source — caller must not mutate it,
     * and must not retain it past the lifetime of the source.
     */
    readBytes(n: number): Buffer {
        const slice = this.buf.subarray(this.pos, this.pos + n);
        this.pos += n;
        return slice;
    }

    /**
     * Null-terminated UTF-8 string. Used by HandshakeV10 (server version,
     * auth plugin name), AuthSwitchRequest (plugin name), and most
     * string-NUL fields.
     */
    readNullTerminatedString(): string {
        let end = this.pos;
        const b = this.buf;
        while (end < b.length && b[end] !== 0) {
            end++;
        }
        if (end >= this.buf.length) {
            throw new Error('readNullTerminatedString: no null terminator');
        }
        const v = this.buf.toString('utf8', this.pos, end);
        this.pos = end + 1;
        return v;
    }

    /**
     * Fixed-length string. The buffer must contain at least `n` more bytes;
     * no null-termination search is performed.
     */
    readFixedString(n: number): string {
        const v = this.buf.toString('utf8', this.pos, this.pos + n);
        this.pos += n;
        return v;
    }

    /** Rest-of-packet UTF-8 string. */
    readRestString(): string {
        const v = this.buf.toString('utf8', this.pos, this.buf.length);
        this.pos = this.buf.length;
        return v;
    }

    /** Rest-of-packet raw bytes (subarray view). */
    readRestBytes(): Buffer {
        const slice = this.buf.subarray(this.pos, this.buf.length);
        this.pos = this.buf.length;
        return slice;
    }

    /** Skip `n` bytes. */
    skip(n: number): void {
        this.pos += n;
    }

    remaining(): number {
        return this.buf.length - this.pos;
    }

    done(): boolean {
        return this.pos >= this.buf.length;
    }

    /** Peek the next byte without advancing. Throws if at end. */
    peekUInt8(): number {
        const p = this.pos;
        if (p < 0 || p >= this.buf.length) {
            throw outOfRange(p, 1, this.buf.length);
        }
        return this.buf[p];
    }
}
