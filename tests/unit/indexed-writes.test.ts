// writeComStmtExecute and the packet header moved from Buffer write methods
// to indexed stores (a Buffer method call costs ~170 ns under Perry). The
// reference implementations below are the previous method-based versions;
// the new ones must produce identical bytes.

import { test, expect } from 'bun:test';
import { writeComStmtExecute } from '../../src/protocol/writer';
import { writePacket } from '../../src/protocol/framing';
import { buildParamNullBitmap } from '../../src/util/null-bitmap';

function referenceExecute(
    stmtId: number,
    flags: number,
    nullBitmap: Buffer,
    paramTypes: Array<{ typeCode: number; unsigned: boolean }>,
    paramBytes: Buffer,
): Buffer {
    const n = paramTypes.length;
    const out = Buffer.alloc(1 + 4 + 1 + 4 + nullBitmap.length + 1 + n * 2 + paramBytes.length);
    let p = 0;
    out.writeUInt8(0x17, p); p += 1;
    out.writeUInt32LE(stmtId, p); p += 4;
    out.writeUInt8(flags, p); p += 1;
    out.writeUInt32LE(1, p); p += 4;
    nullBitmap.copy(out, p); p += nullBitmap.length;
    out.writeUInt8(1, p); p += 1;
    for (let i = 0; i < n; i++) {
        out.writeUInt8(paramTypes[i].typeCode, p); p += 1;
        out.writeUInt8(paramTypes[i].unsigned ? 0x80 : 0x00, p); p += 1;
    }
    paramBytes.copy(out, p);
    return out;
}

test('writeComStmtExecute matches the Buffer-method reference', () => {
    const ids = [0, 1, 255, 256, 65535, 0x01020304, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff];
    const typeSets = [
        [],
        [{ typeCode: 0x03, unsigned: false }],
        [{ typeCode: 0xFD, unsigned: false }, { typeCode: 0x08, unsigned: true }, { typeCode: 0x06, unsigned: false }],
    ];
    for (let i = 0; i < ids.length; i++) {
        for (let t = 0; t < typeSets.length; t++) {
            const types = typeSets[t];
            const nulls: boolean[] = [];
            for (let k = 0; k < types.length; k++) nulls.push(types[k].typeCode === 0x06);
            const bitmap = buildParamNullBitmap(nulls);
            const bytes = Buffer.from([1, 2, 3, 4, 5, 6, 7].slice(0, t * 3));
            const flags = i & 1 ? 0x00 : 0x01;
            const got = writeComStmtExecute(ids[i], flags, bitmap, types, bytes);
            const want = referenceExecute(ids[i], flags, bitmap, types, bytes);
            expect(got.toString('hex')).toBe(want.toString('hex'));
        }
    }
});

test('writePacket header: u24 LE length + seq, wrapping seq at 256', () => {
    const lens = [0, 1, 250, 251, 255, 256, 65535, 65536, 0x123456];
    for (let i = 0; i < lens.length; i++) {
        const payload = Buffer.alloc(lens[i], 0xab);
        const seq = (i * 97) & 0x1ff; // includes values > 255
        const { bytes, nextSeq } = writePacket(seq, payload);
        expect(bytes.length).toBe(4 + lens[i]);
        expect(bytes.readUIntLE(0, 3)).toBe(lens[i]);
        expect(bytes.readUInt8(3)).toBe(seq & 0xff);
        expect(nextSeq).toBe((seq + 1) & 0xff);
        if (lens[i] > 0) {
            expect(bytes.readUInt8(4)).toBe(0xab);
            expect(bytes.readUInt8(bytes.length - 1)).toBe(0xab);
        }
    }
});
