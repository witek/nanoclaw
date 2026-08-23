/**
 * The non-session paths (image builds, the egress network, registry reconcile)
 * shell the runtime directly rather than going through the driver. This
 * resolver is the only thing keeping them pointed at the same runtime the
 * driver spawns into — a disagreement builds the agent image into a store the
 * host never reads, and surfaces much later as "image not found" at first spawn.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { containerRuntimeBin } from './container-runtime.js';

vi.mock('./log.js', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

let dir: string;
let previous: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ncl-runtime-'));
  previous = process.cwd();
  process.chdir(dir);
});

afterEach(() => {
  process.chdir(previous);
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeEnv(contents: string): void {
  fs.writeFileSync(path.join(dir, '.env'), contents);
}

describe('containerRuntimeBin', () => {
  it('defaults to docker, so an install that never set the variable is unchanged', () => {
    expect(containerRuntimeBin({})).toBe('docker');
  });

  it('reads .env, the file the shipped service actually parses', () => {
    // The host unit has no EnvironmentFile=; reading only process.env here
    // would silently ignore the setting where every install writes it.
    writeEnv('NANOCLAW_RUNTIME_DRIVER=podman\n');
    expect(containerRuntimeBin({})).toBe('podman');
  });

  it('lets the process environment win over .env', () => {
    writeEnv('NANOCLAW_RUNTIME_DRIVER=podman\n');
    expect(containerRuntimeBin({ NANOCLAW_RUNTIME_DRIVER: 'docker' })).toBe('docker');
  });

  it('resolves an unknown kind to its own name rather than falling back to docker', () => {
    // Matches driver selection's refusal to "correct" a value. Falling back
    // would have a host configured for one runtime silently build with another
    // — the exact failure this module exists to prevent.
    expect(containerRuntimeBin({ NANOCLAW_RUNTIME_DRIVER: 'firecracker' })).toBe('firecracker');
  });

  it('is a function, not a snapshot: a later change to the setting is seen', () => {
    // A const evaluated at import time cannot see .env written afterwards, and
    // several callers here load long before setup finishes writing it.
    expect(containerRuntimeBin({})).toBe('docker');
    writeEnv('NANOCLAW_RUNTIME_DRIVER=podman\n');
    expect(containerRuntimeBin({})).toBe('podman');
  });

  it('matches the shell resolver both build scripts use', async () => {
    // container/build.sh and container/pull.sh resolve this in bash. If the two
    // implementations disagree, the image lands in one store and the host looks
    // in the other.
    const { execFileSync } = await import('child_process');
    writeEnv('NANOCLAW_RUNTIME_DRIVER=podman\n');
    const lib = path.join(previous, 'setup', 'lib', 'container-runtime.sh');
    const out = execFileSync(
      'bash',
      ['-c', `source ${JSON.stringify(lib)}; container_runtime_bin ${JSON.stringify(dir)}`],
      {
        encoding: 'utf-8',
        env: { ...process.env, NANOCLAW_RUNTIME_DRIVER: '' },
      },
    );
    expect(out.trim()).toBe(containerRuntimeBin({}));
  });
});
