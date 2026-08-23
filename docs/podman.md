# Running agents on Podman

NanoClaw spawns session containers through the driver seam (`src/drivers/`).
Docker is the default; Podman ships alongside it in-tree. Selecting it is one
setting:

```bash
# .env
NANOCLAW_RUNTIME_DRIVER=podman
```

`process.env` wins over `.env`, and an unknown value aborts startup rather than
falling back to Docker — a host configured for one runtime must never silently
run another.

## Host prerequisites (rootless)

Rootless Podman runs every container inside a user namespace, and that namespace
needs a subordinate id range. Without one, `podman info` warns about "no subuid
ranges" and containers collapse to a single-uid mapping in which the image's
`node` user does not exist.

```bash
sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$USER"
podman system migrate      # rebuild the namespace with the new range
podman unshare cat /proc/self/uid_map   # expect two lines, not one
```

The second line of that map (`1 100000 65536`) is the check that matters. One
line means the range never took, and every agent spawn will fail on the image's
non-root user.

`--init` needs `catatonit`, which the `podman` package ships on most distros
(`/usr/lib/podman/catatonit`). NanoClaw passes `--init` unconditionally: without
a real PID 1, Linux discards SIGTERM and every session stop waits out the full
grace period before SIGKILL.

## What the Podman driver actually changes

Podman implements the Docker CLI grammar deliberately, so `podman-driver.ts` is
not a second driver — it is `DockerSessionDriver` with a different binary plus
the two places the runtimes genuinely diverge. Everything that makes the driver
correct (idempotency on key, label-based adoption, watch-gap reconciliation,
attach supervision) is dialect-independent, stays in one copy, and is asserted
for both runtimes by the same `conformance.test.ts` cases.

**User identity — the load-bearing difference.** Docker maps container uids to
host uids directly, so `--user 1000:1000` writes files owned by host uid 1000.
Rootless Podman does not: the invoking user is root inside the namespace and
every other id maps into the subuid block, so the same flag would land the
workspace on a host uid in the 100000+ range — files the operator cannot read,
discovered long after the spawn that created them. The driver emits
`--userns=keep-id:uid=<uid>,gid=<gid>` ahead of `--user`, which makes the two
sides agree. Rootful Podman needs neither and rejects `keep-id`, so the mapping
is gated on `process.getuid() !== 0`.

**Host reachability.** Podman offers `host.containers.internal` natively, but the
agent image and the injected proxy configuration both address the host as
`host.docker.internal`. The driver declares that alias explicitly with
`--add-host=…:host-gateway` rather than relying on either runtime's built-in
name.

Not different, despite looking like it: `--cap-drop=ALL`, `--security-opt
no-new-privileges`, `--pids-limit`, `--shm-size`, `--memory`/`--cpus`, label
filters, `create --rm` + `start --attach`, and `events --format '{{json .}}'`
(Podman emits Docker-shaped event documents).

## Beyond sessions

Sessions go through the driver. Three paths shell the runtime directly — the
per-agent-group image build, the egress-lockdown network, and setup's registry
reconcile — and they resolve the binary through `containerRuntimeBin()`
(`src/container-runtime.ts`), which reads the same setting with the same
precedence. `setup/lib/container-runtime.sh` is the shell half of that, used by
`container/build.sh`, `container/pull.sh`, and `setup/probe.sh`.

This agreement is load-bearing: **Docker and Podman keep separate image stores.**
A build that resolved differently from the spawn would put the agent image
somewhere the host never looks, and the failure surfaces as "image not found" at
first spawn — far from the script that caused it.

## Known gaps

- **OneCLI runs on Docker.** The gateway is a `docker compose` stack
  (`setup/onecli.ts`), independent of the agent runtime. Agents on Podman reach
  it over the host gateway exactly as they do on Docker, so a mixed install is
  the expected state, not a broken one. Moving the gateway itself to Podman is a
  separate migration.
- **`setup/install-docker.sh` has no Podman equivalent.** Podman's install is a
  distro package plus the subuid ranges above; guessing at it across distros
  would half-configure the host and leave rootless spawns failing in a way that
  looks like a NanoClaw bug. Install it yourself, then run setup.
- **Registry credentials.** The hardened-image path installs
  `docker-credential-nanoclaw` into `~/.docker/config.json`. Podman reads that
  file as a fallback, but its primary store is
  `~/.config/containers/auth.json` — verify a pull before relying on it.

## Switching an existing install

Docker and Podman do not share an image store or see each other's containers, so
the cutover has to move both.

```bash
# 1. Copy the agent image (and any per-group derived tags) into podman's store
docker save <slug>:latest <slug>:ag-… | podman load

# 2. Stop the host, so nothing spawns mid-switch
systemctl --user stop nanoclaw-v2-<slug>

# 3. Remove the docker-side session containers. After the switch the podman
#    driver cannot see them, so they would never be adopted OR reaped.
docker ps -a --filter label=nanoclaw-install=<slug> --format '{{.Names}}' \
  | xargs -r docker rm -f

# 4. Flip the setting and restart
echo 'NANOCLAW_RUNTIME_DRIVER=podman' >> .env
systemctl --user start nanoclaw-v2-<slug>
```

Confirm the switch took by finding the boot-scoped selection line — it is the
one discriminator that distinguishes a healthy host from a driver-selection
crash loop, which `systemctl is-active` reports as `active` throughout:

```bash
grep 'Session runtime driver selected' logs/nanoclaw.log | tail -1
```
