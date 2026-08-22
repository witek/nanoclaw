/**
 * Durable transcript reader for the web channel.
 *
 * The session DBs are the authoritative record of a conversation, so `history`
 * frames are served from them rather than from anything the adapter keeps in
 * memory. One web conversation is one messaging group wired `session_mode:
 * 'shared'` with `threads: false`, so it resolves to exactly one session and
 * therefore one `inbound.db` / `outbound.db` pair.
 *
 * ## Why this projects instead of dumping rows
 *
 * The session DBs are a log of everything the session touched, not a
 * transcript. Serving them raw would make history disagree with the live
 * stream, because the live stream is ALREADY projected: `deliverMessage` in
 * `src/delivery.ts` returns early — never reaching `adapter.deliver()` — for
 * `kind: 'system'`, `kind: 'task_log'` and agent-to-agent rows. A client that
 * scrolled back would see machinery it never saw arrive.
 *
 * So the projection is not optional; the only real choice is where its rules
 * live. Inventing a second rule set here would drift from `delivery.ts`, so
 * instead both sides read a rule set that already exists as data:
 *
 * - **Agent turns** are `messages_out` rows that appear in `delivered` — the
 *   host's own record of what it handed to this adapter. Nothing to re-derive,
 *   and `delivered.platform_message_id` is the very id the live frame carried,
 *   so a client can reconcile history against what it already rendered.
 * - **Operator turns** are `messages_in` rows this adapter minted. That is an
 *   allowlist, matched on the address every routed row carries —
 *   `channel_type = 'web'` and this conversation's `platform_id`. Selecting
 *   `kind = 'chat'` and subtracting known exceptions would instead promote
 *   anything else the host writes inbound (the `sys-…` notices it addresses to
 *   the agent group) to a turn the operator never typed. Of the rows that do
 *   carry this conversation's address, those with `echo` (cross-session-context
 *   fan-in) or `self` (the agent's own reply mirrored back as context) are
 *   context injected for the agent to read, not turns anybody typed here, and
 *   would render as duplicates.
 *
 * Ordering is `seq`, the session-wide monotonic counter: the host writes even
 * values to `messages_in`, the container odd ones to `messages_out`, and both
 * sides allocate against `MAX(seq)` across both tables (`nextEvenSeq` in
 * `src/db/session-db.ts`, `writeMessageOut` in the agent-runner). Interleaving
 * by `seq` therefore reproduces true conversational order, which sorting on
 * timestamps across two independently-written files would not — and note the
 * timestamps genuinely can disagree with `seq`, because a row is stamped when
 * its author wrote it and ordered by when it was allocated.
 *
 * `seq` orders turns; it does not count them. A page's `seq` values are
 * expected to be sparse, and a gap is not a dropped turn: parity alone skips
 * every value the other side didn't use, and this projection then filters
 * whole classes of row (system, task_log, agent-to-agent, echo/self context,
 * undelivered output). So `hasMore: false` over `2,3,…,17,19,21` is an honest
 * answer, and gap-detection here would report nothing but noise. Turn loss, if
 * it ever happens, has to be caught where rows are written, not here.
 */
import fs from 'fs';

import Database from 'better-sqlite3';

import { getMessagingGroupsByChannel } from '../db/messaging-groups.js';
import { findSession } from '../db/sessions.js';
import { inboundDbPath, outboundDbPath } from '../mailbox/sqlite/paths.js';
import { log } from '../log.js';
import { describeStoredFiles, type WebFileRef } from './web-files.js';

/** One rendered turn. `seq` is the pagination cursor, `id` the identity. */
export interface HistoryTurn {
  id: string;
  seq: number;
  role: 'user' | 'agent';
  text: string;
  timestamp: number;
  /** Present when the turn carried attachments whose bytes are still on disk. */
  files?: WebFileRef[];
}

export interface HistoryPage {
  turns: HistoryTurn[];
  /** True when older turns exist before the first one returned. */
  hasMore: boolean;
}

const EMPTY: HistoryPage = { turns: [], hasMore: false };

/** ISO-8601 (how session DBs store time) → epoch ms (what the protocol uses). */
function toEpochMs(iso: unknown): number {
  const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * The filenames a `messages_out` row declared, as `send_file` writes them.
 * These are names only — the bytes went to the outbox, and from there to the
 * web file store keyed by the delivered message id.
 */
function filenamesOf(content: unknown): string[] {
  if (content && typeof content === 'object') {
    const c = content as { files?: unknown };
    if (Array.isArray(c.files)) return c.files.filter((f): f is string => typeof f === 'string');
  }
  return [];
}

/**
 * The filenames an operator turn uploaded. `extractAttachmentFiles` has
 * already rewritten each entry to `{ name, localPath, ... }` by the time the
 * row is written, so the name is what survives in the DB — the bytes went to
 * the session inbox for the agent, and a second copy went to the web file
 * store under this message's id for the client.
 */
function attachmentNamesOf(content: unknown): string[] {
  if (content && typeof content === 'object') {
    const c = content as { attachments?: unknown };
    if (Array.isArray(c.attachments)) {
      return c.attachments.flatMap((a) => {
        const name = (a as { name?: unknown } | null)?.name;
        return typeof name === 'string' && name ? [name] : [];
      });
    }
  }
  return [];
}

function textOf(content: unknown): string {
  if (content && typeof content === 'object') {
    const c = content as { text?: unknown };
    if (typeof c.text === 'string') return c.text;
  }
  return '';
}

function openReadonly(path: string): Database.Database | null {
  if (!fs.existsSync(path)) return null;
  return new Database(path, { readonly: true, fileMustExist: true });
}

/**
 * Read one conversation's transcript, newest-last, ending before `beforeSeq`.
 *
 * `beforeSeq` null means "the most recent page". Paginating backwards (rather
 * than forwards from a `since`) is what a scrollback UI actually needs, and it
 * keeps the cursor durable: `seq` survives a host restart, which the epoch-ms
 * cursor of the old in-memory replay could not.
 */
export async function readHistory(
  conversationId: string,
  opts: { beforeSeq?: number | null; limit: number },
): Promise<HistoryPage> {
  const mg = (await getMessagingGroupsByChannel('web')).find((m) => m.platform_id === conversationId);
  if (!mg) return EMPTY;

  // threads: false, session_mode 'shared' — a conversation has one session.
  const session = await findSession(mg.id, null);
  if (!session) return EMPTY; // created but never messaged: no session yet

  const inPath = inboundDbPath(session.agent_group_id, session.id);
  const outPath = outboundDbPath(session.agent_group_id, session.id);

  let inDb: Database.Database | null = null;
  let outDb: Database.Database | null = null;
  try {
    inDb = openReadonly(inPath);
    outDb = openReadonly(outPath);
    if (!inDb) return EMPTY;

    const turns: HistoryTurn[] = [];

    // Operator turns, selected on the address this adapter stamps on every
    // message it routes. Host-injected notices are `kind = 'chat'` too but are
    // addressed to the agent group (`channel_type = 'agent'`), so the address
    // is what separates what somebody typed here from what the host told the
    // agent. `trigger` is deliberately not filtered on: a message can be
    // context-only for the agent and still be something the operator typed.
    for (const row of inDb
      .prepare(
        "SELECT id, seq, timestamp, content FROM messages_in WHERE kind = 'chat' AND channel_type = 'web' AND platform_id = ? ORDER BY seq",
      )
      .all(conversationId) as Array<{ id: string; seq: number; timestamp: string; content: string }>) {
      let content: { echo?: unknown; self?: unknown; text?: unknown };
      try {
        content = JSON.parse(row.content) as typeof content;
      } catch {
        continue;
      }
      if (content.echo !== undefined || content.self !== undefined) continue;
      const text = textOf(content);
      // The operator's own uploads were copied into the same store the agent's
      // attachments use, keyed by this row's id — so the urls the live frame
      // carried rebuild here exactly as they do for agent turns.
      const declared = attachmentNamesOf(content);
      const files = declared.length > 0 ? describeStoredFiles(row.id, declared) : [];
      // A caption-less upload is still a turn, matching what the adapter put
      // on the wire; drop only the genuinely empty rows.
      if (!text && files.length === 0) continue;
      const turn: HistoryTurn = {
        id: row.id,
        seq: row.seq,
        role: 'user',
        text,
        timestamp: toEpochMs(row.timestamp),
      };
      if (files.length > 0) turn.files = files;
      turns.push(turn);
    }

    // Agent turns, gated on the host's own delivery record. `delivered` lives
    // in inbound.db and messages_out in outbound.db — separate files, so this
    // is a set membership test rather than a join.
    if (outDb) {
      const delivered = new Map(
        (
          inDb
            .prepare("SELECT message_out_id, platform_message_id FROM delivered WHERE status = 'delivered'")
            .all() as Array<{ message_out_id: string; platform_message_id: string | null }>
        ).map((r) => [r.message_out_id, r.platform_message_id]),
      );
      for (const row of outDb
        .prepare("SELECT id, seq, timestamp, content FROM messages_out WHERE kind = 'chat' ORDER BY seq")
        .all() as Array<{ id: string; seq: number; timestamp: string; content: string }>) {
        if (!delivered.has(row.id)) continue;
        let content: unknown;
        try {
          content = JSON.parse(row.content);
        } catch {
          continue;
        }
        const text = textOf(content);
        // Prefer the id the live frame carried, so a client can dedupe against
        // what it already rendered; fall back to the row id for older rows.
        const id = delivered.get(row.id) ?? row.id;
        // That same id is the file store's directory name, so the urls the
        // live frame carried rebuild here with no extra bookkeeping. Files
        // whose bytes are gone (delivered before the store existed) drop out.
        const declared = filenamesOf(content);
        const files = declared.length > 0 ? describeStoredFiles(id, declared) : [];
        // A caption-less attachment is still a turn — drop only the genuinely
        // empty rows, matching what `deliver` chose to put on the wire.
        if (!text && files.length === 0) continue;
        const turn: HistoryTurn = {
          id,
          seq: row.seq,
          role: 'agent',
          text,
          timestamp: toEpochMs(row.timestamp),
        };
        if (files.length > 0) turn.files = files;
        turns.push(turn);
      }
    }

    turns.sort((a, b) => a.seq - b.seq);

    const cutoff = typeof opts.beforeSeq === 'number' ? turns.filter((t) => t.seq < opts.beforeSeq!) : turns;
    const page = cutoff.slice(-opts.limit);
    return { turns: page, hasMore: cutoff.length > page.length };
  } catch (err) {
    log.warn('Web history read failed', { err, conversationId, sessionId: session.id });
    return EMPTY;
  } finally {
    inDb?.close();
    outDb?.close();
  }
}
