#!/bin/bash
#
# Validate a local commit, then stamp the upgrade marker.
#
# The host refuses to start when data/upgrade-state.json does not match the
# running checkout (see docs/upgrade-recovery.md). An intentional local commit
# trips it just like a raw `git pull` does. This script is the supported way
# to clear that for your own commits: it runs the checks /update-nanoclaw
# would run, and stamps ONLY if they all pass.
#
# The marker means "a human validated this checkout". Do not wire this into a
# git hook — an automatic stamp makes the tripwire mean "a commit happened",
# which is exactly the signal it exists to withhold.
#
# Usage:  ./scripts/validate-and-stamp.sh [--rebuild-image] [--dry-run]
#
#   --rebuild-image  also rebuild the agent container image (required when
#                    container/ changed — the script detects this and refuses
#                    to stamp without it)
#   --dry-run        run every check, report, but do not stamp

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
cd "$PROJECT_ROOT"

REBUILD_IMAGE=false
DRY_RUN=false
for arg in "$@"; do
  case "$arg" in
    --rebuild-image) REBUILD_IMAGE=true ;;
    --dry-run)       DRY_RUN=true ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

step() { printf '\n\033[1m==> %s\033[0m\n' "$1"; }
fail() { printf '\033[31mFAILED: %s\033[0m\n' "$1" >&2; exit 1; }

# --- 1. The checkout must be clean -------------------------------------------
# The marker records HEAD's commit and tree. Stamping with uncommitted changes
# would assert that a tree which is not on disk is the validated one.
step "Checking working tree"
if [[ -n "$(git status --porcelain)" ]]; then
  git status --short
  fail "working tree is dirty — commit or stash first, then re-run"
fi
echo "clean at $(git rev-parse --short HEAD) ($(git log -1 --format=%s))"

# --- 2. What changed since the last stamp ------------------------------------
# Drives the container/migration checks below, and shows you what you are
# actually asserting is good.
STAMPED_COMMIT="$(node -e 'try{process.stdout.write(require("./data/upgrade-state.json").commit||"")}catch{}' 2>/dev/null || true)"
CHANGED=""
if [[ -n "$STAMPED_COMMIT" ]] && git cat-file -e "${STAMPED_COMMIT}^{commit}" 2>/dev/null; then
  step "Changes since last stamp (${STAMPED_COMMIT:0:8})"
  CHANGED="$(git diff --name-only "$STAMPED_COMMIT" HEAD)"
  if [[ -z "$CHANGED" ]]; then
    echo "(no file changes — stamping a re-validation)"
  else
    git diff --stat "$STAMPED_COMMIT" HEAD | tail -20
  fi
else
  step "Changes since last stamp"
  echo "no usable previous marker — validating the whole checkout"
  CHANGED="$(git ls-files)"
fi

# --- 3. Host build + tests ---------------------------------------------------
step "Building host (tsc)"
pnpm run build || fail "build"

step "Running host tests"
pnpm test || fail "host tests"

# --- 4. Container tree, if it changed ----------------------------------------
# The agent-runner is a separate Bun package with its own tsconfig and test
# runner; `pnpm test` does not cover it (vitest.config.ts excludes the tree).
if grep -q '^container/agent-runner/' <<<"$CHANGED"; then
  step "Container tree changed — typechecking agent-runner"
  pnpm exec tsc -p container/agent-runner/tsconfig.json --noEmit || fail "agent-runner typecheck"

  step "Running container tests (bun)"
  if command -v bun >/dev/null 2>&1; then
    (cd container/agent-runner && bun test) || fail "container tests"
  else
    echo "bun not on PATH — skipping container tests"
    echo "run them where bun is available before trusting this stamp"
  fi
fi

# --- 5. Image rebuild, if the image surface changed --------------------------
# A stale image is invisible until an agent spawns, so refuse rather than warn.
if grep -qE '^container/(Dockerfile|entrypoint\.sh|cli-tools\.json|install-cli-tools\.sh|build\.sh)' <<<"$CHANGED"; then
  if $REBUILD_IMAGE; then
    step "Image surface changed — rebuilding agent image"
    ./container/build.sh || fail "container image build"
  else
    fail "container image surface changed — re-run with --rebuild-image (buildkit caches COPY steps; prune the builder for a truly clean rebuild)"
  fi
elif $REBUILD_IMAGE; then
  step "Rebuilding agent image (requested)"
  ./container/build.sh || fail "container image build"
fi

# --- 6. Migrations are a restart-order warning, not a gate -------------------
# They run at host startup, so they cannot be verified from here.
if grep -q '^src/db/migrations/' <<<"$CHANGED"; then
  step "Migrations changed"
  grep '^src/db/migrations/' <<<"$CHANGED" | sed 's/^/  /'
  echo
  echo "These run at host startup. Restart and confirm a clean boot —"
  echo "the stamp does not verify them."
fi

# --- 7. Stamp ----------------------------------------------------------------
if $DRY_RUN; then
  step "Dry run — not stamping"
  echo "all checks passed for $(git rev-parse --short HEAD)"
  exit 0
fi

step "Stamping upgrade marker"
pnpm exec tsx scripts/upgrade-state.ts set || fail "stamp"

printf '\n\033[32mValidated and stamped %s\033[0m\n' "$(git rev-parse --short HEAD)"
echo "The host will start clean. Restart when ready:"
echo "  systemctl --user restart nanoclaw   # or however this copy is started"
