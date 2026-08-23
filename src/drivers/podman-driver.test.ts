/**
 * Podman-specific behavior only.
 *
 * Everything the podman driver shares with docker — realization fidelity,
 * adoption, supervision, watch-gap reconciliation — is asserted once, for both,
 * in `conformance.test.ts`, where the podman harness runs every case. What is
 * left here is the delta that made a separate module necessary at all: the
 * user-namespace mapping, and the fact that the driver reports podman's
 * identity and shells podman's binary.
 */
import { describe, expect, it, vi } from 'vitest';

// Same stubs the conformance suite uses: the fixture's mount sources are
// synthetic paths, and the driver re-checks that they exist (see
// `assertMountSourcesExist`).
vi.mock('../log.js', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('fs', () => ({ default: { existsSync: (): boolean => true } }));

import { FakeCli } from './fake-cli.js';
import { PODMAN_DRIVER_KIND, PODMAN_REAP_STATUSES, createPodmanDriver, podmanUserArgs } from './podman-driver.js';
import { FIXTURE_POLICY, fixtureSpec } from './spec-fixture.js';
import type { SessionSpec } from './types.js';

function specRunAs(runAs: SessionSpec['runAs']): SessionSpec {
  return { ...fixtureSpec(), runAs };
}

describe('podmanUserArgs', () => {
  it('pins a keep-id mapping before naming the uid, so a bind mount comes back owned by the host user', () => {
    // The whole reason this driver exists. Under rootless podman `--user
    // 1000:1000` alone names a uid inside the user namespace, which lands on a
    // host subuid — the workspace would come back owned by an id the operator
    // does not have. keep-id makes the two sides agree.
    expect(podmanUserArgs(specRunAs({ uid: 1000, gid: 1001 }), true)).toEqual([
      '--userns=keep-id:uid=1000,gid=1001',
      '--user',
      '1000:1001',
    ]);
  });

  it('omits the mapping when rootful, where podman rejects keep-id and the namespace is already the host', () => {
    expect(podmanUserArgs(specRunAs({ uid: 1000, gid: 1001 }), false)).toEqual(['--user', '1000:1001']);
  });

  it('emits nothing when the spec names no identity, rather than inventing one', () => {
    // A spec with no runAs asks for the image's own USER. Defaulting to the
    // invoking uid here would silently override that on podman only.
    expect(podmanUserArgs(specRunAs(undefined), true)).toEqual([]);
  });
});

describe('podman driver identity', () => {
  it('reports podman and puts the mapping into the create argv', async () => {
    const cli = new FakeCli('podman');
    cli.responses = [{ match: /^inspect /, throws: new Error('No such object') }];
    const driver = createPodmanDriver({ ...FIXTURE_POLICY, cli });

    expect(driver.kind).toBe(PODMAN_DRIVER_KIND);

    await driver.prepare(fixtureSpec());
    const create = cli.callMatching(/^create /)!.args;
    // Asserted through the real prepare path, not by calling the helper again:
    // a wiring mistake (userArgsFor not passed through) would leave the unit
    // test above green while every spawned container got docker's flags.
    expect(create.some((a) => a.startsWith('--userns=keep-id'))).toBe(process.getuid?.() !== 0);
  });

  it('addresses the host by the alias the image and proxy config already use', async () => {
    const cli = new FakeCli('podman');
    cli.responses = [{ match: /^inspect /, throws: new Error('No such object') }];
    // Podman offers host.containers.internal natively, but the agent image and
    // the injected proxy settings both say host.docker.internal — so the alias
    // is declared explicitly rather than inherited from either runtime.
    const driver = createPodmanDriver({
      ...FIXTURE_POLICY,
      cli,
      networkArgsFor: () => ['--add-host=host.docker.internal:host-gateway'],
    });
    await driver.prepare(fixtureSpec());
    expect(cli.callMatching(/^create /)!.args).toContain('--add-host=host.docker.internal:host-gateway');
  });
});

describe('podman corpse states', () => {
  it("reaps with podman's own status vocabulary, never docker's", async () => {
    // Regression, found on a live cutover: podman rejects `--filter
    // status=dead` with "unknown container state: dead: invalid argument",
    // which fails the WHOLE ps listing. `reapResidue` swallows that as a warn,
    // so the symptom is not an error an operator sees — it is orphaned
    // containers accumulating forever.
    expect(PODMAN_REAP_STATUSES).not.toContain('dead');
    expect(PODMAN_REAP_STATUSES).toContain('stopped');

    const cli = new FakeCli('podman');
    const driver = createPodmanDriver({ ...FIXTURE_POLICY, cli });
    await driver.reapResidue('slug');

    const statuses = cli.calls
      .flatMap((c) => c.args)
      .filter((a) => a.startsWith('status='))
      .map((a) => a.slice('status='.length));
    expect(statuses).not.toContain('dead');
    expect(new Set(statuses)).toEqual(new Set(PODMAN_REAP_STATUSES));
  });
});
