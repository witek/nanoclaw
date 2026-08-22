/**
 * Tests for approval and question cards on the web channel.
 *
 * The bug these cover (tickets/007) was a silent one: `deliver()` returned
 * `undefined` for a card payload and every caller read that as a successful
 * send, so an agent waited forever on a decision nobody had been asked for.
 * So the assertions are about the two halves of the round trip — the card
 * reaches the socket, and the click reaches `onAction`, which is the same
 * door the Chat SDK bridge knocks on for Telegram.
 *
 * Real in-memory central DB throughout: the card frames are built from
 * `pending_approvals` / `pending_questions` rows, so mocking the DB would
 * test the mock.
 */
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

import { createAgentGroup } from '../db/agent-groups.js';
import { closeDb, initTestDb } from '../db/connection.js';
import { getMessagingGroupsByChannel } from '../db/messaging-groups.js';
import { runMigrations } from '../db/migrations/index.js';
import {
  createPendingApproval,
  createPendingQuestion,
  createSession,
  deletePendingApproval,
  getPendingApproval,
} from '../db/sessions.js';
import { notifyApprovalResolved } from '../modules/approvals/primitive.js';
import { createWebAdapter } from './web.js';
import type { ChannelAdapter, ChannelSetup } from './adapter.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TEST_DATA_DIR = path.join(os.tmpdir(), 'nanoclaw-test-web-approvals');
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  const nodePath = await import('path');
  const nodeOs = await import('os');
  return { ...actual, DATA_DIR: nodePath.join(nodeOs.tmpdir(), 'nanoclaw-test-web-approvals') };
});

const TEST_TOKEN = 'secret';

function bearerValue(token: string): string {
  return Buffer.from(token, 'utf8').toString('base64url');
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function connect(url: string): {
  socket: WebSocket;
  open: Promise<void>;
  next(): Promise<Record<string, unknown>>;
} {
  const socket = new WebSocket(url, ['nanoclaw', `bearer.${bearerValue(TEST_TOKEN)}`]);
  const queue: Array<Record<string, unknown>> = [];
  let wake: (() => void) | null = null;

  socket.on('message', (data) => {
    queue.push(JSON.parse(data.toString()) as Record<string, unknown>);
    wake?.();
    wake = null;
  });

  const open = new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });

  async function next(): Promise<Record<string, unknown>> {
    if (queue.length === 0) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 2000);
      });
    }
    const frame = queue.shift();
    if (!frame) throw new Error('timed out waiting for frame');
    return frame;
  }

  return { socket, open, next };
}

function makeSetup(): ChannelSetup {
  return { onInbound: vi.fn(), onInboundEvent: vi.fn(), onMetadata: vi.fn(), onAction: vi.fn() };
}

const APPROVAL_OPTIONS = [
  { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve', style: 'primary' },
  { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject', style: 'danger' },
  { label: 'Reject with reason…', selectedLabel: '📝 Rejected', value: 'reject_with_reason' },
];

/** The `ask_question` payload `requestApproval` hands the delivery adapter. */
function approvalPayload(approvalId: string): Record<string, unknown> {
  return {
    type: 'ask_question',
    questionId: approvalId,
    title: 'CLI: groups-restart',
    question: 'Agent "ui-test-dummy" wants to run `ncl groups-restart`.',
    options: APPROVAL_OPTIONS,
  };
}

/** Seed the pending_approvals row `requestApproval` writes before delivering. */
async function seedApproval(approvalId: string, sessionId: string | null): Promise<void> {
  await createPendingApproval({
    approval_id: approvalId,
    session_id: sessionId,
    request_id: approvalId,
    action: 'cli_command',
    payload: JSON.stringify({ command: 'groups-restart' }),
    created_at: new Date().toISOString(),
    title: 'CLI: groups-restart',
    question: 'Agent "ui-test-dummy" wants to run `ncl groups-restart`.',
    options_json: JSON.stringify(APPROVAL_OPTIONS),
  });
}

describe('web channel cards', () => {
  let adapter: ChannelAdapter;
  let port: number;
  let setup: ChannelSetup;

  beforeEach(async () => {
    await runMigrations(await initTestDb());
    await createAgentGroup({
      id: 'ag-nano',
      name: 'Nano',
      folder: 'nano',
      agent_provider: null,
      created_at: new Date().toISOString(),
    } as Parameters<typeof createAgentGroup>[0]);
    port = await getFreePort();
    adapter = createWebAdapter({ port, authToken: TEST_TOKEN });
    setup = makeSetup();
    await adapter.setup(setup);
  });

  afterEach(async () => {
    await adapter.teardown();
    await closeDb();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  /** Open a client, swallow `hello`, and mint a conversation to deliver into. */
  async function conversation(): Promise<{ client: ReturnType<typeof connect>; id: string }> {
    const client = connect(`ws://127.0.0.1:${port}`);
    await client.open;
    await client.next(); // hello
    client.socket.send(JSON.stringify({ type: 'new', agentGroupId: 'ag-nano', title: 'Web' }));
    const frame = await client.next();
    return { client, id: (frame.conversation as { id: string }).id };
  }

  /** A session in the given conversation, as the requesting agent's. */
  async function seedSession(sessionId: string, conversationId: string): Promise<void> {
    const mg = (await getMessagingGroupsByChannel('web')).find((m) => m.platform_id === conversationId)!;
    await createSession({
      id: sessionId,
      agent_group_id: 'ag-nano',
      messaging_group_id: mg.id,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: new Date().toISOString(),
    });
  }

  it('renders an approval card instead of dropping it', async () => {
    const { client, id } = await conversation();
    await seedSession('sess-1', id);
    await seedApproval('appr-1', 'sess-1');

    const messageId = await adapter.deliver(id, null, { kind: 'chat-sdk', content: approvalPayload('appr-1') });

    // A real id back, not `undefined` — the caller is entitled to know the
    // card exists somewhere a human can see it.
    expect(messageId).toBe('appr-1');
    expect(await client.next()).toMatchObject({
      type: 'approval',
      approvalId: 'appr-1',
      kind: 'approval',
      conversationId: id,
      action: 'cli_command',
      title: 'CLI: groups-restart',
      // The conversation the asking agent is in — the context the operator
      // needs, and rarely the conversation the card was delivered to.
      originConversationId: id,
      agentName: 'Nano',
      // `selectedLabel` is what the button becomes once it is the answer —
      // the agent's words for that moment, not the words on the button.
      options: [
        { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve', style: 'primary' },
        { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject', style: 'danger' },
        { label: 'Reject with reason…', selectedLabel: '📝 Rejected', value: 'reject_with_reason' },
      ],
    });
    client.socket.close();
  });

  it('sends a click through onAction, exactly as a Telegram tap arrives', async () => {
    const { client, id } = await conversation();
    await seedSession('sess-1', id);
    await seedApproval('appr-1', 'sess-1');
    await adapter.deliver(id, null, { kind: 'chat-sdk', content: approvalPayload('appr-1') });
    await client.next(); // the card

    client.socket.send(JSON.stringify({ type: 'approval-response', approvalId: 'appr-1', value: 'approve' }));

    expect(await client.next()).toMatchObject({ type: 'approval-result', approvalId: 'appr-1', ok: true });
    expect(setup.onAction).toHaveBeenCalledWith('appr-1', 'approve', 'web:default');
    client.socket.close();
  });

  it('refuses an answer to a card that is no longer open', async () => {
    const { client, id } = await conversation();
    await seedSession('sess-1', id);
    await seedApproval('appr-1', 'sess-1');
    await adapter.deliver(id, null, { kind: 'chat-sdk', content: approvalPayload('appr-1') });
    await client.next(); // the card

    // Answered from somewhere else — another tab, Telegram, the sweep.
    await deletePendingApproval('appr-1');
    client.socket.send(JSON.stringify({ type: 'approval-response', approvalId: 'appr-1', value: 'approve' }));

    const res = await client.next();
    expect(res).toMatchObject({ type: 'approval-result', approvalId: 'appr-1', ok: false });
    expect((res.error as { code: string }).code).toBe('not-open');
    expect(setup.onAction).not.toHaveBeenCalled();
    client.socket.close();
  });

  it('re-offers open cards on connect', async () => {
    const { client, id } = await conversation();
    await seedSession('sess-1', id);
    await seedApproval('appr-1', 'sess-1');
    await adapter.deliver(id, null, { kind: 'chat-sdk', content: approvalPayload('appr-1') });
    await client.next(); // the card

    const late = connect(`ws://127.0.0.1:${port}`);
    await late.open;
    const hello = await late.next();

    expect(hello.approvals).toMatchObject([{ approvalId: 'appr-1', kind: 'approval', conversationId: id }]);
    client.socket.close();
    late.socket.close();
  });

  it('drops a card from the open set once it is resolved anywhere', async () => {
    const { client, id } = await conversation();
    await seedSession('sess-1', id);
    await seedApproval('appr-1', 'sess-1');
    await adapter.deliver(id, null, { kind: 'chat-sdk', content: approvalPayload('appr-1') });
    await client.next(); // the card

    // The host's own resolution event — this is what a Telegram tap produces.
    const approval = (await getPendingApproval('appr-1'))!;
    await deletePendingApproval('appr-1');
    await notifyApprovalResolved({
      approval,
      session: {
        id: 'sess-1',
        agent_group_id: 'ag-nano',
        messaging_group_id: null,
        thread_id: null,
        agent_provider: null,
        status: 'active',
        container_status: 'stopped',
        last_active: null,
        created_at: new Date().toISOString(),
      },
      outcome: 'approve',
      userId: 'telegram:someone',
    });

    // Every connected client sees it close, not just whoever answered.
    expect(await client.next()).toMatchObject({
      type: 'approval-settled',
      approvalId: 'appr-1',
      kind: 'approval',
      outcome: 'approve',
      userId: 'telegram:someone',
    });

    const late = connect(`ws://127.0.0.1:${port}`);
    await late.open;
    expect((await late.next()).approvals).toEqual([]);
    client.socket.close();
    late.socket.close();
  });

  it('renders the agent’s own question as a card too', async () => {
    const { client, id } = await conversation();
    await seedSession('sess-1', id);
    await createPendingQuestion({
      question_id: 'q-1',
      session_id: 'sess-1',
      message_out_id: 'out-1',
      platform_id: id,
      channel_type: 'web',
      thread_id: null,
      title: 'Which environment?',
      options: [
        { label: 'staging', selectedLabel: 'staging', value: 'staging' },
        { label: 'production', selectedLabel: 'production', value: 'production' },
      ],
      created_at: new Date().toISOString(),
    });

    await adapter.deliver(id, null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId: 'q-1',
        title: 'Which environment?',
        question: 'Where should this release go?',
        options: ['staging'],
      },
    });

    // The row has no column for the body — it is merged from the payload, or
    // the operator gets a title and two buttons and no question (tickets/008).
    const card = await client.next();
    expect(card).toMatchObject({
      type: 'approval',
      approvalId: 'q-1',
      kind: 'question',
      title: 'Which environment?',
      question: 'Where should this release go?',
    });
    // These options say nothing new when selected, so `selectedLabel` is off
    // the wire entirely — the client falls back to `label`.
    expect(card.options).toEqual([
      { label: 'staging', value: 'staging' },
      { label: 'production', value: 'production' },
    ]);

    // Question rows carry their channel, so they come back from the DB on a
    // reconnect — no in-memory state involved.
    const late = connect(`ws://127.0.0.1:${port}`);
    await late.open;
    expect((await late.next()).approvals).toMatchObject([{ approvalId: 'q-1', kind: 'question' }]);
    client.socket.close();
    late.socket.close();
  });

  it('refuses a payload it cannot render rather than swallowing it', async () => {
    const { client, id } = await conversation();

    // A `card` payload (send_card) has no renderer here. Silence would be the
    // 007 failure mode again: delivery reported as success, nothing shown.
    await expect(adapter.deliver(id, null, { kind: 'chat-sdk', content: { type: 'card', card: {} } })).rejects.toThrow(
      /cannot render/,
    );
    // An ask_question with nothing to render is refused on the same grounds.
    await expect(
      adapter.deliver(id, null, { kind: 'chat-sdk', content: { type: 'ask_question', questionId: 'q-9' } }),
    ).rejects.toThrow(/unrenderable/);
    client.socket.close();
  });

  it('rejects a malformed approval-response', async () => {
    const { client } = await conversation();
    client.socket.send(JSON.stringify({ type: 'approval-response', value: 'approve' }));
    expect(await client.next()).toMatchObject({ type: 'error', error: 'approval-response requires approvalId' });
    client.socket.close();
  });
});
