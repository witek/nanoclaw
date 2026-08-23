/**
 * Container runtime constants.
 *
 * This file used to claim that "all runtime-specific logic lives here so
 * swapping runtimes means changing one file" while the actual runtime logic —
 * spawn argv, mounts, hardening, kill/stop, orphan reaping — lived in
 * `container-runner.ts` and the egress module. That logic now lives behind the
 * driver seam (`src/drivers/`), which is what makes the claim true.
 *
 * What is left is the binary name, still needed by the few paths that shell the
 * runtime for something that is not a session: per-group image builds and the
 * egress lockdown network.
 *
 * It is a FUNCTION, not a const. A const is evaluated at import time, before
 * `.env` has necessarily been read, and it cannot see a driver selection made
 * after this module first loads — an install configured for podman would have
 * shelled `docker` from every one of these non-session paths while its session
 * containers ran on podman. Resolution is deliberately duplicated from
 * `drivers/index.ts` rather than imported: that module pulls in
 * `egress-lockdown.ts`, which imports this one, and closing that cycle would
 * put the registry in its temporal dead zone at startup.
 */
import { readEnvFile } from './env.js';

/** Driver kinds whose CLI binary is not simply the kind's own name. */
const KIND_BIN_OVERRIDES: Record<string, string> = {};

const DEFAULT_KIND = 'docker';

/**
 * The container runtime binary for the configured driver.
 *
 * `process.env` wins, then `.env`, then the default — the same precedence
 * `drivers/index.ts` applies, and for the same reason: the host service has no
 * `EnvironmentFile=`, so a setting read only from `process.env` would be
 * silently ignored when written to the file where every other NanoClaw setting
 * lives. An unknown kind resolves to its own name rather than falling back to
 * docker: a host configured for one runtime must never silently shell another.
 */
export function containerRuntimeBin(env: NodeJS.ProcessEnv = process.env): string {
  const kind = (
    env.NANOCLAW_RUNTIME_DRIVER?.trim() ||
    readEnvFile(['NANOCLAW_RUNTIME_DRIVER']).NANOCLAW_RUNTIME_DRIVER?.trim() ||
    DEFAULT_KIND
  ).toLowerCase();
  return KIND_BIN_OVERRIDES[kind] ?? kind;
}
