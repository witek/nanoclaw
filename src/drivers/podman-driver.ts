/**
 * Podman realization.
 *
 * Podman implements the Docker CLI grammar on purpose, so this is not a second
 * driver — it is `DockerSessionDriver` pointed at the `podman` binary, plus the
 * two places the runtimes genuinely diverge. Everything that makes the driver
 * correct (idempotency on key, label-based adoption, watch-gap reconciliation,
 * attach supervision) is dialect-independent and stays in one copy.
 *
 * What actually differs:
 *
 *  1. USER IDENTITY — the load-bearing one. Docker maps container uids to host
 *     uids directly: `--user 1000:1000` writes files owned by host uid 1000.
 *     Rootless Podman runs the container inside a user namespace where the
 *     invoking user is root and every other id maps into that user's
 *     /etc/subuid range. There, `--user 1000:1000` names a uid INSIDE the
 *     namespace, which lands on some host subuid in the 100000+ block — so a
 *     bind-mounted workspace comes back owned by a uid the operator does not
 *     have, and the next Docker-side (or plain shell) read of it fails with
 *     EACCES. `--userns=keep-id` is the fix: it maps the invoking user to the
 *     same uid on both sides, making `--user` mean what the spec meant.
 *
 *     This is why the podman driver is not merely `bin: 'podman'`. Getting it
 *     wrong is silent at spawn and only shows up as unreadable workspace files.
 *
 *  2. HOST REACHABILITY — Podman provides `host.containers.internal` natively,
 *     but the agent image and the injected proxy config both address the host
 *     as `host.docker.internal`. Podman accepts `--add-host` with the
 *     `host-gateway` magic value, so the same alias is declared explicitly
 *     rather than relying on either runtime's built-in name.
 *
 *  3. CORPSE STATES — podman has no `dead` container state and rejects the
 *     filter outright (`unknown container state: dead: invalid argument`),
 *     which fails the ENTIRE `ps` listing. Left unfixed, orphan reaping is
 *     silently disabled on podman: `reapResidue` swallows the error as a warn
 *     and stale containers accumulate forever. Podman spells the same state
 *     `stopped`.
 *
 * NOT different, despite looking like it: `--init` (Podman ships catatonit and
 * accepts the flag), `--cap-drop=ALL`, `--security-opt no-new-privileges`,
 * `--pids-limit`, `--shm-size`, label filters, `create --rm` + `start --attach`,
 * and `events --format '{{json .}}'` — Podman emits Docker-shaped event
 * documents, which is what `dockerEventToSessionEvent` reads.
 */
import os from 'os';

import { log } from '../log.js';

import { DockerSessionDriver, agentContainerName, type DockerDriverOptions } from './docker-driver.js';
import type { SessionSpec } from './types.js';

export const PODMAN_DRIVER_KIND = 'podman';

/**
 * Podman's corpse states, as its own `ps --filter status=` vocabulary spells
 * them: `stopped` where docker says `exited`, and no `dead` at all.
 */
export const PODMAN_REAP_STATUSES = ['exited', 'created', 'stopped'] as const;

/**
 * `spec.runAs` under rootless Podman: pin the namespace mapping first, then
 * ask for the id.
 *
 * `keep-id` alone would run the container as the invoking user, which is
 * usually the same answer — but only usually. It is the mapping that makes
 * `--user` honest, and stating both keeps the spec's uid/gid authoritative
 * instead of implied by whoever launched the host process.
 *
 * Rootful Podman needs neither: there the namespace is the host's, and the
 * mapping flag is rejected. `keep-id` is therefore gated on actually being
 * rootless, so the same driver serves a system-socket install unchanged.
 */
export function podmanUserArgs(spec: SessionSpec, rootless = isRootless()): string[] {
  if (!spec.runAs) return [];
  const id = ['--user', `${spec.runAs.uid}:${spec.runAs.gid}`];
  if (!rootless) return id;
  return [`--userns=keep-id:uid=${spec.runAs.uid},gid=${spec.runAs.gid}`, ...id];
}

/**
 * Rootless is "the host process is not root". Deliberately not a `podman info`
 * probe: this is consulted on every spawn, and shelling the runtime to answer a
 * question `process.getuid()` already answers would put a subprocess on the hot
 * path and a failure mode (info times out → wrong mapping) on a path that
 * cannot recover from one.
 */
function isRootless(): boolean {
  return typeof process.getuid === 'function' ? process.getuid() !== 0 : false;
}

/**
 * Podman network topology. Mirrors the docker resolution in `index.ts`,
 * including the egress-lockdown branch, which is why the ensure/args pair is
 * injected rather than imported here — see `podmanDriverFactory`.
 */
export function podmanNetworkArgs(
  spec: SessionSpec,
  egress: { ensure: () => boolean; args: () => string[]; network: string },
): string[] {
  if (egress.ensure()) {
    log.info('Egress lockdown active', { containerName: agentContainerName(spec), network: egress.network });
    return egress.args();
  }
  // Only Linux gets the explicit alias, matching docker: on macOS both
  // runtimes resolve host.docker.internal without help, and podman-machine
  // rejects host-gateway there.
  return os.platform() === 'linux' ? ['--add-host=host.docker.internal:host-gateway'] : [];
}

/** Construct the podman driver from a resolved mount policy plus its network hook. */
export function createPodmanDriver(
  opts: Omit<DockerDriverOptions, 'bin' | 'kind' | 'userArgsFor' | 'reapStatuses'>,
): DockerSessionDriver {
  return new DockerSessionDriver({
    ...opts,
    bin: 'podman',
    kind: PODMAN_DRIVER_KIND,
    reapStatuses: PODMAN_REAP_STATUSES,
    userArgsFor: (spec) => podmanUserArgs(spec),
  });
}
