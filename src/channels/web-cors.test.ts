/**
 * Tests for the web channel's CORS policy.
 *
 * Two layers, because the bug had two independent halves and either one alone
 * still leaves a browser unable to upload: the preflight must be answered, and
 * the real response must carry `Access-Control-Allow-Origin` or the body is
 * withheld from the page. The end-to-end block drives the adapter's own HTTP
 * server with an `Origin` header, which is the only way to catch a route that
 * forgets the header.
 */
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAgentGroup } from '../db/agent-groups.js';
import { closeDb, initTestDb } from '../db/connection.js';
import { runMigrations } from '../db/migrations/index.js';
import { corsHeaders, handlePreflight, parseAllowedOrigins, resolveAllowedOrigin } from './web-cors.js';
import { createWebAdapter } from './web.js';
import type { ChannelAdapter, ChannelSetup } from './adapter.js';

vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const TEST_DATA_DIR = path.join(os.tmpdir(), 'nanoclaw-test-web-cors');
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  const nodePath = await import('path');
  const nodeOs = await import('os');
  return { ...actual, DATA_DIR: nodePath.join(nodeOs.tmpdir(), 'nanoclaw-test-web-cors') };
});

describe('web CORS policy', () => {
  it('parses a comma list, trimming space and trailing slashes', async () => {
    expect(parseAllowedOrigins(' http://a.test , http://b.test/ ')).toEqual(['http://a.test', 'http://b.test']);
    expect(parseAllowedOrigins('')).toEqual([]);
    expect(parseAllowedOrigins(null)).toEqual([]);
  });

  it('allows any loopback origin, on any port, when nothing is configured', async () => {
    for (const origin of ['http://localhost:50015', 'http://127.0.0.1:3000', 'https://localhost:8443']) {
      expect(resolveAllowedOrigin(origin, [])).toBe(origin);
    }
  });

  it('refuses a non-loopback origin by default', async () => {
    expect(resolveAllowedOrigin('https://example.com', [])).toBeNull();
    // A hostname that merely CONTAINS a loopback name is a different host.
    expect(resolveAllowedOrigin('http://localhost.example.com', [])).toBeNull();
  });

  it('honours an explicit allowlist in place of the loopback default', async () => {
    const list = ['https://ui.example.com'];
    expect(resolveAllowedOrigin('https://ui.example.com', list)).toBe('https://ui.example.com');
    // Configuring a list narrows: loopback is no longer implied.
    expect(resolveAllowedOrigin('http://localhost:50015', list)).toBeNull();
  });

  it('echoes any origin under `*`', async () => {
    expect(resolveAllowedOrigin('https://anywhere.test', ['*'])).toBe('https://anywhere.test');
  });

  it('sends no header at all when there is no Origin', async () => {
    expect(resolveAllowedOrigin(undefined, ['*'])).toBeNull();
    expect(corsHeaders({ headers: {} } as http.IncomingMessage, ['*'])).toEqual({});
  });

  it('varies on Origin so a cache cannot cross the allowance over', async () => {
    const req = { headers: { origin: 'http://localhost:1234' } } as unknown as http.IncomingMessage;
    expect(corsHeaders(req, [])).toMatchObject({
      'Access-Control-Allow-Origin': 'http://localhost:1234',
      Vary: 'Origin',
    });
  });

  it('never claims credentials support', async () => {
    const req = { headers: { origin: 'http://localhost:1234' } } as unknown as http.IncomingMessage;
    const headers = { ...corsHeaders(req, ['*'], { expose: true }) };
    expect(Object.keys(headers)).not.toContain('Access-Control-Allow-Credentials');
  });

  it('answers a preflight without any auth check', async () => {
    const req = { headers: { origin: 'http://localhost:1234' } } as unknown as http.IncomingMessage;
    let status = 0;
    let headers: Record<string, string> = {};
    const res = {
      writeHead(s: number, h: Record<string, string>) {
        status = s;
        headers = h;
        return this;
      },
      end() {},
    } as unknown as http.ServerResponse;

    handlePreflight(req, res, []);
    expect(status).toBe(204);
    expect(headers['Access-Control-Allow-Origin']).toBe('http://localhost:1234');
    expect(headers['Access-Control-Allow-Methods']).toContain('POST');
    expect(headers['Access-Control-Allow-Headers']).toContain('content-type');
    expect(Number(headers['Access-Control-Max-Age'])).toBeGreaterThan(0);
  });
});

/** Drive the adapter's HTTP server with an arbitrary method and headers. */
async function request(
  port: number,
  method: string,
  urlPath: string,
  headers: Record<string, string> = {},
  body?: Buffer,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c as Buffer));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString() }),
      );
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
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

function makeSetup(): ChannelSetup {
  return { onInbound: vi.fn(), onInboundEvent: vi.fn(), onMetadata: vi.fn(), onAction: vi.fn() };
}

describe('web channel HTTP routes under CORS', () => {
  const ORIGIN = 'http://localhost:50015';
  let adapter: ChannelAdapter;
  let port: number;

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
    adapter = createWebAdapter({ port, authToken: 'secret' });
    await adapter.setup(makeSetup());
  });

  afterEach(async () => {
    await adapter.teardown();
    await closeDb();
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  it('answers the upload preflight the browser sends before the POST', async () => {
    // Exactly the request from the bug report — no token, because a browser
    // does not put one on a preflight it generated itself.
    const res = await request(port, 'OPTIONS', '/api/uploads?filename=a.txt', {
      Origin: ORIGIN,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    });
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(res.headers['access-control-allow-methods']).toContain('POST');
  });

  it('lets the page read the uploadId out of the POST response', async () => {
    const res = await request(
      port,
      'POST',
      '/api/uploads?filename=a.txt',
      { Origin: ORIGIN, 'Content-Type': 'application/octet-stream', Authorization: 'Bearer secret' },
      Buffer.from('hi'),
    );
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
    expect(JSON.parse(res.text).uploadId).toMatch(/^up-/);
  });

  it('carries the header on health, on 401 and on 404 alike', async () => {
    const health = await request(port, 'GET', '/api/health', { Origin: ORIGIN });
    expect(health.status).toBe(200);
    expect(health.headers['access-control-allow-origin']).toBe(ORIGIN);

    // An unauthorized response the page cannot read is a `status 0` in the
    // client — indistinguishable from the network failure this bug looked like.
    const unauthorized = await request(port, 'POST', '/api/uploads?filename=a.txt', {
      Origin: ORIGIN,
      'Content-Type': 'application/octet-stream',
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers['access-control-allow-origin']).toBe(ORIGIN);

    const missing = await request(port, 'GET', '/api/files/nope/none.txt', {
      Origin: ORIGIN,
      Authorization: 'Bearer secret',
    });
    expect(missing.status).toBe(404);
    expect(missing.headers['access-control-allow-origin']).toBe(ORIGIN);
  });

  it('withholds the header from a disallowed origin', async () => {
    const res = await request(port, 'GET', '/api/health', { Origin: 'https://evil.example' });
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('leaves a non-browser client untouched', async () => {
    const res = await request(port, 'GET', '/api/health');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(JSON.parse(res.text).ok).toBe(true);
  });

  it('does not answer OPTIONS outside /api', async () => {
    const res = await request(port, 'OPTIONS', '/', { Origin: ORIGIN });
    expect(res.status).toBe(404);
  });
});
