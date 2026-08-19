/**
 * Staging store for client → agent uploads on the web channel.
 *
 * The mirror image of `web-files.ts`, and deliberately not the same store.
 * Outbound files are durable: a URL sitting in a transcript must still resolve
 * days later, so those bytes are kept until the budget evicts them. These
 * bytes are the opposite — they exist only for the gap between "the browser
 * finished uploading" and "the `message` frame naming them arrived", which is
 * normally milliseconds and always the same session. Once that frame lands the
 * bytes are copied where they belong and the staging copy is gone.
 *
 * Why the gap exists at all: a WebSocket frame is the wrong place for bytes.
 * `ws` buffers a whole frame before the handler sees it and frames on one
 * socket are strictly ordered, so a large base64 payload would stall acks and
 * typing indicators behind it. An HTTP POST streams alongside the socket,
 * gives the browser real upload progress, and lets a file be attached before
 * the user has typed anything.
 *
 *   data/web-uploads/<uploadId>/<filename>
 *
 * `uploadId` is minted here and never comes from the caller, so it is the one
 * path segment that is trustworthy by construction. `filename` is not — it
 * arrives on the query string — so it goes through `isSafeAttachmentName`
 * plus a realpath containment check, exactly as the outbound store does.
 *
 * Orphans are inevitable: a tab that uploads and is then closed leaves bytes
 * no frame will ever claim. Nothing else would collect them, so a TTL sweep
 * does. The window is generous because the only cost of keeping an orphan a
 * while longer is disk, while expiring one early breaks a real upload.
 */
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

import { isSafeAttachmentName } from '../attachment-safety.js';
import { DATA_DIR } from '../config.js';
import { log } from '../log.js';

export const WEB_UPLOADS_DIR = path.join(DATA_DIR, 'web-uploads');

/** URL the adapter accepts uploads on. */
export const UPLOADS_ROUTE = '/api/uploads';

/**
 * Per-file cap. The bytes become a base64 string in host memory on the way
 * into the session inbox (see `extractAttachmentFiles`), so this bounds a
 * transient ~1.4x spike, not just disk.
 */
export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;

/** Per-message cap across every file one `message` frame claims. */
export const MAX_MESSAGE_UPLOAD_BYTES = 64 * 1024 * 1024;

/** How long an unclaimed upload survives before the sweep collects it. */
export const UPLOAD_TTL_MS = 60 * 60 * 1000;

/** What the upload endpoint hands back, and what a frame later claims. */
export interface StagedUpload {
  uploadId: string;
  filename: string;
  size: number;
}

/** A claimed upload, with its bytes read off disk. */
export interface ClaimedUpload {
  filename: string;
  size: number;
  data: Buffer;
}

/**
 * Write one uploaded file to the staging area.
 *
 * Returns null rather than throwing on a bad name or a failed write: the
 * caller's job is to turn that into a 4xx, and there is nothing here worth
 * distinguishing to an HTTP client.
 */
export function stageUpload(filename: string, data: Buffer): StagedUpload | null {
  if (!isSafeAttachmentName(filename)) {
    log.warn('Web uploads: rejecting unsafe filename', { filename });
    return null;
  }
  if (data.length === 0 || data.length > MAX_UPLOAD_BYTES) {
    log.warn('Web uploads: rejecting out-of-range upload', { filename, size: data.length });
    return null;
  }

  // Minted, never accepted from the caller — this is what makes the directory
  // segment safe without validating it.
  const uploadId = `up-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const dir = path.join(WEB_UPLOADS_DIR, uploadId);

  try {
    fs.mkdirSync(dir, { recursive: true });
    // wx = exclusive create. The id is fresh, so an existing file here means
    // something is wrong (or a symlink was pre-placed); either way, refuse
    // rather than follow it.
    fs.writeFileSync(path.join(dir, filename), data, { flag: 'wx' });
  } catch (err) {
    log.error('Web uploads: failed to stage file', { uploadId, filename, err });
    return null;
  }

  log.info('Web upload staged', { uploadId, filename, size: data.length });
  return { uploadId, filename, size: data.length };
}

/** Locate a staged file, with the same guards the outbound store applies. */
function resolveStaged(uploadId: string): { dir: string; file: string; filename: string; size: number } | null {
  if (!isSafeAttachmentName(uploadId)) return null;

  const dir = path.join(WEB_UPLOADS_DIR, uploadId);
  try {
    const dirStat = fs.lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;

    // Exactly one file per upload — the endpoint writes one and nothing else
    // may add to the directory, so anything other than a single regular file
    // means the directory has been tampered with.
    const entries = fs.readdirSync(dir);
    if (entries.length !== 1) return null;
    const filename = entries[0];
    if (!isSafeAttachmentName(filename)) return null;

    const file = path.join(dir, filename);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;

    const realDir = fs.realpathSync(dir);
    const realFile = fs.realpathSync(file);
    if (path.dirname(realFile) !== realDir) {
      log.warn('Web uploads: refusing file outside its upload directory', { uploadId, filename });
      return null;
    }

    return { dir, file: realFile, filename, size: stat.size };
  } catch {
    return null;
  }
}

/**
 * Read and remove the uploads a `message` frame claimed.
 *
 * Removal is the point: a staged file belongs to exactly one message, so
 * claiming it twice — a retried frame, or two frames naming the same id — must
 * yield the file once. Ids that resolve to nothing are skipped silently; the
 * caller decides whether a message with fewer files than asked for is still
 * worth sending (it is — a lost attachment beats a lost message).
 *
 * The running total is checked against `maxTotalBytes` as files are read, so a
 * set of individually-legal uploads cannot add up to an unbounded message.
 */
export function claimUploads(uploadIds: string[], maxTotalBytes: number = MAX_MESSAGE_UPLOAD_BYTES): ClaimedUpload[] {
  const claimed: ClaimedUpload[] = [];
  const seen = new Set<string>();
  let total = 0;

  for (const uploadId of uploadIds) {
    if (typeof uploadId !== 'string' || seen.has(uploadId)) continue;
    seen.add(uploadId);

    const staged = resolveStaged(uploadId);
    if (!staged) {
      log.warn('Web uploads: claimed id has no staged file', { uploadId });
      continue;
    }

    if (total + staged.size > maxTotalBytes) {
      log.warn('Web uploads: message exceeds the total upload budget, dropping the rest', {
        uploadId,
        total,
        maxTotalBytes,
      });
      break;
    }

    try {
      const data = fs.readFileSync(staged.file);
      claimed.push({ filename: staged.filename, size: staged.size, data });
      total += staged.size;
    } catch (err) {
      log.error('Web uploads: failed to read staged file', { uploadId, err });
    } finally {
      // Removed whether or not the read worked: a file that cannot be read is
      // not going to be readable on a retry either, and leaving it would just
      // hand the sweep something to do later.
      removeUpload(uploadId);
    }
  }

  return claimed;
}

/** Delete one staged upload's directory. Safe to call on an unknown id. */
export function removeUpload(uploadId: string): void {
  if (!isSafeAttachmentName(uploadId)) return;
  try {
    fs.rmSync(path.join(WEB_UPLOADS_DIR, uploadId), { recursive: true, force: true });
  } catch (err) {
    log.warn('Web uploads: failed to remove staged upload', { uploadId, err });
  }
}

/**
 * Collect staged uploads older than `maxAgeMs` that no frame ever claimed.
 *
 * Returns the ids removed, which is what the tests assert on — the adapter
 * itself only needs the side effect.
 */
export function sweepUploads(maxAgeMs: number = UPLOAD_TTL_MS): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(WEB_UPLOADS_DIR);
  } catch {
    return []; // nothing staged yet
  }

  const cutoff = Date.now() - maxAgeMs;
  const removed: string[] = [];

  for (const name of names) {
    const dir = path.join(WEB_UPLOADS_DIR, name);
    try {
      const stat = fs.lstatSync(dir);
      // A symlink here is not ours; unlink the link itself and never recurse
      // through it into someone else's directory.
      if (stat.isSymbolicLink()) {
        fs.rmSync(dir, { force: true });
        removed.push(name);
        continue;
      }
      if (!stat.isDirectory()) continue;
      if (stat.mtimeMs > cutoff) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(name);
    } catch {
      continue; // vanished mid-sweep, or claimed by a frame just now
    }
  }

  if (removed.length > 0) log.info('Web uploads swept', { removed: removed.length });
  return removed;
}
