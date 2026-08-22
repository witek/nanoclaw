/**
 * Tests for the web channel's durable transcript reader.
 *
 * The point of `readHistory` is that it agrees with what the live stream
 * showed, so these tests seed session DBs with the noise a real session
 * accumulates — cross-session echoes, the agent's own reply mirrored back,
 * undelivered rows, system actions — and assert the projection drops exactly
 * that and nothing else.
 */
import fs from 'fs';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAgentGroup } from '../db/agent-groups.js';
import { closeDb, initTestDb } from '../db/connection.js';
import { createMessagingGroup } from '../db/messaging-groups.js';
import { runMigrations } from '../db/migrations/index.js';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from '../mailbox/sqlite/schema.js';
import { createSession } from '../db/sessions.js';
import { storeOutboundFiles } from './web-files.js';
import { readHistory } from './web-history.js';

const TEST_DIR = '/tmp/nanoclaw-test-web-history';
const AG = 'ag-web';
const SESSION = 'sess-web';
const CONVO = 'c-1';
const NOW = '2026-08-19T10:00:00.000Z';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Attachment refs are rebuilt from the file store, which hangs off DATA_DIR.
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-web-history/data' };
});

vi.mock('../mailbox/sqlite/paths.js', () => ({
  inboundDbPath: (ag: string, s: string) => path.join('/tmp/nanoclaw-test-web-history', ag, s, 'inbound.db'),
  outboundDbPath: (ag: string, s: string) => path.join('/tmp/nanoclaw-test-web-history', ag, s, 'outbound.db'),
}));

function sessionPaths(): { inPath: string; outPath: string } {
  const dir = path.join(TEST_DIR, AG, SESSION);
  fs.mkdirSync(dir, { recursive: true });
  return { inPath: path.join(dir, 'inbound.db'), outPath: path.join(dir, 'outbound.db') };
}

/**
 * Seed both session DBs. `inRows`/`outRows` are [seq, kind, content] tuples;
 * an inbound row may carry a fourth element overriding the address the router
 * stamps on it, which defaults to this conversation's web address (that
 * address is what marks a row as one the web adapter minted).
 */
type Addr = { id?: string; channel_type: string | null; platform_id: string | null };

function seedSession(
  inRows: Array<[number, string, unknown] | [number, string, unknown, Addr]>,
  outRows: Array<[number, string, unknown]>,
  deliveredIds: Array<[string, string | null]> = [],
): void {
  const { inPath, outPath } = sessionPaths();
  const inDb = new Database(inPath);
  inDb.exec(INBOUND_SCHEMA);
  for (const [seq, kind, content, addr] of inRows) {
    inDb
      .prepare(
        'INSERT INTO messages_in (id, seq, kind, timestamp, platform_id, channel_type, content) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        addr?.id ?? `in-${seq}`,
        seq,
        kind,
        NOW,
        addr ? addr.platform_id : CONVO,
        addr ? addr.channel_type : 'web',
        JSON.stringify(content),
      );
  }
  for (const [outId, platformId] of deliveredIds) {
    inDb
      .prepare(
        "INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at) VALUES (?, ?, 'delivered', ?)",
      )
      .run(outId, platformId, NOW);
  }
  inDb.close();

  const outDb = new Database(outPath);
  outDb.exec(OUTBOUND_SCHEMA);
  for (const [seq, kind, content] of outRows) {
    outDb
      .prepare('INSERT INTO messages_out (id, seq, kind, timestamp, content) VALUES (?, ?, ?, ?, ?)')
      .run(`out-${seq}`, seq, kind, NOW, JSON.stringify(content));
  }
  outDb.close();
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  await createAgentGroup({ id: AG, name: 'Nano', folder: 'nano', agent_provider: null, created_at: NOW });
  await createMessagingGroup({
    id: 'mg-1',
    channel_type: 'web',
    platform_id: CONVO,
    instance: 'web',
    name: 'Conversation',
    is_group: 0,
    unknown_sender_policy: 'strict',
    created_at: NOW,
  });
  await createSession({
    id: SESSION,
    agent_group_id: AG,
    messaging_group_id: 'mg-1',
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'idle',
    last_active: NOW,
    created_at: NOW,
  });
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('readHistory', () => {
  it('interleaves both sides by seq, not by table', async () => {
    seedSession(
      [
        [2, 'chat', { text: 'first question', sender: 'Web', senderId: 'web:default' }],
        [4, 'chat', { text: 'second question', sender: 'Web', senderId: 'web:default' }],
      ],
      [
        [3, 'chat', { text: 'first answer' }],
        [5, 'chat', { text: 'second answer' }],
      ],
      [
        ['out-3', 'web-out-3'],
        ['out-5', 'web-out-5'],
      ],
    );

    const { turns } = await readHistory(CONVO, { limit: 100 });

    expect(turns.map((t) => [t.role, t.text])).toEqual([
      ['user', 'first question'],
      ['agent', 'first answer'],
      ['user', 'second question'],
      ['agent', 'second answer'],
    ]);
  });

  it('reuses the id the live frame carried so a client can dedupe', async () => {
    seedSession([], [[3, 'chat', { text: 'hi' }]], [['out-3', 'web-out-1787139552093']]);

    expect((await readHistory(CONVO, { limit: 100 })).turns[0]).toMatchObject({
      id: 'web-out-1787139552093',
      role: 'agent',
      seq: 3,
    });
  });

  it('drops cross-session echoes and the agent self-echo — they are context, not turns', async () => {
    seedSession(
      [
        [2, 'chat', { text: 'typed here', sender: 'Web', senderId: 'web:default' }],
        [4, 'chat', { text: 'from a sibling', sender: 'Web', senderId: 'web:default', echo: { surface: 'dm-thread' } }],
        [6, 'chat', { text: 'my own reply', sender: 'Nano', senderId: AG, self: true, echo: { surface: 'dm-thread' } }],
      ],
      [],
    );

    expect((await readHistory(CONVO, { limit: 100 })).turns.map((t) => t.text)).toEqual(['typed here']);
  });

  it('drops host-injected notices addressed to the agent, not to this conversation', async () => {
    // The `sys-…` rows NanoClaw writes into inbound.db to tell the agent
    // something happened are `kind = 'chat'` and carry neither echo nor self,
    // so only the address separates them from a turn the operator typed. The
    // live stream never showed them — they never went through deliverMessage.
    seedSession(
      [
        [2, 'chat', { text: 'typed here', sender: 'Web', senderId: 'web:default' }],
        [
          4,
          'chat',
          { text: 'Agent "ui-test-dummy" created.', sender: 'system', senderId: 'system' },
          { id: 'sys-1787314327553-sut9ja', channel_type: 'agent', platform_id: AG },
        ],
      ],
      [],
    );

    expect((await readHistory(CONVO, { limit: 100 })).turns.map((t) => t.text)).toEqual(['typed here']);
  });

  it('shows only outbound rows the host actually delivered', async () => {
    seedSession(
      [],
      [
        [3, 'chat', { text: 'delivered reply' }],
        [5, 'chat', { text: 'never delivered' }],
      ],
      [['out-3', 'web-out-3']],
    );

    expect((await readHistory(CONVO, { limit: 100 })).turns.map((t) => t.text)).toEqual(['delivered reply']);
  });

  it('excludes machinery the live stream never showed either', async () => {
    seedSession(
      [[2, 'system', { text: 'internal wake' }]],
      [
        [3, 'system', { action: 'cli_request' }],
        [5, 'task_log', { text: 'run output' }],
        [7, 'chat', { text: 'real reply' }],
      ],
      [
        ['out-3', null],
        ['out-5', null],
        ['out-7', 'web-out-7'],
      ],
    );

    expect((await readHistory(CONVO, { limit: 100 })).turns.map((t) => t.text)).toEqual(['real reply']);
  });

  it('pages backwards from beforeSeq and reports whether more remain', async () => {
    seedSession(
      [
        [2, 'chat', { text: 'one' }],
        [4, 'chat', { text: 'two' }],
        [6, 'chat', { text: 'three' }],
      ],
      [],
    );

    const latest = await readHistory(CONVO, { limit: 2 });
    expect(latest.turns.map((t) => t.text)).toEqual(['two', 'three']);
    expect(latest.hasMore).toBe(true);

    const older = await readHistory(CONVO, { beforeSeq: latest.turns[0].seq, limit: 2 });
    expect(older.turns.map((t) => t.text)).toEqual(['one']);
    expect(older.hasMore).toBe(false);
  });

  it('rebuilds attachment refs from the delivered message id', async () => {
    // The store is keyed by platform_message_id, so history reconstructs the
    // very urls the live frame carried without recording them anywhere.
    storeOutboundFiles('web-out-1', [{ filename: 'chart.png', data: Buffer.from('png bytes') }]);
    seedSession([], [[3, 'chat', { text: 'here', files: ['chart.png'] }]], [['out-3', 'web-out-1']]);

    const { turns } = await readHistory(CONVO, { limit: 100 });

    expect(turns).toHaveLength(1);
    expect(turns[0].files).toEqual([{ filename: 'chart.png', size: 9, url: '/api/files/web-out-1/chart.png' }]);
  });

  it('keeps a caption-less attachment as a turn', async () => {
    storeOutboundFiles('web-out-1', [{ filename: 'notes.txt', data: Buffer.from('body') }]);
    seedSession([], [[3, 'chat', { text: '', files: ['notes.txt'] }]], [['out-3', 'web-out-1']]);

    const { turns } = await readHistory(CONVO, { limit: 100 });

    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ role: 'agent', text: '' });
  });

  it('drops a declared file whose bytes were never stored, keeping the text', async () => {
    // What rows delivered before the file store existed look like.
    seedSession([], [[3, 'chat', { text: 'here', files: ['gone.pdf'] }]], [['out-3', 'web-out-old']]);

    const { turns } = await readHistory(CONVO, { limit: 100 });

    expect(turns).toHaveLength(1);
    expect(turns[0].text).toBe('here');
    expect(turns[0].files).toBeUndefined();
  });

  it('still drops a row with neither text nor files', async () => {
    seedSession([], [[3, 'chat', { other: 'payload' }]], [['out-3', 'web-out-1']]);

    expect((await readHistory(CONVO, { limit: 100 })).turns).toEqual([]);
  });

  it('returns empty for a conversation that has no session yet', async () => {
    await createMessagingGroup({
      id: 'mg-2',
      channel_type: 'web',
      platform_id: 'c-fresh',
      instance: 'web',
      name: 'Fresh',
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: NOW,
    });

    expect(await readHistory('c-fresh', { limit: 100 })).toEqual({ turns: [], hasMore: false });
  });

  it('rebuilds attachment refs for an operator upload', async () => {
    // The adapter copies a client upload into the same store under the
    // messages_in id, so scrollback reconstructs those urls the same way it
    // does for agent turns.
    storeOutboundFiles('in-2', [{ filename: 'report.pdf', data: Buffer.from('PDFBYTES') }]);
    seedSession(
      [[2, 'chat', { text: 'have a look', attachments: [{ name: 'report.pdf', localPath: 'inbox/in-2/report.pdf' }] }]],
      [],
    );

    const { turns } = await readHistory(CONVO, { limit: 100 });

    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ role: 'user', text: 'have a look' });
    expect(turns[0].files).toEqual([{ filename: 'report.pdf', size: 8, url: '/api/files/in-2/report.pdf' }]);
  });

  it('keeps a caption-less operator upload as a turn', async () => {
    storeOutboundFiles('in-2', [{ filename: 'photo.png', data: Buffer.from('PNG') }]);
    seedSession([[2, 'chat', { text: '', attachments: [{ name: 'photo.png' }] }]], []);

    const { turns } = await readHistory(CONVO, { limit: 100 });

    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ role: 'user', text: '' });
  });

  it('drops an operator attachment whose bytes are gone, keeping the text', async () => {
    seedSession([[2, 'chat', { text: 'sent you a file', attachments: [{ name: 'gone.bin' }] }]], []);

    const { turns } = await readHistory(CONVO, { limit: 100 });

    expect(turns).toHaveLength(1);
    expect(turns[0].text).toBe('sent you a file');
    expect(turns[0].files).toBeUndefined();
  });

  it('returns empty for an unknown conversation', async () => {
    expect(await readHistory('c-nope', { limit: 100 })).toEqual({ turns: [], hasMore: false });
  });
});
