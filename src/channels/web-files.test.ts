/**
 * Tests for the web channel's attachment store.
 *
 * Covers the two things that make it different from every other channel's
 * file path: the bytes outlive the delivery that produced them (nothing here
 * ever deletes), and the store is addressed by URL segments that arrive from
 * an HTTP caller, so every path guard has to hold against hostile input.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DATA_DIR = path.join(os.tmpdir(), 'nanoclaw-test-web-files');

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  return { ...actual, DATA_DIR: TEST_DATA_DIR };
});

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const {
  WEB_FILES_DIR,
  WEB_FILES_MAX_BYTES,
  contentTypeFor,
  describeStoredFiles,
  fileUrlPath,
  pruneWebFiles,
  resolveStoredFile,
  storeOutboundFiles,
} = await import('./web-files.js');

/** Store one message of `bytes` bytes, backdated so ordering is deterministic. */
function storeAged(messageId: string, bytes: number, ageMs: number): void {
  storeOutboundFiles(messageId, [{ filename: 'blob.bin', data: Buffer.alloc(bytes, 1) }]);
  const when = new Date(Date.now() - ageMs);
  const dir = path.join(WEB_FILES_DIR, messageId);
  fs.utimesSync(path.join(dir, 'blob.bin'), when, when);
  fs.utimesSync(dir, when, when);
}

beforeEach(() => {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

afterEach(() => {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('storeOutboundFiles', () => {
  it('writes the bytes and returns a fetchable ref per file', () => {
    const refs = storeOutboundFiles('web-out-1', [
      { filename: 'report.pdf', data: Buffer.from('pdf bytes') },
      { filename: 'chart.png', data: Buffer.from('png') },
    ]);

    expect(refs).toEqual([
      { filename: 'report.pdf', size: 9, url: '/api/files/web-out-1/report.pdf' },
      { filename: 'chart.png', size: 3, url: '/api/files/web-out-1/chart.png' },
    ]);
    expect(fs.readFileSync(path.join(WEB_FILES_DIR, 'web-out-1', 'report.pdf'), 'utf8')).toBe('pdf bytes');
  });

  it('keeps files after the message that delivered them is long gone', () => {
    storeOutboundFiles('web-out-1', [{ filename: 'a.txt', data: Buffer.from('x') }]);
    // Nothing in the module offers deletion — the closest thing to a "delivery
    // finished" signal is another delivery, which must not disturb the first.
    storeOutboundFiles('web-out-2', [{ filename: 'b.txt', data: Buffer.from('y') }]);

    expect(resolveStoredFile('web-out-1', 'a.txt')).not.toBeNull();
    expect(resolveStoredFile('web-out-2', 'b.txt')).not.toBeNull();
  });

  it('percent-encodes url segments so odd filenames stay addressable', () => {
    const [ref] = storeOutboundFiles('web-out-1', [{ filename: 'q3 report #2.pdf', data: Buffer.from('x') }]);
    expect(ref.url).toBe('/api/files/web-out-1/q3%20report%20%232.pdf');
    expect(decodeURIComponent(ref.url.split('/').pop()!)).toBe('q3 report #2.pdf');
  });

  it('drops traversal filenames rather than writing outside the store', () => {
    const refs = storeOutboundFiles('web-out-1', [
      { filename: '../escaped.txt', data: Buffer.from('bad') },
      { filename: 'fine.txt', data: Buffer.from('ok') },
    ]);

    expect(refs.map((r) => r.filename)).toEqual(['fine.txt']);
    expect(fs.existsSync(path.join(TEST_DATA_DIR, 'escaped.txt'))).toBe(false);
  });

  it('refuses a traversal message id outright', () => {
    expect(storeOutboundFiles('../..', [{ filename: 'a.txt', data: Buffer.from('x') }])).toEqual([]);
  });

  it('keeps the first of a duplicated filename, since the url cannot address both', () => {
    const refs = storeOutboundFiles('web-out-1', [
      { filename: 'a.txt', data: Buffer.from('first') },
      { filename: 'a.txt', data: Buffer.from('second') },
    ]);

    expect(refs).toHaveLength(1);
    expect(fs.readFileSync(path.join(WEB_FILES_DIR, 'web-out-1', 'a.txt'), 'utf8')).toBe('first');
  });
});

describe('pruneWebFiles', () => {
  it('does nothing while the store is under budget', () => {
    storeAged('web-out-1', 1000, 3000);
    storeAged('web-out-2', 1000, 2000);

    expect(pruneWebFiles({ maxBytes: 10_000 })).toMatchObject({ removed: [], freedBytes: 0, totalBytes: 2000 });
    expect(resolveStoredFile('web-out-1', 'blob.bin')).not.toBeNull();
  });

  it('deletes oldest-first until the store fits', () => {
    storeAged('web-out-old', 1000, 30_000);
    storeAged('web-out-mid', 1000, 20_000);
    storeAged('web-out-new', 1000, 10_000);

    const result = pruneWebFiles({ maxBytes: 2000 });

    expect(result.removed).toEqual(['web-out-old']);
    expect(result.totalBytes).toBe(2000);
    expect(result.freedBytes).toBe(1000);
    expect(resolveStoredFile('web-out-old', 'blob.bin')).toBeNull();
    expect(resolveStoredFile('web-out-mid', 'blob.bin')).not.toBeNull();
    expect(resolveStoredFile('web-out-new', 'blob.bin')).not.toBeNull();
  });

  it('keeps deleting until it is under, not merely at, the overshoot', () => {
    storeAged('web-out-1', 1000, 40_000);
    storeAged('web-out-2', 1000, 30_000);
    storeAged('web-out-3', 1000, 20_000);
    storeAged('web-out-4', 1000, 10_000);

    expect(pruneWebFiles({ maxBytes: 1500 }).removed).toEqual(['web-out-1', 'web-out-2', 'web-out-3']);
    expect(pruneWebFiles({ maxBytes: 1500 }).totalBytes).toBe(1000);
  });

  it('frees a whole message at a time, never half its attachments', () => {
    storeOutboundFiles('web-out-old', [
      { filename: 'a.bin', data: Buffer.alloc(1000, 1) },
      { filename: 'b.bin', data: Buffer.alloc(1000, 1) },
    ]);
    const when = new Date(Date.now() - 30_000);
    for (const f of ['a.bin', 'b.bin']) {
      fs.utimesSync(path.join(WEB_FILES_DIR, 'web-out-old', f), when, when);
    }
    fs.utimesSync(path.join(WEB_FILES_DIR, 'web-out-old'), when, when);
    storeAged('web-out-new', 1000, 10_000);

    pruneWebFiles({ maxBytes: 1500 });

    // A turn with one surviving image and one 404 reads as a bug; aging the
    // whole turn out reads as history.
    expect(resolveStoredFile('web-out-old', 'a.bin')).toBeNull();
    expect(resolveStoredFile('web-out-old', 'b.bin')).toBeNull();
  });

  it('never evicts the message being stored, even alone over budget', () => {
    storeAged('web-out-old', 1000, 30_000);

    // The delivery whose frame is about to go out: bigger than the budget by
    // itself, so everything else goes and it still stays.
    storeOutboundFiles('web-out-huge', [{ filename: 'big.bin', data: Buffer.alloc(4000, 1) }]);
    pruneWebFiles({ maxBytes: 2000, keep: 'web-out-huge' });

    expect(resolveStoredFile('web-out-huge', 'big.bin')).not.toBeNull();
    expect(resolveStoredFile('web-out-old', 'blob.bin')).toBeNull();
  });

  it('is a no-op on a store that does not exist yet', () => {
    fs.rmSync(WEB_FILES_DIR, { recursive: true, force: true });
    expect(pruneWebFiles({ maxBytes: 10 })).toEqual({ totalBytes: 0, removed: [], freedBytes: 0 });
  });

  it('defaults to a 512MB budget', () => {
    expect(WEB_FILES_MAX_BYTES).toBe(512 * 1024 * 1024);
    // Nothing real can hit that in a test, so just assert the default path
    // leaves a small store alone.
    storeAged('web-out-1', 1000, 1000);
    expect(pruneWebFiles().removed).toEqual([]);
  });
});

describe('storeOutboundFiles pruning', () => {
  it('prunes on write, so the store cannot grow past its budget unattended', () => {
    storeAged('web-out-old', 1000, 30_000);
    storeAged('web-out-mid', 1000, 20_000);

    // No separate prune call: storing is the only thing that grows the store,
    // so storing is what has to enforce the budget.
    storeOutboundFiles('web-out-new', [{ filename: 'new.bin', data: Buffer.alloc(1000, 1) }], 2000);

    expect(resolveStoredFile('web-out-new', 'new.bin')).not.toBeNull();
    expect(resolveStoredFile('web-out-mid', 'blob.bin')).not.toBeNull();
    expect(resolveStoredFile('web-out-old', 'blob.bin')).toBeNull();
  });

  it('returns the refs for what it stored even when the write forced a prune', () => {
    storeAged('web-out-old', 1000, 30_000);

    const refs = storeOutboundFiles('web-out-new', [{ filename: 'new.bin', data: Buffer.alloc(1000, 1) }], 1000);

    expect(refs).toEqual([{ filename: 'new.bin', size: 1000, url: '/api/files/web-out-new/new.bin' }]);
    expect(resolveStoredFile('web-out-new', 'new.bin')).not.toBeNull();
  });
});

describe('resolveStoredFile', () => {
  beforeEach(() => {
    storeOutboundFiles('web-out-1', [{ filename: 'a.txt', data: Buffer.from('hello') }]);
  });

  it('resolves a stored file with its type and inline disposition', () => {
    expect(resolveStoredFile('web-out-1', 'a.txt')).toMatchObject({
      size: 5,
      contentType: 'text/plain',
      inline: true,
    });
  });

  it('marks types a browser must not render in place as non-inline', () => {
    storeOutboundFiles('web-out-2', [{ filename: 'page.html', data: Buffer.from('<script>') }]);
    expect(resolveStoredFile('web-out-2', 'page.html')).toMatchObject({ contentType: 'text/html', inline: false });
  });

  it('returns null for traversal in either segment', () => {
    expect(resolveStoredFile('web-out-1', '../../etc/passwd')).toBeNull();
    expect(resolveStoredFile('..', 'a.txt')).toBeNull();
    expect(resolveStoredFile('web-out-1', '..')).toBeNull();
  });

  it('returns null for a symlink pointing out of the store', () => {
    const target = path.join(TEST_DATA_DIR, 'secret.txt');
    fs.writeFileSync(target, 'classified');
    fs.symlinkSync(target, path.join(WEB_FILES_DIR, 'web-out-1', 'link.txt'));

    expect(resolveStoredFile('web-out-1', 'link.txt')).toBeNull();
  });

  it('returns null for a file that was never stored', () => {
    expect(resolveStoredFile('web-out-1', 'missing.txt')).toBeNull();
    expect(resolveStoredFile('web-out-nope', 'a.txt')).toBeNull();
  });
});

describe('describeStoredFiles', () => {
  it('rebuilds the same refs a live frame carried', () => {
    const stored = storeOutboundFiles('web-out-1', [{ filename: 'a.txt', data: Buffer.from('hello') }]);
    expect(describeStoredFiles('web-out-1', ['a.txt'])).toEqual(stored);
  });

  it('omits declared files whose bytes are not on disk', () => {
    // What a message delivered before this store existed looks like: the
    // messages_out row still declares a filename, nothing backs it.
    expect(describeStoredFiles('web-out-old', ['gone.pdf'])).toEqual([]);
  });
});

describe('contentTypeFor', () => {
  it('maps known extensions and falls back to octet-stream', () => {
    expect(contentTypeFor('a.png')).toBe('image/png');
    expect(contentTypeFor('A.PDF')).toBe('application/pdf');
    expect(contentTypeFor('archive.bin')).toBe('application/octet-stream');
    expect(contentTypeFor('noext')).toBe('application/octet-stream');
  });
});

describe('fileUrlPath', () => {
  it('encodes both segments', () => {
    expect(fileUrlPath('web-out-1', 'a b.txt')).toBe('/api/files/web-out-1/a%20b.txt');
  });
});
