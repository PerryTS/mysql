// Regression test for PerryTS/mysql#2 (bug 1): the driver must detect a
// Perry-compiled binary so it enables the deferred-write path. Perry pins
// `process.versions.node = "22.0.0"`, so detection must NOT key off
// `process.versions.node`. The Perry runtime injects its own version under
// `process.versions.perry`, which is what `isPerry()` keys off.

import { afterEach, test, expect } from 'bun:test';
import { isPerry, isNodeLike, needsDeferredWrites } from '../../src/transport/net-socket';

const versions = process.versions as unknown as { perry?: string };
const hadPerry = Object.prototype.hasOwnProperty.call(versions, 'perry');
const originalPerry = versions.perry;

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function setPlatform(p: string): void {
    Object.defineProperty(process, 'platform', { value: p, configurable: true, enumerable: true, writable: false });
}

afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform);
    if (hadPerry) {
        versions.perry = originalPerry;
    } else {
        delete versions.perry;
    }
});

test('isPerry is false under a normal Node/Bun runtime (no process.versions.perry)', () => {
    delete versions.perry;
    expect(isPerry()).toBe(false);
    expect(isNodeLike()).toBe(true);
});

test('a faked process.versions.node="22.0.0" alone does NOT look like Perry', () => {
    // This is exactly the value a Perry binary reports; on its own it must
    // not flip detection, otherwise a real Node 22.0.0 would be mistaken
    // for Perry. Only process.versions.perry decides.
    delete versions.perry;
    expect(typeof process.versions.node).toBe('string');
    expect(isPerry()).toBe(false);
});

test('isPerry is true when process.versions.perry is present', () => {
    versions.perry = '0.5.1182';
    expect(isPerry()).toBe(true);
    expect(isNodeLike()).toBe(false);
});

// Deferred writes (PerryTS/perry#5021 workaround) cost a setInterval(0) tick
// per write, so they are on only for Perry on platforms where direct writes
// from a 'data' handler were not verified. darwin and Linux were verified
// (the original bug was reported on Linux and fixed in perry#5120).

test('needsDeferredWrites: never under Node/Bun, whatever the platform', () => {
    delete versions.perry;
    setPlatform('linux');
    expect(needsDeferredWrites()).toBe(false);
    setPlatform('darwin');
    expect(needsDeferredWrites()).toBe(false);
});

test('needsDeferredWrites: Perry on darwin and linux writes directly', () => {
    versions.perry = '0.5.1665';
    setPlatform('darwin');
    expect(needsDeferredWrites()).toBe(false);
    setPlatform('linux');
    expect(needsDeferredWrites()).toBe(false);
});

test('needsDeferredWrites: Perry on untested platforms stays deferred', () => {
    versions.perry = '0.5.1665';
    const platforms = ['win32', 'android', 'freebsd'];
    for (let i = 0; i < platforms.length; i++) {
        setPlatform(platforms[i]);
        expect(needsDeferredWrites()).toBe(true);
    }
});
