# Changelog

## v0.1.8

Fix: the pool recovers from a server restart.

- `Pool` no longer hands out or keeps connections whose socket has closed.
  Before, a connection that died (server restart, network drop) went back
  into the idle list on `release()` and was handed out again on `acquire()`,
  so every query failed with `connection already closed` until the process
  restarted. A steady query load kept the idle reaper from ever removing it.
  Dead connections are now dropped on `acquire()` and `release()`, and a
  waiter queued behind one gets a freshly opened connection.
- New `Connection.isClosed()`.

Performance under Perry (no API or protocol change):

- Byte reads on the hot paths (`BufferCursor`, lenenc, packet framing,
  `MessageReader.feed`, NULL bitmaps, packet classifiers, binary integer
  codecs) use indexed access instead of `Buffer#readUInt8`/`readUInt16LE`/...
  Under Perry 0.5.1665 a Buffer method call costs ~170 ns, an indexed read
  ~1-2 ns. Reads past the end still throw a RangeError.
- `COM_STMT_EXECUTE` encoding and packet headers use indexed stores.
- Socket writes are no longer deferred to a `setInterval(0)` tick under Perry
  on darwin and Linux, where writes from inside a `'data'` handler were
  verified to reach the wire (fixed in Perry v0.5.1180, perry#5120). Every
  other platform keeps the deferral (PerryTS/perry#5021 workaround): not
  tested there. On Linux this needs Perry v0.5.1180 or later.
- The column-definition cache keeps stable copies of the raw column packets
  as they arrive, not views into the socket read buffer, so a column phase
  split across socket reads cannot leave stale bytes in the cache.
- Column definitions of a prepared statement's result are decoded once and
  reused while the server sends byte-identical column packets; any change
  (e.g. ALTER TABLE between executes) is decoded again. `QueryResult.fields`
  entries can now be shared between results of the same statement; treat
  them as read-only.
- New `tests/perry/smoke.ts`: compile with Perry and run against a real
  server (indexed reads, both write paths, TLS, schema change between
  executes).

## v0.1.6

- Fix #1: a `BIGINT` column read via the prepared (binary) protocol came
  back as a JS `bigint` under the Perry-native binary (but `number` under
  Node) even for small, in-range values like `1`. The stray `bigint` then
  broke `JSON.stringify` / fast-json-stringify, surfacing auto-increment
  ids as `null` in HTTP responses.
- Root cause: the binary `LONGLONG` decoder coerced the in-range value with
  `Number(bigint)` and compared bigint literals (`<= 9007199254740991n`).
  Both route through Perry runtime intrinsics (`_js_to_numeric`, `_js_rel_le`)
  that miscompiled on older Perry builds, leaving the value a `bigint`.
- Fix: decode the in-range value with pure number-word arithmetic
  (`hi * 2^32 + lo`) and number-literal comparisons — never `Number(bigint)`.
  The combine is exact for `|value| ≤ 2^53`, so the result is `number` and
  byte-for-byte identical to Node. Out-of-range values still return `bigint`
  via `readBig*64LE` (that path was already correct). Robust regardless of
  the Perry compiler version. Verified end-to-end on native Perry against a
  live MySQL 8/9 server.

## v0.1.5

- Defer socket writes out of the `'data'` dispatch under Perry: Perry on
  Linux silently drops a `socket.write()` issued from inside a `'data'`
  handler (no `write(2)` syscall; PerryTS/perry#5021). All driver writes
  now go through `socketWrite()` in `connection.ts`, which queues and
  flushes from a zero-delay timer under Perry (sync write on Node/Bun).

## v0.1.4

- Make the published package importable under Node's strict ESM loader.
  `package.json` was missing `"type": "module"`, so Node parsed
  `dist/*.js` as CommonJS and reported `does not provide an export
  named 'createPool'` when consumers used `import { createPool } from
  '@perryts/mysql'`. Compounding it, the compiled `dist/*.{js,d.ts}`
  carried extensionless relative imports (`from './connection'`) that
  Node strict ESM refuses to resolve.
- Fix both: declare `"type": "module"` and add a post-build pass
  (`scripts/fix-esm-imports.mjs`) that rewrites every relative import
  in `dist/` to include an explicit `.js` extension. Source files stay
  extensionless — only the compiled artifacts are patched.
- Bun + Perry paths are unaffected; the failure was Node-strict-ESM only.

## v0.1.3

- Fix the Perry path of `transport/net-socket.ts::openSocket` to call
  `net.createConnection(port, host)` matching Node's documented
  positional signature. The pre-fix call passed `(host, port)` based
  on a mistaken assertion in the file's own header comment that Perry
  used a different order — Perry has always matched Node's
  `(port, host)` (see `crates/perry-codegen/src/lower_call.rs` in the
  perry tree). Under the wrong order Perry coerced the host string to
  a port (NaN) and the port number to a host pointer, returning an
  invalid socket handle that silently no-op'd through every subsequent
  `sock.on(...)` registration — `await connect(...)` then never
  resolved against any MySQL server. Header comment rewritten to
  reflect Perry's actual `(port, host)` contract. PerryTS/perry#536.
- The Node.js code path is unchanged — Node accepts the object form
  `({ host, port })` which the driver already used.

## v0.1.2

- Fix binary decoders for `DATE`, `DATETIME`/`TIMESTAMP`, and `TIME`
  columns: the upstream resultset framing already consumes the
  length-encoded prefix, so the codecs must discriminate on
  `buf.length` instead of reading a leading length byte. Previously
  this caused off-by-one parsing of the year and other fields on
  binary-protocol rows.
- `.gitignore`: minor housekeeping.

## v0.1.1

- Add `.github/workflows/publish.yml` — release-triggered npm publish
  via OIDC trusted publishing, with tag/version sanity check.
- Restore canonical `PerryTS` casing on the GitHub repository URL in
  `package.json` (npm provenance verification is case-sensitive).
- README: add headline benchmark numbers vs `mysql2` and Perry AOT
  (sourced from `bench/RESULTS.md`).
- Scrub leftover hard-coded benchmark connection details from
  `bench/bench-aot.ts` and `examples/perry-aot-smoke.ts` (creds were
  invalid; affected files are repo-only and not in the published
  tarball).

## v0.1 — initial release

Milestones M1 → M7, all shipped:

- **M1 — Framing + low-level codecs.** 3-byte length + 1-byte seq id packet
  framing, >16 MB continuation handling, length-encoded integer + string
  codecs, little-endian buffer cursor, NULL-bitmap helpers (with the
  server→client +2 reserved-bit offset baked in).
- **M2 — Handshake + text query.** `HandshakeV10` decoding,
  `HandshakeResponse41` building, `COM_QUERY` / `COM_QUIT` / `COM_PING`,
  structured `MyError` (errno + SQLSTATE + message), cross-runtime
  socket adapter (Node, Bun, Perry).
- **M3 — Auth plugins.** Dispatcher handling `AuthSwitchRequest` and
  `AuthMoreData` mid-handshake. Built-in plugins:
  `mysql_native_password`, `caching_sha2_password` (with RSA-OAEP-SHA1
  public-key retrieval, gated by `allowPublicKeyRetrieval`),
  `sha256_password`, `mysql_clear_password` (TLS-gated), MariaDB
  `client_ed25519`. Custom plugins pluggable via `registerAuthPlugin`.
- **M4 — Prepared protocol.** `COM_STMT_PREPARE` / `COM_STMT_EXECUTE` /
  `COM_STMT_CLOSE` / `COM_STMT_RESET` / `COM_STMT_SEND_LONG_DATA`.
  Per-connection prepared-statement cache keyed on SQL text.
  Binary-resultset decoder with the +2 server→client NULL-bitmap offset.
- **M5 — Type codec registry + 23 codecs.** Parallel-array registry
  keyed on MYSQL_TYPE_* + column flags. Built-in codecs for TINY,
  SHORT, LONG, LONGLONG, INT24, FLOAT, DOUBLE, NEWDECIMAL (+ legacy
  DECIMAL), NULL, YEAR, BIT, VAR_STRING, STRING, VARCHAR, BLOB (+ TINY,
  MEDIUM, LONG), ENUM, SET, GEOMETRY, JSON, DATE, DATETIME, TIMESTAMP,
  TIME. `Decimal` wrapper (string-backed, lossless). `MyDate`,
  `MyDateTime`, `MyTime` wrappers preserving microsecond precision.
  Callers can override codecs via `registerType()`.
- **M6 — TLS, pool, cancel, sql tag, URL/env resolution.**
  `SSLRequest` + mid-stream TLS upgrade (`sslmode`:
  `disable` / `require` / `verify-ca` / `verify-full`) with a single
  Perry-vs-Node adapter. `Pool` with idle / acquire timeouts and a
  `withConnection` / `transaction` surface. `Connection.cancel()` opens
  a second connection and runs `KILL QUERY <connection_id>`.
  `sql\`\`` tagged template with `?` placeholders and `raw()` for
  identifiers. `parseConnectionString` for `mysql://` / `mariadb://`
  DSNs with `ssl-mode`, `charset`, `allowPublicKeyRetrieval` query
  params. `resolveConnectOptions` for libmysqlclient-style env
  precedence (`MYSQL_HOST`, `MYSQL_TCP_PORT`, `MYSQL_USER`, `MYSQL_PWD`,
  `MYSQL_DATABASE`, `MYSQL_SSL_MODE`).
- **M7 — Multi-resultset, LOCAL_INFILE guard, polish.**
  Multi-statement / multi-resultset handling gated on
  `multipleStatements: true`; each set surfaces on
  `QueryResult.resultSets`. `LOCAL INFILE` requests default to a clean
  `MyError` refusal with the requested filename in the message.
  Benchmark harness + shared workloads against `mysql2` / `mysql`.
  Additional smoke examples (`perry-smoke-prepared`, `perry-smoke-tls`,
  `select-one`).

### Polish after M7

- **Positive-path TLS integration tests.** `tests-node/tls-node-tests.ts`
  drives full `SSLRequest` → TLS handshake → `HandshakeResponse41`
  round-trips against an in-process mock server with a throwaway
  self-signed cert. Runs under `node --import tsx --test` (Bun 1.3's
  `tls.connect({socket})` stalls; negative paths still covered under
  `bun test`).
- **Cancel integration test.** Mock server supports `simulatedSleepMs`
  + `KILL QUERY <id>` relay between connections; verifies
  `conn.cancel()` returns errno 1317 / SQLSTATE 70100 on the target.
- **Bench harness vs mysql2 and legacy mysql.** `bench/bench-mysql2.ts`
  and `bench/bench-mysql.ts` mirror `bench-this.ts`; `bench/package.json`
  keeps comparison drivers out of the main package.
- **Docker real-server matrix.** `scripts/test-real.sh` brings up MySQL 8
  + MariaDB 11 via `docker-compose.yml`, runs
  `tests/integration/real-server.test.ts` against both (skipped by
  default without `MYSQL_REAL=1`).
- **Warning event hook.** `conn.on('warning', cb)` fires a summary
  `MyWarning` whenever a query returns `warningCount > 0`.
- **`scripts/verify.sh`** — one-shot gate: typecheck → bun test → node
  TLS → build.

### Bug fixes found via real-server testing (MySQL 8.0.45)

- **HandshakeResponse41 caps mismatch over TLS.** The SSLRequest
  advertised `CLIENT_CONNECT_ATTRS` while `HandshakeResponse41` (built
  after the upgrade) stripped it when no attrs were supplied. MySQL
  cross-checks the two and rejected with errno 1043 "Bad handshake".
  Now both frames are computed from a single `initialCaps` up front,
  guaranteeing exact equality.
- **Prepared INSERT/UPDATE/DELETE hung.** `COM_STMT_EXECUTE` responses
  for statements that return no resultset are a single OK packet, but
  the driver jumped straight to the row-collection phase and tried to
  decode the OK as a binary row. Fixed by always entering the exec
  response through the column-count phase — its first-packet branch
  correctly recognises the OK.
- **`Buffer.isBuffer()` not lowered by Perry AOT codegen.** Replaced
  with a duck-type check (`typeof v.readUInt8 === 'function' &&
  typeof v.length === 'number'`) so the driver source compiles cleanly
  under `perry compile`.

### Perry AOT status

- `perry check --check-deps examples/perry-aot-smoke.ts` passes.
- `perry compile examples/perry-aot-smoke.ts` produces a 3.6 MB arm64
  Mach-O binary.
- **Full end-to-end connect + text query + prepared query + close runs
  natively** against a real MySQL 8.0.45 server with the driver source
  identical across all three runtimes (Node, Bun, Perry AOT). Confirmed
  on perry 0.5.99.
- Bringing the AOT target up surfaced eight Perry compiler issues —
  #78, #79, #80, #81, #82 (fixed in 0.5.95); #85 (fixed in 0.5.97); #87,
  #88 (fixed in 0.5.98); #91 (fixed in 0.5.99). All driver-side
  workarounds were removed once the upstream fixes landed.
- The one driver fix that stuck (and would have been correct against
  every Node/Bun version too) was switching `raw[raw.length - 1]` to
  `raw.readUInt8(raw.length - 1)` in `decoder.decodeHandshakeV10` —
  Perry-stdlib's Buffer doesn't lower bracket indexing, and the
  spurious truthiness left a stray NUL in the auth challenge that
  silently corrupted the SCRAM scramble.
