#!/bin/bash
# Resolve the container runtime binary from the configured session driver.
#
# The shell half of `src/container-runtime.ts`'s `containerRuntimeBin()`, and it
# must stay in agreement with it: the host spawns sessions through the driver
# named by NANOCLAW_RUNTIME_DRIVER, so a build script that hardcoded `docker`
# on a podman install would build the agent image into a store the host never
# reads — and the failure surfaces as "image not found" at first spawn, far from
# the script that caused it.
#
# Precedence matches the TypeScript side exactly: caller's env, then .env, then
# the default. An unknown kind resolves to its own name rather than falling back
# to docker, so a host configured for one runtime never silently shells another.
#
# Usage:
#   source "$PROJECT_ROOT/setup/lib/container-runtime.sh"
#   CONTAINER_RUNTIME="${CONTAINER_RUNTIME:-$(container_runtime_bin "$PROJECT_ROOT")}"

container_runtime_bin() {
    local project_root="${1:-.}"
    local kind="${NANOCLAW_RUNTIME_DRIVER:-}"

    if [ -z "$kind" ] && [ -f "$project_root/.env" ]; then
        kind="$(grep '^NANOCLAW_RUNTIME_DRIVER=' "$project_root/.env" \
            | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d '[:space:]')"
    fi

    kind="$(printf '%s' "${kind:-docker}" | tr '[:upper:]' '[:lower:]')"
    printf '%s' "$kind"
}
