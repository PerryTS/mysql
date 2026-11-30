// The hot-path byte reads moved from Buffer methods (`readUInt8`, ...) to
// indexed access (`buf[i]`) because a Buffer method call costs ~170 ns under
// Perry. These tests pin the indexed versions to the Buffer methods on random
// data, on subarray views, at signedness edges, and at the end of the buffer
// (indexed reads return undefined there; ours must still throw).

import { test, expect } from 'bun:test';
import { BufferCursor } from '../../src/util/buffer-cursor';
import { readU8, readI8, readU16LE, readI16LE, readU32LE, readI32LE } from '../../src/util/le';
import { parsePacket } from '../../src/protocol/framing';
import { MessageReader } from '../../src/protocol/reader';
import { isResultsetColumnNull, isParamNull, buildParamNullBitmap } from '../../src/util/null-bitmap';
import { decodeBinaryResultsetRow, type ColumnDefinition41 } from '../../src/protocol/decoder';
import { readLenencInt } from '../../src/protocol/lenenc';
import { TINY_CODEC, SHORT_CODEC, LONG_CODEC, LONGLONG_CODEC, YEAR_CODEC } from '../../src/types/codecs/scalars';
import { UNSIGNED_FLAG } from '../../src/types/type-codes';

function randomBuffer(n: number, seed: number): Buffer {
    const b = Buffer.alloc(n);
    let x = seed;
    for (let i = 0; i < n; i++) {
        x = (x * 1103515245 + 12345) & 0x7fffffff;
        b[i] = x & 0xff;
    }
    return b;
}

// Edge bytes first, then random data, as a view at a non-zero offset into a
// larger buffer (socket chunks and packet payloads are views like this).
const EDGES = Buffer.from([0x00, 0x7f, 0x80, 0xff, 0xff, 0xff, 0xff, 0x7f, 0x00, 0x00, 0x00, 0x80, 0x01, 0xfe]);
const BACKING = Buffer.concat([randomBuffer(37, 1), EDGES, randomBuffer(512, 7)]);
const VIEW = BACKING.subarray(37);

test('le.ts readers match Buffer methods at every offset', () => {
    for (let i = 0; i + 4 <= VIEW.length; i++) {
        expect(readU8(VIEW, i)).toBe(VIEW.readUInt8(i));
        expect(readI8(VIEW, i)).toBe(VIEW.readInt8(i));
        expect(readU16LE(VIEW, i)).toBe(VIEW.readUInt16LE(i));
        expect(readI16LE(VIEW, i)).toBe(VIEW.readInt16LE(i));
        expect(readU32LE(VIEW, i)).toBe(VIEW.readUInt32LE(i));
        expect(readI32LE(VIEW, i)).toBe(VIEW.readInt32LE(i));
    }
});

test('le.ts readers throw RangeError past the end, like Buffer methods', () => {
    const b = Buffer.from([1, 2, 3]);
    expect(() => readU8(b, 3)).toThrow(RangeError);
    expect(() => readI8(b, -1)).toThrow(RangeError);
    expect(() => readU16LE(b, 2)).toThrow(RangeError);
    expect(() => readI16LE(b, 2)).toThrow(RangeError);
    expect(() => readU32LE(b, 0)).toThrow(RangeError);
    expect(() => readI32LE(b, 0)).toThrow(RangeError);
    // and a view cannot read into its backing buffer's bytes past its end
    const view = BACKING.subarray(0, 2);
    expect(() => readU32LE(view, 0)).toThrow(RangeError);
});

test('BufferCursor sequential reads match Buffer methods', () => {
    const widths = [1, 2, 3, 4, 1, 4, 2, 1, 3];
    for (let start = 0; start < 8; start++) {
        const cur = new BufferCursor(VIEW, start);
        let pos = start;
        let k = 0;
        while (pos + 4 <= VIEW.length) {
            const w = widths[k % widths.length];
            k++;
            if (w === 1) {
                if ((k & 1) === 0) { expect(cur.readUInt8()).toBe(VIEW.readUInt8(pos)); }
                else { expect(cur.readInt8()).toBe(VIEW.readInt8(pos)); }
            } else if (w === 2) {
                if ((k & 1) === 0) { expect(cur.readUInt16LE()).toBe(VIEW.readUInt16LE(pos)); }
                else { expect(cur.readInt16LE()).toBe(VIEW.readInt16LE(pos)); }
            } else if (w === 3) {
                expect(cur.readUInt24LE()).toBe(VIEW.readUIntLE(pos, 3));
            } else {
                if ((k & 1) === 0) { expect(cur.readUInt32LE()).toBe(VIEW.readUInt32LE(pos)); }
                else { expect(cur.readInt32LE()).toBe(VIEW.readInt32LE(pos)); }
            }
            pos += w;
            expect(cur.pos).toBe(pos);
        }
    }
});

test('BufferCursor: reads past the end throw and do not advance', () => {
    const cur = new BufferCursor(Buffer.from([0xfc, 0x01]));
    expect(() => cur.readUInt16LE()).not.toThrow();
    expect(cur.pos).toBe(2);
    expect(() => cur.readUInt8()).toThrow(RangeError);
    expect(() => cur.peekUInt8()).toThrow(RangeError);
    expect(cur.pos).toBe(2);
    const c3 = new BufferCursor(Buffer.from([1, 2]));
    expect(() => c3.readUInt24LE()).toThrow(RangeError);
    expect(() => c3.readUInt32LE()).toThrow(RangeError);
    expect(() => c3.readInt32LE()).toThrow(RangeError);
    expect(c3.pos).toBe(0);
});

test('BufferCursor: truncated lenenc ints throw instead of returning garbage', () => {
    expect(() => readLenencInt(new BufferCursor(Buffer.from([0xfc, 0x01])))).toThrow(RangeError);
    expect(() => readLenencInt(new BufferCursor(Buffer.from([0xfd, 0x01, 0x02])))).toThrow(RangeError);
    expect(() => readLenencInt(new BufferCursor(Buffer.alloc(0)))).toThrow(RangeError);
});

test('readNullTerminatedString still finds the terminator in a view', () => {
    const backing = Buffer.from('xxhello\0world\0', 'latin1');
    const cur = new BufferCursor(backing.subarray(2));
    expect(cur.readNullTerminatedString()).toBe('hello');
    expect(cur.readNullTerminatedString()).toBe('world');
    expect(() => new BufferCursor(Buffer.from('abc')).readNullTerminatedString()).toThrow();
});

test('parsePacket reads the u24 length and seq from a view at an offset', () => {
    const payload = randomBuffer(0x1234, 3);
    const header = Buffer.from([0x34, 0x12, 0x00, 0xab]);
    const backing = Buffer.concat([Buffer.from([9, 9, 9]), header, payload, Buffer.from([1])]);
    const view = backing.subarray(3);
    const pkt = parsePacket(view, 0);
    expect(pkt).not.toBeNull();
    expect(pkt!.seq).toBe(0xab);
    expect(pkt!.payload.length).toBe(0x1234);
    expect(pkt!.payload.equals(payload)).toBe(true);
    expect(pkt!.consumed).toBe(4 + 0x1234);
    // incomplete header / body → null, not a bogus read
    expect(parsePacket(view.subarray(0, 3), 0)).toBeNull();
    expect(parsePacket(view.subarray(0, 100), 0)).toBeNull();
    // high length byte is honoured (a > 64 KiB packet)
    const big = Buffer.concat([Buffer.from([0x00, 0x00, 0x01, 0x05]), Buffer.alloc(0x10000)]);
    const bp = parsePacket(big, 0);
    expect(bp!.payload.length).toBe(0x10000);
    expect(bp!.seq).toBe(5);
});

test('MessageReader.feed reassembles packets split at every byte boundary', () => {
    const p1 = Buffer.from([3, 0, 0, 0, 0xaa, 0xbb, 0xcc]);
    const p2 = Buffer.from([1, 0, 0, 1, 0xfe]);
    const wire = Buffer.concat([p1, p2]);
    for (let cut = 0; cut <= wire.length; cut++) {
        const r = new MessageReader();
        const a = r.feed(wire.subarray(0, cut));
        const b = r.feed(wire.subarray(cut));
        const all = a.concat(b);
        expect(all.length).toBe(2);
        expect(all[0].seq).toBe(0);
        expect(Array.from(all[0].payload)).toEqual([0xaa, 0xbb, 0xcc]);
        expect(all[1].seq).toBe(1);
        expect(all[1].payload[0]).toBe(0xfe);
        expect(r.hasPending()).toBe(false);
    }
});

test('null bitmaps: indexed bit tests match a reference implementation', () => {
    const bm = randomBuffer(8, 11);
    for (let col = 0; col < 60; col++) {
        const b = col + 2;
        expect(isResultsetColumnNull(bm, 0, col)).toBe((bm.readUInt8(b >> 3) & (1 << (b & 7))) !== 0);
        expect(isParamNull(bm, 0, col)).toBe((bm.readUInt8(col >> 3) & (1 << (col & 7))) !== 0);
    }
    const nulls = [true, false, false, true, false, false, false, false, true, true];
    const built = buildParamNullBitmap(nulls);
    expect(built.length).toBe(2);
    for (let i = 0; i < nulls.length; i++) {
        expect(isParamNull(built, 0, i)).toBe(nulls[i]);
    }
});

function col(typeCode: number): ColumnDefinition41 {
    return {
        catalog: 'def', schema: '', table: '', orgTable: '', name: 'c', orgName: 'c',
        collation: 63, columnLength: 0, typeCode: typeCode, flags: 0, decimals: 0,
    };
}

test('decodeBinaryResultsetRow: NULL bitmap with the +2 offset across a byte boundary', () => {
    // 9 columns: TINY each; bitmap = (9+7+2)>>3 = 2 bytes. Columns 0, 6 and 8 NULL
    // → bits 2, 8, 10 → byte0 = 0b00000100, byte1 = 0b00000101.
    const cols: ColumnDefinition41[] = [];
    for (let i = 0; i < 9; i++) cols.push(col(0x01));
    const values = [10, 11, 12, 13, 14, 16]; // columns 1..5, 7
    const payload = Buffer.concat([Buffer.from([0x00, 0b00000100, 0b00000101]), Buffer.from(values)]);
    const row = decodeBinaryResultsetRow(payload, cols);
    expect(row[0]).toBeNull();
    expect(row[6]).toBeNull();
    expect(row[8]).toBeNull();
    expect(row[1]![0]).toBe(10);
    expect(row[5]![0]).toBe(14);
    expect(row[7]![0]).toBe(16);
});

test('decodeBinaryResultsetRow: short payloads throw', () => {
    const cols = [col(0x03), col(0x03)];
    expect(() => decodeBinaryResultsetRow(Buffer.alloc(0), cols)).toThrow();
    expect(() => decodeBinaryResultsetRow(Buffer.from([0x01, 0x00]), cols)).toThrow();
    // Bitmap present, LONG value truncated: the row decoder slices (subarray
    // clamps, unchanged behaviour), and the codec's indexed read throws.
    const row = decodeBinaryResultsetRow(Buffer.from([0x00, 0x00, 0x01, 0x02]), cols);
    expect(row[0]!.length).toBe(2);
    expect(() => LONG_CODEC.binary!.decode(row[0]!, cols[0])).toThrow(RangeError);
});

test('binary integer codecs: indexed decode matches Buffer methods, signed and unsigned', () => {
    const signed = col(0x01);
    const unsigned = { ...col(0x01), flags: UNSIGNED_FLAG };
    for (let i = 0; i + 8 <= VIEW.length; i += 3) {
        const b = VIEW.subarray(i, i + 8);
        expect(TINY_CODEC.binary!.decode(b.subarray(0, 1), signed)).toBe(b.readInt8(0));
        expect(TINY_CODEC.binary!.decode(b.subarray(0, 1), unsigned)).toBe(b.readUInt8(0));
        expect(SHORT_CODEC.binary!.decode(b.subarray(0, 2), signed)).toBe(b.readInt16LE(0));
        expect(SHORT_CODEC.binary!.decode(b.subarray(0, 2), unsigned)).toBe(b.readUInt16LE(0));
        expect(LONG_CODEC.binary!.decode(b.subarray(0, 4), signed)).toBe(b.readInt32LE(0));
        expect(LONG_CODEC.binary!.decode(b.subarray(0, 4), unsigned)).toBe(b.readUInt32LE(0));
        expect(YEAR_CODEC.binary!.decode(b.subarray(0, 2), unsigned)).toBe(b.readUInt16LE(0));
        const s64 = b.readBigInt64LE(0);
        const u64 = b.readBigUInt64LE(0);
        const ds = LONGLONG_CODEC.binary!.decode(b, signed);
        const du = LONGLONG_CODEC.binary!.decode(b, unsigned);
        expect(BigInt(ds)).toBe(s64);
        expect(BigInt(du)).toBe(u64);
        expect(typeof ds).toBe(s64 >= -9007199254740991n && s64 <= 9007199254740991n ? 'number' : 'bigint');
        expect(typeof du).toBe(u64 <= 9007199254740991n ? 'number' : 'bigint');
    }
    const minus1 = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    expect(LONGLONG_CODEC.binary!.decode(minus1, signed)).toBe(-1);
    expect(LONGLONG_CODEC.binary!.decode(minus1, unsigned)).toBe(18446744073709551615n);
});

test('cursor readers reject a negative position without advancing', () => {
    const c = new BufferCursor(Buffer.from([0x12, 0x34]), -1);
    expect(() => c.readUInt16LE()).toThrow(RangeError);
    expect(() => c.readUInt8()).toThrow(RangeError);
    expect(() => c.peekUInt8()).toThrow(RangeError);
    expect(c.pos).toBe(-1);
});

test('null-bitmap readers reject a missing bitmap byte', () => {
    expect(() => isResultsetColumnNull(Buffer.alloc(0), 0, 0)).toThrow(RangeError);
    expect(() => isParamNull(Buffer.alloc(0), 0, 0)).toThrow(RangeError);
    expect(isResultsetColumnNull(Buffer.from([0x04]), 0, 0)).toBe(true);
    expect(isParamNull(Buffer.from([0x02]), 0, 1)).toBe(true);
});
