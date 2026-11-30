// Cross-environment socket adapter. Perry and Node/Bun both ship a
// Node-compatible `net` module. Both accept the positional
// `(port, host)` form (matching Node's documented signature
// `net.createConnection(port[, host][, connectListener])`); Node
// additionally accepts the object form `({ host, port })`.
//
// This file is the only place in the driver that cares. Everything else
// consumes the returned `Socket` interface.

import * as net from 'net';

/** The common socket surface used throughout the driver. */
export interface Socket {
    write(buf: Buffer): boolean | void;
    end(): void;
    destroy(): void;
    on(event: 'connect', cb: () => void): void;
    on(event: 'data', cb: (buf: Buffer) => void): void;
    on(event: 'error', cb: (err: Error | string) => void): void;
    on(event: 'close', cb: () => void): void;
    /**
     * Detach a previously-attached 'data' listener. Needed before a TLS
     * upgrade on Node — otherwise the plain socket's listener and Node's
     * internal TLS read path race for the same bytes and the handshake
     * stalls. Perry's event model doesn't require detach/reattach, but we
     * expose the method there too as a no-op so callers don't need to
     * branch.
     */
    removeDataListener?(cb: (buf: Buffer) => void): void;
    /**
     * Perry-only: TLS upgrade on an existing socket. Node callers branch
     * to `tls.connect({socket, ...})` via `src/transport/upgrade-tls.ts`.
     */
    upgradeToTLS?(servername: string, verify: 0 | 1): Promise<void>;
}

/**
 * True when running under a Perry-compiled native binary.
 *
 * Perry mimics Node closely enough that `process.versions.node` is present
 * (pinned to "22.0.0"), so it is NOT a usable Node discriminator — a Perry
 * binary reports it too. The Perry runtime does inject its own version
 * under `process.versions.perry`, so we detect Perry positively there and
 * treat everything else as Node-like. See PerryTS/mysql#2.
 */
export function isPerry(): boolean {
    const g = globalThis as { process?: { versions?: { perry?: string } } };
    return g.process !== undefined
        && g.process.versions !== undefined
        && typeof g.process.versions.perry === 'string';
}

/**
 * True when this runtime needs socket writes deferred out of the 'data'
 * dispatch (the PerryTS/perry#5021 workaround in connection.ts).
 *
 * Only Perry binaries can need it, and on darwin and Linux they don't.
 * #5021 was filed against Linux x86_64 and closed by perry#5120 (v0.5.1180
 * and later); the related #5540 (a write from a timer to a Map-held socket)
 * by perry#5755 (v0.5.1219 and later).
 *
 * - macOS, Perry 0.5.1665: a `socket.write()` from inside a 'data' handler
 *   reaches the wire (ping-pong repro, 20 000 round trips, no stall), and the
 *   driver's full lifecycle (auth, text and prepared queries, TLS upgrade)
 *   passes with direct writes (tests/perry/smoke.ts).
 * - Linux x86_64 (Ubuntu 24.04), Perry 0.5.1663: tests/perry/smoke.ts passes
 *   with direct writes, and so does a full application e2e suite against
 *   MySQL 8 (65 pass, 0 fail).
 *
 * Every other platform (win32, android, ...) is untested and stays deferred.
 * Perry reports `darwin` for iOS builds as well; iOS was not tested
 * separately. On Linux, Perry older than v0.5.1180 still has the bug and is
 * not supported.
 */
export function needsDeferredWrites(): boolean {
    if (!isPerry()) {
        return false;
    }
    const g = globalThis as { process?: { platform?: string } };
    const platform = g.process !== undefined ? g.process.platform : undefined;
    return platform !== 'darwin' && platform !== 'linux';
}

/**
 * True when running under Node.js or Bun (i.e. not a Perry-compiled
 * binary). Used to pick the Node object-form `createConnection`, the
 * `tls.connect` upgrade path, and the synchronous write path — none of
 * which apply under Perry.
 */
export function isNodeLike(): boolean {
    return !isPerry();
}

/**
 * Open a plain TCP socket. Returns immediately — `'connect'` fires
 * asynchronously once the TCP handshake completes.
 */
export function openSocket(host: string, port: number): Socket {
    if (isNodeLike()) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (net as any).createConnection({ host: host, port: port }) as Socket;
    }
    // Perry positional signature is `(port, host)` per Node's documented
    // `net.createConnection(port[, host])`. Pre-fix this called
    // `(host, port)` — perry coerced the host string to a port (NaN)
    // and the port number to a host pointer, returning an invalid
    // socket handle that silently no-op'd the rest of the connection
    // lifecycle. PerryTS/perry#536.
    return net.createConnection(port as never, host as never) as unknown as Socket;
}
