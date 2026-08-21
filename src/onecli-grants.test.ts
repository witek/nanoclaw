/**
 * The gateway removed `secretMode: 'all'` (410 GONE), so a newly created agent
 * has no grants and 401s on its first API call. These cover the replacement:
 * attach every project secret at creation, and never let a vault problem stop
 * a container from spawning.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { grantAllVaultSecrets } from './onecli-grants.js';

const AGENTS = [
  { id: 'gw-1', identifier: 'ag-other' },
  { id: 'gw-2', identifier: 'ag-new' },
];
const SECRETS = [
  { id: 'sec-anthropic', name: 'Anthropic' },
  { id: 'sec-groq', name: 'Groq API Key' },
];

/** Records every PUT and answers the two list endpoints. */
function stubGateway(overrides: { putStatus?: (url: string) => number } = {}) {
  const puts: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = url.endsWith('/v1/agents') ? AGENTS : url.endsWith('/v1/secrets') ? SECRETS : {};
    if (init?.method === 'PUT') {
      puts.push(url);
      const status = overrides.putStatus?.(url) ?? 200;
      return new Response(JSON.stringify({}), { status, statusText: status === 200 ? 'OK' : 'Error' });
    }
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { puts, fetchMock };
}

beforeEach(() => stubGateway());
afterEach(() => vi.unstubAllGlobals());

describe('grantAllVaultSecrets', () => {
  it('attaches every project secret to the newly created agent', async () => {
    const { puts } = stubGateway();
    await grantAllVaultSecrets('ag-new');
    expect(puts).toEqual([
      expect.stringContaining('/v1/agents/gw-2/grants/secrets/sec-anthropic'),
      expect.stringContaining('/v1/agents/gw-2/grants/secrets/sec-groq'),
    ]);
  });

  it('grants nothing when the identifier matches no agent', async () => {
    const { puts } = stubGateway();
    await grantAllVaultSecrets('ag-does-not-exist');
    expect(puts).toEqual([]);
  });

  it('keeps granting the rest when one secret fails', async () => {
    const { puts } = stubGateway({ putStatus: (url) => (url.includes('sec-anthropic') ? 500 : 200) });
    await expect(grantAllVaultSecrets('ag-new')).resolves.toBeUndefined();
    expect(puts).toHaveLength(2);
  });

  it('never throws when the gateway is unreachable — a degraded agent beats no agent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    await expect(grantAllVaultSecrets('ag-new')).resolves.toBeUndefined();
  });

  it('does not attach app connections — those stay an explicit per-agent decision', async () => {
    const { puts } = stubGateway();
    await grantAllVaultSecrets('ag-new');
    expect(puts.some((u) => u.includes('/grants/connections/'))).toBe(false);
  });
});
