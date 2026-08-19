/**
 * Durable attachment store for the web channel.
 *
 * The other channels hand agent-produced files straight to a platform that
 * then owns them: the Chat SDK bridge uploads buffers to Slack/Telegram,
 * Signal materializes a temp file for signal-cli and unlinks it in a
 * `finally`. The web channel has no such platform — its client is a browser
 * on the other end of a WebSocket, and a JSON text frame is the wrong place
 * for bytes. So the host keeps the bytes itself and hands the client a URL.
 *
 * That makes retention our problem. There is no moment at which the host can
 * know a file has been "collected" — a URL sitting in a transcript is fetched
 * whenever the operator scrolls back to it, days later, from a tab that was
 * closed in between, possibly more than once. So nothing here expires on a
 * clock or on delivery: a file stays until the store outgrows its budget, and
 * then the OLDEST messages' files go first, on the theory that recent
 * scrollback is what actually gets read. Old links can therefore 404; both the
 * live frame path and history omit files whose bytes are gone, so a turn
 * degrades to its text rather than to a broken image.
 *
 * Layout mirrors the session outbox it is copied from — one directory per
 * delivered message, files by their display name inside it:
 *
 *   data/web-files/<messageId>/<filename>
 *
 * `messageId` is the id `deliver()` returns, which the host records as
 * `delivered.platform_message_id`. That is what lets `web-history.ts`
 * reconstruct the same URLs when serving scrollback: it reads the declared
 * filenames out of the `messages_out` row and the message id out of the
 * `delivered` row, with no extra bookkeeping to drift.
 *
 * Every path built here from an untrusted segment goes through
 * `isSafeAttachmentName` plus a realpath containment check, exactly as
 * `readOutboxFiles` does on the way in — the filename originates with the
 * agent, and the URL segments originate with an HTTP caller.
 */
import fs from 'fs';
import path from 'path';

import { isSafeAttachmentName } from '../attachment-safety.js';
import { DATA_DIR } from '../config.js';
import { log } from '../log.js';
import type { OutboundFile } from './adapter.js';

export const WEB_FILES_DIR = path.join(DATA_DIR, 'web-files');

/**
 * Budget for the whole store. Reached only by an agent that sends a lot of
 * large files; a text-heavy install never approaches it.
 */
export const WEB_FILES_MAX_BYTES = 512 * 1024 * 1024;

/** URL prefix the adapter serves these on. */
export const FILES_ROUTE = '/api/files/';

/** One attachment as the protocol describes it to the client. */
export interface WebFileRef {
  filename: string;
  /** Bytes on disk, so the client can render a size without fetching. */
  size: number;
  /** Host-relative; the client resolves it against its own base URL. */
  url: string;
}

/**
 * Types safe to render in place. Everything else downloads: the client is a
 * web app, and an inline `text/html` from this origin would run as script
 * against whatever the operator has loaded there.
 */
const INLINE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/heic',
  'application/pdf',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/mp4',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'text/plain',
]);

const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  pdf: 'application/pdf',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  zip: 'application/zip',
  tar: 'application/x-tar',
  gz: 'application/gzip',
};

export function contentTypeFor(filename: string): string {
  const ext = path.extname(filename).slice(1).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}

/** Percent-encode each segment; a filename may hold spaces, `#`, `?`, … */
export function fileUrlPath(messageId: string, filename: string): string {
  return `${FILES_ROUTE}${encodeURIComponent(messageId)}/${encodeURIComponent(filename)}`;
}

/**
 * Copy one delivered message's attachments into the store.
 *
 * Called from `deliver()`, whose buffers came from the session outbox — which
 * `delivery.ts` deletes as soon as `deliver()` returns. Writing them here is
 * therefore not an optimization but the only chance to keep them.
 *
 * Returns the refs to put on the wire. A file that cannot be written is
 * dropped from the result rather than failing the message: a reply that
 * arrives without its attachment beats a reply that never arrives.
 *
 * `maxBytes` is the budget the write is pruned back to afterwards. It is a
 * parameter rather than a read of the constant because the budget is a policy
 * belonging to whoever owns the store, not a fact about storing.
 */
export function storeOutboundFiles(
  messageId: string,
  files: OutboundFile[],
  maxBytes: number = WEB_FILES_MAX_BYTES,
): WebFileRef[] {
  if (!isSafeAttachmentName(messageId)) {
    log.warn('Web files: rejecting unsafe message id', { messageId });
    return [];
  }

  const dir = path.join(WEB_FILES_DIR, messageId);
  const refs: WebFileRef[] = [];
  const seen = new Set<string>();

  for (const file of files) {
    if (!isSafeAttachmentName(file.filename)) {
      log.warn('Web files: rejecting unsafe filename', { messageId, filename: file.filename });
      continue;
    }
    // The URL is derived from the name, so a repeat within one message would
    // address a single file twice. First one wins.
    if (seen.has(file.filename)) {
      log.warn('Web files: duplicate filename in one message, keeping the first', {
        messageId,
        filename: file.filename,
      });
      continue;
    }
    seen.add(file.filename);

    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, file.filename), file.data);
      refs.push({
        filename: file.filename,
        size: file.data.length,
        url: fileUrlPath(messageId, file.filename),
      });
    } catch (err) {
      log.error('Web files: failed to store attachment', { messageId, filename: file.filename, err });
    }
  }

  if (refs.length > 0) {
    log.info('Web files stored', { messageId, count: refs.length });
    // Exempt what we just wrote: it is about to be announced to the client.
    pruneWebFiles({ maxBytes, keep: messageId });
  }
  return refs;
}

/** One message's directory, as the pruner sees it. */
interface StoredMessage {
  name: string;
  bytes: number;
  /** Newest mtime in the directory — when its files were written. */
  mtimeMs: number;
}

function scanStore(): StoredMessage[] {
  let names: string[];
  try {
    names = fs.readdirSync(WEB_FILES_DIR);
  } catch {
    return []; // store not created yet
  }

  const messages: StoredMessage[] = [];
  for (const name of names) {
    const dir = path.join(WEB_FILES_DIR, name);
    let bytes = 0;
    let mtimeMs = 0;
    try {
      const dirStat = fs.lstatSync(dir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;
      mtimeMs = dirStat.mtimeMs;
      for (const entry of fs.readdirSync(dir)) {
        const stat = fs.lstatSync(path.join(dir, entry));
        // Symlinks contribute no bytes of ours and must not be followed into
        // someone else's file — the size accounting would be a lie and the
        // deletion below only ever unlinks the link itself.
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        bytes += stat.size;
        if (stat.mtimeMs > mtimeMs) mtimeMs = stat.mtimeMs;
      }
    } catch {
      continue; // vanished mid-scan, or unreadable — not ours to account for
    }
    messages.push({ name, bytes, mtimeMs });
  }
  return messages;
}

export interface PruneResult {
  /** Bytes in the store after pruning. */
  totalBytes: number;
  /** Message directories deleted. */
  removed: string[];
  freedBytes: number;
}

/**
 * Enforce the store's byte budget, oldest message first.
 *
 * Runs after each store, which is the only time the store grows — so there is
 * no sweep to schedule and no way to drift far past the budget: one delivery
 * can overshoot it by at most that delivery's own size.
 *
 * Deletion is per MESSAGE, never per file. A message's attachments were sent
 * as one turn and are rendered as one; freeing half of them would leave a turn
 * with some images and some 404s, which reads as a bug rather than as history
 * aging out.
 *
 * `keep` exempts the message just stored. Without it a single delivery larger
 * than the budget would delete itself before its own frame reached the client.
 */
export function pruneWebFiles(opts: { maxBytes?: number; keep?: string } = {}): PruneResult {
  const maxBytes = opts.maxBytes ?? WEB_FILES_MAX_BYTES;
  const messages = scanStore();
  let totalBytes = messages.reduce((sum, m) => sum + m.bytes, 0);
  const removed: string[] = [];
  let freedBytes = 0;

  if (totalBytes <= maxBytes) return { totalBytes, removed, freedBytes };

  // Oldest first. The name is a tiebreak only — it embeds a millisecond clock,
  // so it orders correctly for anything written in the same millisecond, while
  // mtime stays the primary key so a restored/copied store still ages sanely.
  messages.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));

  for (const message of messages) {
    if (totalBytes <= maxBytes) break;
    if (message.name === opts.keep) continue;
    try {
      fs.rmSync(path.join(WEB_FILES_DIR, message.name), { recursive: true, force: true });
    } catch (err) {
      log.warn('Web files: failed to prune message directory', { messageId: message.name, err });
      continue;
    }
    totalBytes -= message.bytes;
    freedBytes += message.bytes;
    removed.push(message.name);
  }

  if (removed.length > 0) {
    log.info('Web files pruned', { removed: removed.length, freedBytes, totalBytes, maxBytes });
  }
  if (totalBytes > maxBytes) {
    // Only reachable when the exempt message alone exceeds the budget: it is
    // kept anyway, because dropping the reply the operator is waiting on to
    // satisfy a disk budget is the worse failure.
    log.warn('Web files still over budget after pruning', { totalBytes, maxBytes, keep: opts.keep });
  }

  return { totalBytes, removed, freedBytes };
}

/**
 * Rebuild the refs for a message already on disk, for history frames.
 *
 * `filenames` are the names declared in the `messages_out` row. A name with no
 * file behind it is omitted — messages delivered before this store existed
 * declare files that were never copied here, and scrollback over them should
 * show the text without a dead link.
 */
export function describeStoredFiles(messageId: string, filenames: string[]): WebFileRef[] {
  const refs: WebFileRef[] = [];
  for (const filename of filenames) {
    const resolved = resolveStoredFile(messageId, filename);
    if (!resolved) continue;
    refs.push({ filename, size: resolved.size, url: fileUrlPath(messageId, filename) });
  }
  return refs;
}

export interface ResolvedWebFile {
  path: string;
  size: number;
  contentType: string;
  /** Whether the browser may render it in place rather than download it. */
  inline: boolean;
}

/**
 * Locate one stored file for serving. Both segments arrive from an HTTP
 * caller, so they get the same treatment as any other untrusted path input:
 * name-shape guard, then lstat (no symlinks, regular files only), then a
 * realpath containment check against the message directory.
 */
export function resolveStoredFile(messageId: string, filename: string): ResolvedWebFile | null {
  if (!isSafeAttachmentName(messageId) || !isSafeAttachmentName(filename)) return null;

  const dir = path.join(WEB_FILES_DIR, messageId);
  const filePath = path.join(dir, filename);

  try {
    const dirStat = fs.lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return null;

    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;

    const realDir = fs.realpathSync(dir);
    const realFile = fs.realpathSync(filePath);
    if (path.dirname(realFile) !== realDir) {
      log.warn('Web files: refusing file outside its message directory', { messageId, filename });
      return null;
    }

    const contentType = contentTypeFor(filename);
    return { path: realFile, size: stat.size, contentType, inline: INLINE_TYPES.has(contentType) };
  } catch {
    return null; // missing is the common case — not worth a log line per 404
  }
}
