// Perry smoke test: compile with Perry, run against a real MySQL/MariaDB.
//
//   perry compile tests/perry/smoke.ts -o /tmp/smoke
//   SMOKE_DB=<scratch database> /tmp/smoke          # exits 1 on any failure
//
// Optional: SMOKE_HOST (127.0.0.1), SMOKE_PORT (3306), SMOKE_USER (root),
// SMOKE_PASSWORD (''), SMOKE_TLS=0 to skip the TLS case.
// SMOKE_DB must name a database the test may CREATE/DROP a table in
// (`perryts_smoke_coldefs`); without it the schema-change case is skipped.
//
// Runs under Node too (`node --import tsx tests/perry/smoke.ts`), which keeps
// the two runtimes comparable. It checks what the unit tests cannot under
// Bun:
//   1. `buf[i]` reads the same bytes as `readUInt8` on this Perry build
//      (the driver's hot paths depend on it);
//   2. the write path this runtime picks (`needsDeferredWrites()`) completes
//      auth, text and prepared queries, back-to-back prepared executes (a
//      write from inside the 'data' handler on every query), and a TLS upgrade
//      (SSLRequest must reach the wire before the ClientHello);
//   3. the same with each write path forced: deferred (the default on
//      untested platforms) and direct (to test direct writes on platforms
//      that default to deferred);
//   4. a real schema change between two executes of one prepared statement
//      is seen (column-definition cache).
//
// Written to Perry's AOT rules (no `?.`, no `??`, no for-of over arrays).

import { connect, type Connection } from '../../src/index';
import { setForceDeferredWrites, setForceDirectWrites } from '../../src/connection';
import { needsDeferredWrites, isPerry } from '../../src/transport/net-socket';

let failures = 0;
let checks = 0;

function check(name: string, ok: boolean, detail: string): void {
    checks++;
    if (!ok) {
        failures++;
        console.log('FAIL ' + name + (detail !== '' ? ': ' + detail : ''));
    }
}

function eq(name: string, got: unknown, want: unknown): void {
    check(name, got === want, 'got ' + String(got) + ' (' + typeof got + '), want ' + String(want) + ' (' + typeof want + ')');
}

function env(name: string, dflt: string): string {
    const v = process.env[name];
    if (v === undefined || v === '') {
        return dflt;
    }
    return v;
}

const HOST = env('SMOKE_HOST', '127.0.0.1');
const PORT = Number(env('SMOKE_PORT', '3306'));
const USER = env('SMOKE_USER', 'root');
const PASSWORD = env('SMOKE_PASSWORD', '');
const DB = env('SMOKE_DB', '');
const TLS = env('SMOKE_TLS', '1') !== '0';

// ─── 1. indexed Buffer reads ────────────────────────────────────────────────

function checkIndexedReads(): void {
    const backing = Buffer.alloc(300);
    for (let i = 0; i < backing.length; i++) {
        backing[i] = (i * 37 + 11) & 0xff;
    }
    const views: Buffer[] = [
        backing,
        backing.subarray(13, 260),
        Buffer.concat([backing.subarray(0, 7), backing.subarray(200, 230)]),
        Buffer.from(backing.subarray(40, 90)),
        Buffer.from([0, 1, 127, 128, 250, 251, 252, 253, 254, 255]),
    ];
    let mismatches = 0;
    for (let v = 0; v < views.length; v++) {
        const b = views[v];
        for (let i = 0; i < b.length; i++) {
            if (b[i] !== b.readUInt8(i)) {
                mismatches++;
            }
        }
        if (b[b.length] !== undefined) {
            mismatches++;
        }
    }
    eq('buf[i] === readUInt8(i) on alloc/subarray/concat/from views', mismatches, 0);
    const x = Buffer.from([0xff, 0xfe, 0xfd, 0x80]);
    eq('indexed u32 compose', (x[0] | (x[1] << 8) | (x[2] << 16) | (x[3] << 24)) >>> 0, x.readUInt32LE(0));
    eq('indexed i32 compose', x[0] | (x[1] << 8) | (x[2] << 16) | (x[3] << 24), x.readInt32LE(0));
}

// ─── 2/3. lifecycle on the chosen write path ────────────────────────────────

async function open(tls: boolean): Promise<Connection> {
    return connect({
        host: HOST,
        port: PORT,
        user: USER,
        password: PASSWORD,
        database: DB,
        allowPublicKeyRetrieval: true,
        connectTimeoutMs: 5000,
        ssl: tls ? { mode: 'require' } : { mode: 'disable' },
    });
}

async function lifecycle(label: string, tls: boolean): Promise<void> {
    let c: Connection;
    try {
        c = await open(tls);
    } catch (e) {
        check(label + ': connect', false, String(e));
        return;
    }
    const t = await c.query('SELECT 1 AS one, NULL AS n, \'hé\' AS s');
    eq(label + ': text int', t.rows[0]['one'], 1);
    eq(label + ': text null', t.rows[0]['n'], null);
    eq(label + ': text utf8', t.rows[0]['s'], 'hé');

    if (tls) {
        const cipher = await c.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
        const v = cipher.rows.length > 0 ? String(cipher.rows[0]['Value']) : '';
        check(label + ': TLS cipher negotiated', v !== '', 'Ssl_cipher empty');
    }

    const typed = await c.query(
        'SELECT CAST(? AS SIGNED) AS i, CAST(-5 AS SIGNED) AS neg, ' +
        'CAST(? AS UNSIGNED) AS big, CAST(-9007199254740993 AS SIGNED) AS bigneg, ' +
        '? AS d, ? AS s, CAST(? AS DECIMAL(10,2)) AS dec2, ' +
        'CAST(\'2026-11-30 08:15:30.123456\' AS DATETIME(6)) AS dt, ' +
        'CAST(\'2026-11-30\' AS DATE) AS dd, ? AS nul',
        [42, '18446744073709551615', 2.5, 'prüfen', '12.34', null],
    );
    const r = typed.rows[0];
    eq(label + ': prepared i', r['i'], 42);
    eq(label + ': prepared neg', r['neg'], -5);
    eq(label + ': prepared big', String(r['big']), '18446744073709551615');
    eq(label + ': prepared bigneg', String(r['bigneg']), '-9007199254740993');
    eq(label + ': prepared d', r['d'], 2.5);
    eq(label + ': prepared s', r['s'], 'prüfen');
    eq(label + ': prepared decimal', String(r['dec2']), '12.34');
    eq(label + ': prepared datetime', String(r['dt']), '2026-11-30 08:15:30.123456');
    eq(label + ': prepared date', String(r['dd']), '2026-11-30');
    eq(label + ': prepared null', r['nul'], null);

    // MariaDB has no JSON cast target (MDEV-26448); JSON columns are MySQL-only here.
    const ver = await c.query('SELECT VERSION() AS v');
    if (String(ver.rows[0]['v']).indexOf('MariaDB') < 0) {
        const js = await c.query('SELECT CAST(\'{"a":[1,2]}\' AS JSON) AS j, ? AS one', [1]);
        eq(label + ': prepared json', JSON.stringify(js.rows[0]['j']), '{"a":[1,2]}');
    }

    // Small ints of every width, signed and unsigned, through the binary codecs.
    const ints = await c.query(
        'SELECT CAST(? AS SIGNED) AS a, ' +
        'CAST(-128 AS SIGNED) + 0 AS b, YEAR(\'2026-01-01\') AS y',
        [-2147483648],
    );
    eq(label + ': int min', ints.rows[0]['a'], -2147483648);
    eq(label + ': year', ints.rows[0]['y'], 2026);

    // Back-to-back executes: every next COM_STMT_EXECUTE is written right
    // after the previous result resolved inside the 'data' dispatch. Frames
    // out of order or dropped would hang or return the wrong value.
    let wrong = 0;
    for (let i = 0; i < 500; i++) {
        const q = await c.query('SELECT ? AS v', [i]);
        if (q.rows[0]['v'] !== i) {
            wrong++;
        }
        if ((i % 50) === 0) {
            const tq = await c.query('SELECT ' + i + ' AS w');
            if (tq.rows[0]['w'] !== i) {
                wrong++;
            }
        }
    }
    eq(label + ': 500 sequential prepared executes in order', wrong, 0);

    // 12 rows in one result, as the listing endpoint reads them.
    const many = await c.query(
        'SELECT n, CONCAT(\'row-\', n) AS label FROM (' +
        'SELECT 1 AS n UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL ' +
        'SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL ' +
        'SELECT 9 UNION ALL SELECT 10 UNION ALL SELECT 11 UNION ALL SELECT 12) t WHERE n >= ? ORDER BY n',
        [1],
    );
    eq(label + ': 12 rows', many.rows.length, 12);
    eq(label + ': row 12 label', many.rows[11]['label'], 'row-12');

    // An error mid-stream must not desync the connection.
    let threw = false;
    try {
        await c.query('SELECT * FROM perryts_smoke_no_such_table WHERE x = ?', [1]);
    } catch (_e) {
        threw = true;
    }
    eq(label + ': error surfaces', threw, true);
    const after = await c.query('SELECT ? AS ok', [7]);
    eq(label + ': query after error', after.rows[0]['ok'], 7);

    await c.close();
}

// ─── 4. schema change between executes (column-definition cache) ────────────

async function schemaChange(): Promise<void> {
    if (DB === '') {
        console.log('skip schema-change case: SMOKE_DB not set');
        return;
    }
    const c = await open(false);
    await c.query('DROP TABLE IF EXISTS perryts_smoke_coldefs');
    await c.query('CREATE TABLE perryts_smoke_coldefs (id INT PRIMARY KEY, price INT)');
    await c.query('INSERT INTO perryts_smoke_coldefs VALUES (1, 100)');
    const sql = 'SELECT * FROM perryts_smoke_coldefs WHERE id = ?';
    const r1 = await c.query(sql, [1]);
    const r2 = await c.query(sql, [1]);
    eq('schema: before', JSON.stringify(r1.rows), '[{"id":1,"price":100}]');
    check('schema: unchanged execute reuses decoded definitions', r2.fields[1] === r1.fields[1], 'fields not reused');

    await c.query('ALTER TABLE perryts_smoke_coldefs ADD COLUMN note VARCHAR(20) NOT NULL DEFAULT \'n/a\'');
    const r3 = await c.query(sql, [1]);
    eq('schema: added column seen', JSON.stringify(r3.rows), '[{"id":1,"price":100,"note":"n/a"}]');

    await c.query('ALTER TABLE perryts_smoke_coldefs MODIFY price VARCHAR(10)');
    const r4 = await c.query(sql, [1]);
    eq('schema: type change seen', JSON.stringify(r4.rows), '[{"id":1,"price":"100","note":"n/a"}]');

    await c.query('ALTER TABLE perryts_smoke_coldefs RENAME COLUMN price TO price_cents');
    const r5 = await c.query(sql, [1]);
    eq('schema: rename seen', JSON.stringify(r5.rows), '[{"id":1,"price_cents":"100","note":"n/a"}]');

    await c.query('ALTER TABLE perryts_smoke_coldefs DROP COLUMN note');
    const r6 = await c.query(sql, [1]);
    eq('schema: dropped column seen', JSON.stringify(r6.rows), '[{"id":1,"price_cents":"100"}]');

    await c.query('DROP TABLE perryts_smoke_coldefs');
    await c.close();
}

async function main(): Promise<void> {
    const perry = isPerry();
    const deferred = needsDeferredWrites();
    console.log('runtime: ' + (perry ? 'perry ' + String(process.versions['perry']) : 'node ' + process.version) +
        ', platform ' + process.platform + ', write path: ' + (deferred ? 'deferred' : 'direct'));

    checkIndexedReads();
    await lifecycle('default-path plain', false);
    if (TLS) {
        await lifecycle('default-path TLS', true);
    }
    setForceDeferredWrites(true);
    await lifecycle('forced-deferred plain', false);
    if (TLS) {
        await lifecycle('forced-deferred TLS', true);
    }
    setForceDeferredWrites(false);
    setForceDirectWrites(true);
    await lifecycle('forced-direct plain', false);
    if (TLS) {
        await lifecycle('forced-direct TLS', true);
    }
    setForceDirectWrites(false);
    await schemaChange();

    console.log(failures === 0 ? 'OK ' + checks + ' checks' : 'FAILED ' + failures + ' of ' + checks + ' checks');
    process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
    console.log('FAILED (exception): ' + String(e));
    process.exit(1);
});
