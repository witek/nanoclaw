/**
 * Tests for the web channel's usage readings.
 *
 * The interesting behaviour is all about honesty at the edges: a provider that
 * writes no transcript must report `supported: false` rather than a confident
 * zero, an unknown model must report no percentage rather than a wrong one,
 * and the incremental token cache must produce exactly the same totals as a
 * cold read after a file grows.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TEST_DATA_DIR = path.join(os.tmpdir(), 'nanoclaw-test-web-usage');
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  const nodePath = await import('path');
  const nodeOs = await import('os');
  return {
    ...actual,
    DATA_DIR: nodePath.join(nodeOs.tmpdir(), 'nanoclaw-test-web-usage'),
    ASSISTANT_NAME: 'Testy',
  };
});

import { createAgentGroup } from '../db/agent-groups.js';
import { closeDb, initTestDb } from '../db/connection.js';
import { ensureContainerConfig, updateContainerConfigScalars } from '../db/container-configs.js';
import { runMigrations } from '../db/migrations/index.js';
import {
  collectActivity,
  collectTokenUsage,
  hostInfo,
  maxContextFor,
  readContextWindow,
  resetUsageCache,
  resolveSessionProvider,
} from './web-usage.js';

const AG = 'ag-usage';
const SESSION = 'sess-usage';
const CONTINUATION = '11111111-2222-3333-4444-555555555555';

const groupDir = (): string => path.join(TEST_DATA_DIR, 'v2-sessions', AG);
const sessionDir = (): string => path.join(groupDir(), SESSION);
const transcript = (): string =>
  path.join(groupDir(), '.claude-shared', 'projects', '-workspace-agent', `${CONTINUATION}.jsonl`);

/** One `assistant` row as the Agent SDK writes it. */
function assistantRow(model: string, usage: Record<string, number>, timestamp: string): string {
  return JSON.stringify({ type: 'assistant', timestamp, message: { model, usage } });
}

/** Write an outbound.db carrying the provider session id the runner persists. */
function seedContinuation(provider = 'claude', value = CONTINUATION): void {
  fs.mkdirSync(sessionDir(), { recursive: true });
  const db = new Database(path.join(sessionDir(), 'outbound.db'));
  db.exec('CREATE TABLE session_state (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)');
  db.prepare('INSERT INTO session_state (key, value, updated_at) VALUES (?, ?, ?)').run(
    `continuation:${provider}`,
    value,
    new Date().toISOString(),
  );
  db.close();
}

beforeEach(async () => {
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  resetUsageCache();
  await runMigrations(await initTestDb());
});

afterEach(async () => {
  await closeDb();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
});

describe('maxContextFor', () => {
  it('reports null for a model it does not know, so no percentage is invented', () => {
    expect(maxContextFor('some-other-model')).toBeNull();
  });

  it('matches the longest prefix, not merely "claude-"', () => {
    expect(maxContextFor('claude-sonnet-5')).toBe(1_000_000);
    expect(maxContextFor('claude-opus-5')).toBe(200_000);
  });
});

describe('readContextWindow', () => {
  it("reads the last assistant turn of the session's own transcript", () => {
    seedContinuation();
    fs.mkdirSync(path.dirname(transcript()), { recursive: true });
    fs.writeFileSync(
      transcript(),
      [
        assistantRow('claude-opus-5', { input_tokens: 10, output_tokens: 1 }, '2026-08-24T10:00:00Z'),
        assistantRow(
          'claude-opus-5',
          { input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 99_000 },
          '2026-08-24T11:00:00Z',
        ),
        '',
      ].join('\n'),
    );

    const reading = readContextWindow(AG, SESSION, 'claude');
    expect(reading).toMatchObject({
      supported: true,
      model: 'claude-opus-5',
      contextTokens: 100_000,
      maxContext: 200_000,
      usagePercent: 50,
      timestamp: '2026-08-24T11:00:00Z',
    });
  });

  it('reports unsupported — not zero — for a provider that writes no transcript', () => {
    seedContinuation('codex', 'codex-session');
    expect(readContextWindow(AG, SESSION, 'codex')).toEqual({ provider: 'codex', supported: false });
  });

  it('reports no percentage when the model is unknown', () => {
    seedContinuation();
    fs.mkdirSync(path.dirname(transcript()), { recursive: true });
    fs.writeFileSync(transcript(), assistantRow('mystery-1', { input_tokens: 5 }, '2026-08-24T11:00:00Z') + '\n');

    expect(readContextWindow(AG, SESSION, 'claude')).toMatchObject({
      maxContext: null,
      usagePercent: null,
      contextTokens: 5,
    });
  });

  it('returns null when the session has not produced a turn yet', () => {
    expect(readContextWindow(AG, SESSION, 'claude')).toBeNull();
  });

  it('picks the transcript named by THIS session, not the newest in the group', () => {
    seedContinuation();
    const dir = path.dirname(transcript());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(transcript(), assistantRow('claude-opus-5', { input_tokens: 7 }, '2026-08-24T09:00:00Z') + '\n');
    // A sibling conversation's transcript, written later.
    fs.writeFileSync(
      path.join(dir, 'other-session.jsonl'),
      assistantRow('claude-opus-5', { input_tokens: 999 }, '2026-08-24T23:00:00Z') + '\n',
    );

    expect(readContextWindow(AG, SESSION, 'claude')).toMatchObject({ contextTokens: 7 });
  });

  it('ignores a trailing partial line', () => {
    seedContinuation();
    fs.mkdirSync(path.dirname(transcript()), { recursive: true });
    fs.writeFileSync(
      transcript(),
      assistantRow('claude-opus-5', { input_tokens: 42 }, '2026-08-24T11:00:00Z') + '\n{"type":"assis',
    );
    expect(readContextWindow(AG, SESSION, 'claude')).toMatchObject({ contextTokens: 42 });
  });
});

describe('collectTokenUsage', () => {
  async function seedGroup(id: string, name: string, provider: string | null): Promise<void> {
    await createAgentGroup({
      id,
      name,
      folder: name.toLowerCase(),
      agent_provider: null,
      created_at: new Date().toISOString(),
    } as Parameters<typeof createAgentGroup>[0]);
    await ensureContainerConfig(id, provider);
  }

  it('rolls up by model and by group', async () => {
    await seedGroup(AG, 'Nano', 'claude');
    const dir = path.join(groupDir(), '.claude-shared', 'projects', 'p');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'a.jsonl'),
      [
        assistantRow('claude-opus-5', { input_tokens: 10, output_tokens: 2 }, '2026-08-24T10:00:00Z'),
        assistantRow('claude-opus-5', { input_tokens: 5, output_tokens: 1 }, '2026-08-24T10:01:00Z'),
        '',
      ].join('\n'),
    );

    const usage = await collectTokenUsage();
    expect(usage.totals).toMatchObject({ requests: 2, inputTokens: 15, outputTokens: 3 });
    expect(usage.byModel['claude-opus-5']).toMatchObject({ requests: 2, inputTokens: 15 });
    expect(usage.byGroup[AG]).toMatchObject({ name: 'Nano', requests: 2 });
  });

  it('names groups whose provider writes no transcript instead of silently omitting them', async () => {
    await seedGroup('ag-codex', 'Scout', 'codex');
    const usage = await collectTokenUsage();
    expect(usage.unsupported).toEqual([{ agentGroupId: 'ag-codex', name: 'Scout', provider: 'codex' }]);
    expect(usage.byGroup['ag-codex']).toBeUndefined();
  });

  it('is incremental: an appended file totals the same as a cold read', async () => {
    await seedGroup(AG, 'Nano', 'claude');
    const dir = path.join(groupDir(), '.claude-shared', 'projects', 'p');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'a.jsonl');
    fs.writeFileSync(file, assistantRow('claude-opus-5', { input_tokens: 10 }, '2026-08-24T10:00:00Z') + '\n');

    expect((await collectTokenUsage()).totals.inputTokens).toBe(10);

    fs.appendFileSync(file, assistantRow('claude-opus-5', { input_tokens: 7 }, '2026-08-24T10:05:00Z') + '\n');
    // mtime resolution is coarse enough that a same-millisecond append could
    // look unchanged; force the stamp forward as a real write would.
    const now = new Date(Date.now() + 2000);
    fs.utimesSync(file, now, now);

    const warm = await collectTokenUsage();
    resetUsageCache();
    const cold = await collectTokenUsage();
    expect(warm.totals).toEqual(cold.totals);
    expect(warm.totals.inputTokens).toBe(17);
  });

  it('does not double-count a trailing partial line once it completes', async () => {
    await seedGroup(AG, 'Nano', 'claude');
    const dir = path.join(groupDir(), '.claude-shared', 'projects', 'p');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'a.jsonl');
    const row = assistantRow('claude-opus-5', { input_tokens: 10 }, '2026-08-24T10:00:00Z');
    fs.writeFileSync(file, row.slice(0, 20)); // mid-write

    expect((await collectTokenUsage()).totals.requests).toBe(0);

    fs.appendFileSync(file, row.slice(20) + '\n');
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(file, later, later);

    expect((await collectTokenUsage()).totals.requests).toBe(1);
  });
});

describe('collectActivity', () => {
  it('returns 24 hourly buckets even with no sessions on disk', () => {
    const buckets = collectActivity();
    expect(buckets).toHaveLength(24);
    expect(buckets.every((b) => b.inbound === 0 && b.outbound === 0)).toBe(true);
  });

  it('counts rows written in the last day', () => {
    fs.mkdirSync(sessionDir(), { recursive: true });
    const db = new Database(path.join(sessionDir(), 'inbound.db'));
    db.exec('CREATE TABLE messages_in (id TEXT, timestamp TEXT)');
    db.prepare('INSERT INTO messages_in (id, timestamp) VALUES (?, ?)').run('m1', new Date().toISOString());
    // Older than the 24h cutoff — must not be counted.
    db.prepare('INSERT INTO messages_in (id, timestamp) VALUES (?, ?)').run(
      'm2',
      new Date(Date.now() - 3 * 86400000).toISOString(),
    );
    db.close();

    const total = collectActivity().reduce((n, b) => n + b.inbound, 0);
    expect(total).toBe(1);
  });
});

describe('resolveSessionProvider', () => {
  it('prefers the session, then the container config', async () => {
    await createAgentGroup({
      id: AG,
      name: 'Nano',
      folder: 'nano',
      agent_provider: null,
      created_at: new Date().toISOString(),
    } as Parameters<typeof createAgentGroup>[0]);
    await ensureContainerConfig(AG, 'claude');
    await updateContainerConfigScalars(AG, { provider: 'opencode' });

    expect(await resolveSessionProvider(AG, 'CODEX')).toBe('codex');
    expect(await resolveSessionProvider(AG, null)).toBe('opencode');
  });

  it('falls back to claude when nothing says otherwise', async () => {
    expect(await resolveSessionProvider('ag-nonexistent', null)).toBe('claude');
  });
});

describe('hostInfo', () => {
  it('reports the assistant name and an uptime', () => {
    const info = hostInfo();
    expect(info.assistantName).toBe('Testy');
    expect(info.uptime).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(info.adapters)).toBe(true);
  });
});
