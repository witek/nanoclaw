/**
 * Grant a newly created OneCLI agent access to the project's vault secrets.
 *
 * ## Why this exists
 *
 * `ensureAgent` creates the agent and nothing else. Until `@onecli-sh/sdk`
 * 2.2.1 there was a `secretMode: 'all'` that made every matching vault secret
 * injectable without per-agent setup, and NanoClaw relied on it — spawn a
 * group, chat, done. The gateway has since removed secret mode entirely
 * (`PATCH /v1/agents/:id/secret-mode` answers 410 GONE: "agents are always
 * selective now"), so a fresh agent starts with zero grants and its very first
 * API call comes back as:
 *
 *     401 api.anthropic.com credentials exist in OneCLI but this agent does
 *     not have access.
 *
 * This module restores the old behavior over the API that replaced it: on
 * creation, attach every project secret individually.
 *
 * ## Scope of the grant, deliberately
 *
 * Secrets only — never app connections (Gmail, Calendar, …). A secret is a
 * credential for a host the agent was always expected to reach; a connection
 * is a standing grant on someone's account, and those stay an explicit,
 * per-agent decision made in the web UI.
 *
 * ## Why only on creation
 *
 * Keyed on `ensureAgent`'s `created` flag. Re-granting on every spawn would
 * silently undo an operator who detached a secret from one agent on purpose —
 * the next container start would hand it back. First run sets the default;
 * after that the vault is the operator's to narrow.
 *
 * ## Why raw fetch and not the SDK
 *
 * The SDK exposes no grants API at 2.2.1 (`OneCLI` has createAgent /
 * ensureAgent and nothing else for agents). The `onecli` CLI can do it, but
 * shelling out would make container spawn depend on a binary being on the
 * service's PATH. These are the same two config values the SDK client is
 * built from, against the endpoints the 410 response names.
 *
 * ## Failure is not fatal
 *
 * A failed grant leaves the agent exactly as it is today — spawnable, with a
 * 401 carrying a URL the operator can click. Refusing to spawn would turn a
 * degraded agent into no agent at all, so this logs and returns.
 */
import { ONECLI_API_KEY, ONECLI_URL } from './config.js';
import { log } from './log.js';

const TIMEOUT_MS = 10_000;

function headers(): Record<string, string> {
  return ONECLI_API_KEY ? { Authorization: `Bearer ${ONECLI_API_KEY}` } : {};
}

async function api<T>(pathname: string, method: 'GET' | 'PUT'): Promise<T> {
  const res = await fetch(`${ONECLI_URL}${pathname}`, {
    method,
    headers: headers(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OneCLI ${method} ${pathname} → ${res.status} ${res.statusText}`);
  return (await res.json()) as T;
}

/**
 * Attach every project vault secret to the agent with this identifier.
 *
 * The identifier (the agent group id) is what NanoClaw knows; the grant
 * endpoints are keyed by the gateway's own agent id, so this resolves one to
 * the other. An identifier with no agent behind it means `ensureAgent` and
 * this call disagree about what exists — worth a warning, not a throw.
 */
export async function grantAllVaultSecrets(agentIdentifier: string): Promise<void> {
  try {
    const agents = await api<Array<{ id: string; identifier: string }>>('/v1/agents', 'GET');
    const agent = agents.find((a) => a.identifier === agentIdentifier);
    if (!agent) {
      log.warn('OneCLI agent not found after create — no secrets granted', { agentIdentifier });
      return;
    }

    const secrets = await api<Array<{ id: string; name: string }>>('/v1/secrets', 'GET');
    if (secrets.length === 0) {
      log.info('OneCLI vault has no secrets to grant', { agentIdentifier });
      return;
    }

    // Sequential, and one failure does not abandon the rest: a vault holding
    // one broken entry should still leave the agent with the others.
    const granted: string[] = [];
    for (const secret of secrets) {
      try {
        await api(`/v1/agents/${encodeURIComponent(agent.id)}/grants/secrets/${encodeURIComponent(secret.id)}`, 'PUT');
        granted.push(secret.name);
        // eslint-disable-next-line no-catch-all/no-catch-all -- one bad secret must not block the others
      } catch (err) {
        log.warn('OneCLI secret grant failed', { err, agentIdentifier, secret: secret.name });
      }
    }
    log.info('OneCLI vault secrets granted to new agent', { agentIdentifier, granted });
    // eslint-disable-next-line no-catch-all/no-catch-all -- a degraded agent beats no agent
  } catch (err) {
    log.warn('OneCLI secret grant failed — agent starts without credentials', { err, agentIdentifier });
  }
}
