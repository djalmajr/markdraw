#!/usr/bin/env bash
# Run before tagging a release. The fast checks already ran in pre-push;
# this adds the heavy gates (mutation + benchmarks + UI render + E2E).
set -euo pipefail

cd "$(dirname "$0")/.."

step() {
  printf "\n\033[1;36m▶ %s\033[0m\n" "$1"
}

step "1/10 typecheck (all workspaces)"
bun run typecheck

step "2/10 bun test"
bun test --conditions browser

step "3/10 cargo test (incl. perf stress)"
(cd apps/desktop/src-tauri && cargo test --lib)
# The ignored tests that hit the person's password service (Linux Secret
# Service, macOS Keychain) stay out unless asked for: only
# `ai_keychain::tests::set_get_delete_round_trip` (apps/desktop/src-tauri/src/ai_keychain.rs)
# calls the system store directly, and `child_scenario` is its child-process
# harness. The other ignored tests run either way.
if [ "${1:-}" = "--include-keychain" ] || [ "${RELEASE_CHECK_KEYCHAIN:-0}" = "1" ]; then
  (cd apps/desktop/src-tauri && cargo test --lib -- --ignored)
else
  echo "Skipping the keychain ignored tests (they hit the person's password service); rerun with --include-keychain or RELEASE_CHECK_KEYCHAIN=1 to run them."
  (cd apps/desktop/src-tauri && cargo test --lib -- --ignored --skip set_get_delete_round_trip --skip child_scenario)
fi

step "4/10 vitest (UI components)"
(cd packages/ui && bun run test:vitest)

# Builds the Starlight marketing/docs site and catches content/schema regressions
# before the post-merge "Deploy Site" CI job.
step "5/10 site frontend build (Starlight)"
bun run --filter @markdraw/site build

step "6/10 cargo coverage (Rust)"
(cd apps/desktop/src-tauri && cargo llvm-cov --lib --summary-only)

step "7/10 conversion benchmarks (smoke)"
bun run packages/core/src/__bench__/conversion.bench.ts

step "8/10 stryker mutation testing on packages/core (~2 min)"
(cd packages/core && bunx stryker run)

step "9/10 E2E (spawns tauri dev, runs specs, tears down)"
bash scripts/run-e2e.sh

step "10/10 dependency audits (advisory: doesn't fail the gate)"
bun run audit:js || true
bun run audit:rust || true

printf "\n\033[1;32m✔ release-check passed\033[0m\n"
