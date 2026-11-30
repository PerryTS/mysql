// COM_STMT_EXECUTE column-definition cache.
//
// Each execute's column definitions are decoded once and cached on the
// prepared statement with the raw packets. The next execute reuses a cached
// definition only when its raw packet is byte-equal; anything else (a schema
// change between executes) is decoded again. The mock server re-reads
// `canned.columns` on every execute, so mutating it between two queries is a
// schema change the driver has not been told about, as with an ALTER TABLE
// run by another client.

import { afterEach, test, expect } from 'bun:test';
import { connect, type Connection } from '../../src';
import { startMockServer, MockServer } from './mock-server';
import type { CannedPrepared } from './mock-server';

let server: MockServer | null = null;
let conn: Connection | null = null;

afterEach(async () => {
    if (conn !== null) { try { await conn.close(); } catch (_) { /* ignore */ } conn = null; }
    if (server !== null) { await server.close(); server = null; }
});

async function setup(sql: string, canned: CannedPrepared): Promise<Connection> {
    const prepared = new Map<string, CannedPrepared>();
    prepared.set(sql, canned);
    server = await startMockServer({
        authMode: 'trust',
        password: '',
        expectedUser: 'root',
        cannedPrepared: prepared,
    });
    conn = await connect({ host: '127.0.0.1', port: server.port, user: 'root', database: '' });
    return conn;
}

test('byte-equal column packets reuse the cached definitions', async () => {
    const sql = 'SELECT a, b FROM t WHERE id = ?';
    const c = await setup(sql, {
        paramTypes: [0x03],
        columns: [{ name: 'a', typeCode: 0x03 }, { name: 'b', typeCode: 0xFD }],
        execute: (params) => [{ cells: [String(params[0]), 'x' + String(params[0])] }],
    });
    const r1 = await c.query(sql, [1]);
    const r2 = await c.query(sql, [2]);
    const r3 = await c.query(sql, [3]);
    expect(r1.rows).toEqual([{ a: 1, b: 'x1' }]);
    expect(r2.rows).toEqual([{ a: 2, b: 'x2' }]);
    expect(r3.rows).toEqual([{ a: 3, b: 'x3' }]);
    // Same decoded objects (cache hit), in a fresh array per result.
    expect(r2.fields[0]).toBe(r1.fields[0]);
    expect(r3.fields[1]).toBe(r1.fields[1]);
    expect(r2.fields).not.toBe(r1.fields);
    expect(r3.fields.map((f) => f.name)).toEqual(['a', 'b']);
});

test('schema changed between executes: renamed column is seen', async () => {
    const sql = 'SELECT * FROM t WHERE id = ?';
    const canned: CannedPrepared = {
        paramTypes: [0x03],
        columns: [{ name: 'price', typeCode: 0x03 }],
        execute: () => [{ cells: ['100'] }],
    };
    const c = await setup(sql, canned);
    const r1 = await c.query(sql, [1]);
    expect(r1.rows).toEqual([{ price: 100 }]);

    canned.columns = [{ name: 'price_cents', typeCode: 0x03 }];
    const r2 = await c.query(sql, [1]);
    expect(r2.fields[0].name).toBe('price_cents');
    expect(r2.rows).toEqual([{ price_cents: 100 }]);
    expect(r2.fields[0]).not.toBe(r1.fields[0]);
    // The new definitions are now the cached ones.
    const r3 = await c.query(sql, [1]);
    expect(r3.fields[0]).toBe(r2.fields[0]);
});

test('schema changed between executes: type change is decoded with the new codec', async () => {
    const sql = 'SELECT v FROM t WHERE id = ?';
    const canned: CannedPrepared = {
        paramTypes: [0x03],
        columns: [{ name: 'v', typeCode: 0x03 }],   // INT
        execute: () => [{ cells: ['7'] }],
    };
    const c = await setup(sql, canned);
    const r1 = await c.query(sql, [1]);
    expect(r1.rows[0].v).toBe(7);
    expect(r1.fields[0].typeCode).toBe(0x03);

    canned.columns = [{ name: 'v', typeCode: 0xFD }];  // now VARCHAR
    canned.execute = () => [{ cells: ['seven'] }];
    const r2 = await c.query(sql, [1]);
    expect(r2.fields[0].typeCode).toBe(0xFD);
    expect(r2.rows[0].v).toBe('seven');

    canned.columns = [{ name: 'v', typeCode: 0x08 }];  // now BIGINT
    canned.execute = () => [{ cells: ['9007199254740993'] }];
    const r3 = await c.query(sql, [1]);
    expect(r3.fields[0].typeCode).toBe(0x08);
    expect(r3.rows[0].v).toBe(9007199254740993n);
});

test('schema changed between executes: added and dropped columns', async () => {
    const sql = 'SELECT * FROM t WHERE id = ?';
    const canned: CannedPrepared = {
        paramTypes: [0x03],
        columns: [{ name: 'a', typeCode: 0x03 }, { name: 'b', typeCode: 0x03 }],
        execute: () => [{ cells: ['1', '2'] }],
    };
    const c = await setup(sql, canned);
    expect((await c.query(sql, [1])).rows).toEqual([{ a: 1, b: 2 }]);

    // Added at the end: the first two packets still match the cache.
    canned.columns = [{ name: 'a', typeCode: 0x03 }, { name: 'b', typeCode: 0x03 }, { name: 'c', typeCode: 0xFD }];
    canned.execute = () => [{ cells: ['1', '2', 'three'] }];
    const r2 = await c.query(sql, [1]);
    expect(r2.rows).toEqual([{ a: 1, b: 2, c: 'three' }]);

    // Dropped from the end: every remaining packet matches, the count does not.
    canned.columns = [{ name: 'a', typeCode: 0x03 }];
    canned.execute = () => [{ cells: ['1'] }];
    const r3 = await c.query(sql, [1]);
    expect(r3.rows).toEqual([{ a: 1 }]);
    expect(r3.fields.length).toBe(1);

    // And back to two columns: the one-column cache must not be reused for b.
    canned.columns = [{ name: 'a', typeCode: 0x03 }, { name: 'z', typeCode: 0x03 }];
    canned.execute = () => [{ cells: ['1', '26'] }];
    const r4 = await c.query(sql, [1]);
    expect(r4.rows).toEqual([{ a: 1, z: 26 }]);

    // Dropped from the front: column 0 differs, everything after is decoded.
    canned.columns = [{ name: 'z', typeCode: 0x03 }];
    canned.execute = () => [{ cells: ['26'] }];
    const r5 = await c.query(sql, [1]);
    expect(r5.rows).toEqual([{ z: 26 }]);
});

test('column cache works with deferred writes too', async () => {
    const { setForceDeferredWrites } = await import('../../src/connection');
    setForceDeferredWrites(true);
    try {
        const sql = 'SELECT n FROM t WHERE id = ?';
        const canned: CannedPrepared = {
            paramTypes: [0x03],
            columns: [{ name: 'n', typeCode: 0x03 }],
            execute: (p) => [{ cells: [String(p[0])] }],
        };
        const c = await setup(sql, canned);
        const r1 = await c.query(sql, [5]);
        const r2 = await c.query(sql, [6]);
        expect(r2.fields[0]).toBe(r1.fields[0]);
        canned.columns = [{ name: 'm', typeCode: 0x03 }];
        const r3 = await c.query(sql, [7]);
        expect(r3.rows).toEqual([{ m: 7 }]);
    } finally {
        setForceDeferredWrites(false);
    }
});
