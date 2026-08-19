/**
 * Tests for the web channel's client → agent upload staging.
 *
 * Two properties carry the weight here. Claiming is destructive, because a
 * staged file belongs to exactly one message and a replayed frame must not be
 * able to attach it twice. And the caller-supplied halves of every path — the
 * filename on the query string, the upload id on a later frame — have to hold
 * against the same hostile input the serving side already guards against.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TEST_DATA_DIR = path.join(os.tmpdir(), 'nanoclaw-test-web-uploads');

vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  return { ...actual, DATA_DIR: TEST_DATA_DIR };
});

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { MAX_UPLOAD_BYTES, WEB_UPLOADS_DIR, claimUploads, removeUpload, stageUpload, sweepUploads } =
  await import('./web-uploads.js');

beforeEach(() => {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

afterEach(() => {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('stageUpload', () => {
  it('writes the bytes under a minted id and reports the size', () => {
    const staged = stageUpload('notes.txt', Buffer.from('hello'));

    expect(staged).not.toBeNull();
    expect(staged!.filename).toBe('notes.txt');
    expect(staged!.size).toBe(5);
    expect(fs.readFileSync(path.join(WEB_UPLOADS_DIR, staged!.uploadId, 'notes.txt'), 'utf8')).toBe('hello');
  });

  it('mints a distinct id per upload, so same-named files never collide', () => {
    const a = stageUpload('photo.png', Buffer.from('one'));
    const b = stageUpload('photo.png', Buffer.from('two'));

    expect(a!.uploadId).not.toBe(b!.uploadId);
    expect(fs.readFileSync(path.join(WEB_UPLOADS_DIR, a!.uploadId, 'photo.png'), 'utf8')).toBe('one');
    expect(fs.readFileSync(path.join(WEB_UPLOADS_DIR, b!.uploadId, 'photo.png'), 'utf8')).toBe('two');
  });

  it('refuses a traversing filename rather than writing outside the store', () => {
    expect(stageUpload('../../escaped.txt', Buffer.from('x'))).toBeNull();
    expect(stageUpload('sub/dir.txt', Buffer.from('x'))).toBeNull();
    expect(stageUpload('..', Buffer.from('x'))).toBeNull();
    expect(fs.existsSync(WEB_UPLOADS_DIR)).toBe(false);
  });

  it('refuses an empty upload and one over the per-file cap', () => {
    expect(stageUpload('empty.bin', Buffer.alloc(0))).toBeNull();
    expect(stageUpload('huge.bin', Buffer.alloc(MAX_UPLOAD_BYTES + 1))).toBeNull();
  });
});

describe('claimUploads', () => {
  it('returns the bytes and deletes the staged copy', () => {
    const staged = stageUpload('doc.pdf', Buffer.from('PDFDATA'))!;

    const claimed = claimUploads([staged.uploadId]);

    expect(claimed).toHaveLength(1);
    expect(claimed[0].filename).toBe('doc.pdf');
    expect(claimed[0].data.toString()).toBe('PDFDATA');
    expect(fs.existsSync(path.join(WEB_UPLOADS_DIR, staged.uploadId))).toBe(false);
  });

  it('yields a file once when the same id is claimed twice', () => {
    const staged = stageUpload('once.txt', Buffer.from('data'))!;

    expect(claimUploads([staged.uploadId])).toHaveLength(1);
    // A retried frame naming the same id finds nothing left.
    expect(claimUploads([staged.uploadId])).toHaveLength(0);
  });

  it('ignores a repeated id within one claim', () => {
    const staged = stageUpload('dup.txt', Buffer.from('data'))!;

    expect(claimUploads([staged.uploadId, staged.uploadId])).toHaveLength(1);
  });

  it('skips unknown ids but still returns the files that resolved', () => {
    const staged = stageUpload('real.txt', Buffer.from('data'))!;

    const claimed = claimUploads(['up-does-not-exist', staged.uploadId]);

    expect(claimed.map((f) => f.filename)).toEqual(['real.txt']);
  });

  it('refuses an id that would escape the store', () => {
    stageUpload('victim.txt', Buffer.from('data'));

    expect(claimUploads(['../../etc'])).toHaveLength(0);
    expect(claimUploads(['..'])).toHaveLength(0);
  });

  it('stops once the per-message budget is exceeded', () => {
    const a = stageUpload('a.bin', Buffer.alloc(100, 1))!;
    const b = stageUpload('b.bin', Buffer.alloc(100, 2))!;

    const claimed = claimUploads([a.uploadId, b.uploadId], 150);

    expect(claimed.map((f) => f.filename)).toEqual(['a.bin']);
  });

  it('does not follow a symlinked upload directory', () => {
    const outside = path.join(TEST_DATA_DIR, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET');

    fs.mkdirSync(WEB_UPLOADS_DIR, { recursive: true });
    fs.symlinkSync(outside, path.join(WEB_UPLOADS_DIR, 'up-evil'));

    expect(claimUploads(['up-evil'])).toHaveLength(0);
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('SECRET');
  });

  it('does not follow a symlinked file inside an upload directory', () => {
    const secret = path.join(TEST_DATA_DIR, 'secret.txt');
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
    fs.writeFileSync(secret, 'SECRET');

    const dir = path.join(WEB_UPLOADS_DIR, 'up-sym');
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(secret, path.join(dir, 'innocent.txt'));

    expect(claimUploads(['up-sym'])).toHaveLength(0);
  });
});

describe('sweepUploads', () => {
  it('collects an upload no frame ever claimed', () => {
    const staged = stageUpload('orphan.txt', Buffer.from('data'))!;
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(path.join(WEB_UPLOADS_DIR, staged.uploadId), old, old);

    expect(sweepUploads(5_000)).toEqual([staged.uploadId]);
    expect(fs.existsSync(path.join(WEB_UPLOADS_DIR, staged.uploadId))).toBe(false);
  });

  it('leaves an upload still inside its window alone', () => {
    const staged = stageUpload('fresh.txt', Buffer.from('data'))!;

    expect(sweepUploads(60_000)).toEqual([]);
    expect(fs.existsSync(path.join(WEB_UPLOADS_DIR, staged.uploadId))).toBe(true);
  });

  it('is a no-op before anything has been staged', () => {
    expect(sweepUploads()).toEqual([]);
  });

  it('unlinks a symlink without recursing through it', () => {
    const outside = path.join(TEST_DATA_DIR, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'KEEP');

    fs.mkdirSync(WEB_UPLOADS_DIR, { recursive: true });
    fs.symlinkSync(outside, path.join(WEB_UPLOADS_DIR, 'up-link'));

    expect(sweepUploads(0)).toEqual(['up-link']);
    expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('KEEP');
  });
});

describe('removeUpload', () => {
  it('is silent on an id that was never staged', () => {
    expect(() => removeUpload('up-nope')).not.toThrow();
  });

  it('refuses to remove through a traversing id', () => {
    const victim = path.join(TEST_DATA_DIR, 'victim');
    fs.mkdirSync(victim, { recursive: true });

    removeUpload('../victim');

    expect(fs.existsSync(victim)).toBe(true);
  });
});
