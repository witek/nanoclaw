/**
 * CORS policy for the web channel's HTTP routes.
 *
 * The WebSocket half needs none of this — a handshake is not subject to the
 * same-origin policy, which is why the socket worked from any origin from day
 * one and hid the gap. The HTTP half is different in both directions:
 *
 *   - `PUT /api/workspace/file` is neither a safelisted method nor a
 *     safelisted content type, and it carries `If-Match` — a custom request
 *     header — so it preflights for three separate reasons.
 *   - `POST /api/uploads` sends `Content-Type: application/octet-stream`,
 *     which is not a safelisted value, so the browser sends `OPTIONS` first
 *     and never sends the body unless that preflight succeeds.
 *   - The upload's `uploadId` is read *in script*, so the response needs
 *     `Access-Control-Allow-Origin` or the body is withheld from the page.
 *
 * `GET /api/files/` needs all of it: a subresource carries no `Authorization`
 * header, so a browser client has to fetch the bytes in script and make a blob
 * URL of them, and a scripted read is exactly what CORS governs.
 *
 * WHAT THE POLICY IS NOT DOING: it is not the access control. Auth is a token
 * in an `Authorization` header — never a cookie, and never the query string —
 * so no response here is credentialed in the CORS sense, and an allowed origin
 * still has to know the token to do anything. Keeping it out of ambient
 * credentials is also what keeps CSRF off the table: an attacker page cannot
 * forge a request it has to attach a secret header to. `Access-Control-Allow-Credentials` is
 * therefore never sent; sending it would be the one change that makes a
 * permissive origin genuinely dangerous.
 *
 * What the policy does buy is that a random page the operator happens to visit
 * cannot read `/api/health` (which discloses conversation counts) or probe the
 * routes from their browser. The default is loopback-only for that reason: a
 * UI in development is served from `http://localhost:<some port>`, which is
 * allowed, while `https://example.com` is not. Set `WEB_ALLOWED_ORIGINS` to
 * host the UI anywhere else.
 */
import type http from 'http';

/** Methods the routes actually implement, advertised on a preflight. */
const ALLOWED_METHODS = 'GET, HEAD, POST, PUT, DELETE, OPTIONS';

/**
 * Request headers a client may set. `content-type` is what forces the
 * preflight in the first place; `authorization` carries the token — it is the
 * only accepted form on these routes, so allowing it here is load-bearing, not
 * a convenience for non-browser clients.
 */
const ALLOWED_HEADERS = 'content-type, authorization, if-match, if-none-match';

/**
 * Response headers a script may read off `/api/files/` and the workspace
 * routes. `Content-Length` and `Content-Disposition` are the two a client
 * needs to show a size and decide between rendering and offering a download;
 * `ETag` is the version a workspace editor must send back on save, and a
 * cross-origin read cannot see it unless it is named here.
 */
const EXPOSED_HEADERS = 'Content-Length, Content-Type, Content-Disposition, ETag';

/**
 * How long a browser may cache a preflight. Ten minutes keeps a burst of
 * uploads to one `OPTIONS` without pinning a stale policy across a restart.
 */
const MAX_AGE_SECONDS = 600;

/** Hosts allowed on any port when no explicit allowlist is configured. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Parse `WEB_ALLOWED_ORIGINS` into a matcher list.
 *
 * `*` (alone or as an entry) means echo whatever origin asked. Anything else
 * is compared literally against the `Origin` header, which is already
 * normalized by the browser to scheme + host + port with no trailing slash —
 * so a trailing slash in config would silently never match, and is stripped.
 */
export function parseAllowedOrigins(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter((entry) => entry.length > 0);
}

/** True for `http://localhost:5173` and friends, on any port. */
function isLoopbackOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * Decide the `Access-Control-Allow-Origin` value for a request, or null to
 * send no CORS header at all.
 *
 * Null is the right answer in two very different cases — no `Origin` header
 * (curl, a native client: the policy does not apply) and a disallowed origin
 * (the browser blocks it) — and they are deliberately not distinguished on the
 * wire. Refusing with a 403 instead would tell a hostile page that the port is
 * a NanoClaw web channel, which silence does not.
 */
export function resolveAllowedOrigin(origin: string | undefined, allowlist: string[]): string | null {
  if (!origin) return null;
  if (allowlist.includes('*')) return origin;
  if (allowlist.length > 0) return allowlist.includes(origin) ? origin : null;
  return isLoopbackOrigin(origin) ? origin : null;
}

/**
 * Headers to merge into every `/api` response.
 *
 * `Vary: Origin` goes out whenever a policy is in play, allowlist or not: the
 * response body is origin-independent but the header is not, and a shared
 * cache that missed that would hand one origin's allowance to another.
 */
export function corsHeaders(
  req: http.IncomingMessage,
  allowlist: string[],
  opts: { expose?: boolean } = {},
): Record<string, string> {
  const allowed = resolveAllowedOrigin(req.headers.origin, allowlist);
  if (!allowed) return {};
  const headers: Record<string, string> = {
    'Access-Control-Allow-Origin': allowed,
    Vary: 'Origin',
  };
  if (opts.expose) headers['Access-Control-Expose-Headers'] = EXPOSED_HEADERS;
  return headers;
}

/**
 * Answer a preflight: `204` plus the policy, or `204` bare for an origin that
 * is not allowed (which the browser reads as a refusal).
 *
 * Deliberately NOT behind the auth check. A browser sends no `Authorization`
 * header on a preflight — it is generated by the browser, not the client code
 * — so gating it on auth would fail every cross-origin upload from a client
 * that authenticates by header. Nothing is disclosed by the answer: it is the
 * same static policy for every caller, and the real request still authenticates.
 */
export function handlePreflight(req: http.IncomingMessage, res: http.ServerResponse, allowlist: string[]): void {
  res
    .writeHead(204, {
      ...corsHeaders(req, allowlist),
      'Access-Control-Allow-Methods': ALLOWED_METHODS,
      'Access-Control-Allow-Headers': ALLOWED_HEADERS,
      'Access-Control-Max-Age': String(MAX_AGE_SECONDS),
      'Content-Length': '0',
    })
    .end();
}
