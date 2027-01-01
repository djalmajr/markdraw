# Validation

Delivery contract for changes to Markdraw. Every command below is the
project's real one, taken from `package.json` scripts, `packages/*/package.json`,
`scripts/` and `.github/workflows/` — nothing invented.

## Scope

Applies to changes in the SolidJS apps (`apps/desktop`, `apps/site`), the
shared packages (`packages/*`), the Tauri Rust crate
(`apps/desktop/src-tauri`) and the marketing site. It is an addition to —
never a replacement for — the repository gates (lefthook), green CI
(PR Checks, Native Checks, Build Desktop App) and review. Platform-only Rust
paths are proven in CI only (see the rust layer).

## Preconditions

- Dependencies installed: `bun install` at the repo root exits 0.
- Rust stable toolchain: `cargo --version` (Rust layers).
- Linux e2e (Tauri target): a live Hyprland session —
  `HYPRLAND_INSTANCE_SIGNATURE` set in the environment; the isolated e2e
  instance moves its window through the Hyprland socket and the run aborts
  when the move fails with an eDP-2 monitor present.
- e2e explore: `MARKDRAW_E2E_MODEL_API_KEY` set in the environment (read at
  call time; never a file, never printed).

A missing precondition makes the affected item BLOCKED, never PASS.

## Test layers

- unit: `bun run --filter @markdraw/core test` — same command per package: `@markdraw/diagram`, `@markdraw/ai` (Bun `*.test.ts`) and `@markdraw/ui` (adds Vitest/happy-dom `src/**/*.vtest.{ts,tsx}`, `packages/ui/vitest.config.ts`). Not the root `bun run test`: it also runs `@markdraw/desktop`'s `bun test e2e/specs`, which drives the hand-run dev app's bridge on 127.0.0.1:9223 — use the per-package commands.
- integration: n/a: no separate integration tier — IPC cross-boundary is the contract layer, the Rust crate tests the rust layer.
- contract: `bun run test:contract` — `scripts/check-ipc-contract.sh`: every frontend `invoke('cmd', …)` matches a declared `#[tauri::command]`.
- e2e: `MARKDRAW_E2E_TAURI=spawn bunx e2e run --target tauri --retries 0 [files]` — e2e CLI against the real Tauri app; spawn mode starts an isolated instance (bridge 9323, Vite 2446, identifier `app.markdraw-e2e`) and tears down only what it started; the whole suite is local only (owner decision); on Windows, `.github/workflows/windows-app.yml` runs four files, with the app opened by `scripts/run-e2e-windows.ts`. Bugbash specs under `tests/e2e/tauri/bugbash/` carry `fail:` while the defect is open — their failure is expected, not a gate failure. Without `MARKDRAW_E2E_TAURI`, `bunx e2e run` covers the `site` and `desktop-web` targets (mocked IPC); the page of the app in a browser alone, which ends the whole suite of a release: `bunx e2e run --target desktop-web --retries 0 tests/e2e/desktop-web/shell.e2e.ts`; `bun run e2e` (`scripts/run-e2e.sh`) runs the Bun spec suite `apps/desktop/e2e/specs` on the same isolated instance.
- mutation: `bun run test:mutation:rust` — cargo mutants on the desktop crate; Stryker for core is `bun run --filter @markdraw/core test:mutation` (step 8/10 of `scripts/release-check.sh`). Both local only; no CI job runs them.
- design: n/a: the repository has no `DESIGN.md` at its root.
- typecheck: `bun run typecheck` — all workspaces, then `tsconfig.e2e.json`.
- rust: `bun run test:rust` — cargo test; lint with `bun run lint:rust` (clippy `--all-targets -D warnings`); macOS/Windows are CI-only: the Native Checks matrix runs `cargo check --locked --all-targets`, `cargo test --locked --lib --no-fail-fast` and `cargo test --locked --test mcp_stdio`. A test that does not run on a system says why next to its `cfg` (the ones of `ai_keychain.rs`: a private D-Bus, Linux only).
- e2e-explore: `node tools/explore/explore.mjs <journey-id>` — a journey of `docs/ux/flows`, measured, with `e2e.explore.config.ts`, tauri target, one worker; only a run whose steps happened is recorded as finished: the explorer said that it finished, or it reached its step limit on variations; `bun run e2e:explore -- "<charter>"` for a free charter; run per affected journey with triage in the card, raw output is not a gate.
- tear: `cd packages/ui-races && bun run test:tear` — nine gate scripts under `packages/ui-races/tests/`; local only (owner decision 2026-12-16).
- coverage: manual: `node tools/coverage/coverage.mjs run` (one source: `--only <name>`), then `node tools/coverage/coverage.mjs report [--missing]` — the measured coverage of `coverage.config.json`, by hand, local only (no job of the CI measures; the ones that open the app on Windows and macOS do not count what it runs). Never run by `soho validate`: it would repeat the suites it measures. `report` exit 3 means something is not measured, not a gate failure; a percentage stops nothing. Rust and the site are not measured (reasons in `coverage.config.json` `notMeasured`); see `docs/coverage/README.md`.
- release-smoke: manual: CI-only — the "Release smoke" job in `.github/workflows/pr-checks.yml` runs `bun run release:smoke` (typecheck, bun test, `cargo test --lib`, clippy, UI vitest, site build, IPC contract); the same command reproduces it locally.
- release-installers: manual: CI-only — after `.github/workflows/build-desktop.yml` publishes a version, it calls `.github/workflows/verify-release.yml`: clean Ubuntu, Windows and macOS (arm64 and Intel) machines install, open and uninstall each published installer (`scripts/verify-installer.mjs`). A failure turns the run red and leaves the version published. By hand, for a tag: `gh workflow run verify-release.yml -f tag=v0.26.1-13` (add `-f skip=macos-x64` for a system published without). The header of the workflow lists what it does not prove. Never run the script on a computer in use: it installs and removes Markdraw. Its own tests: `bun test ./scripts/verify-installer.test.ts`.

## When to run what

A slice enters the branch of a release (`release/X.Y.Z`) with the tests that it
can break green and its review closed. All the suites run **once**, at the end,
on the pull request of the release to `main`, when it leaves the draft. Only
they allow `main`, a tag and a published version, a test version too: while
slices enter, nobody publishes or installs from that branch. A pull request
straight to `main` runs all of them, once.

1. **The affected tests**: `bun scripts/affected.ts bun` and
   `bun scripts/affected.ts ui`, with the typecheck, the IPC contract and, for
   Rust, `cargo test --lib` and clippy. The commit hook runs them with `--commit`,
   which leaves out the long interface tests that put the whole app together
   (`LONG` in the script). Add `--since <commit>` for what is already committed:
   the "Affected tests" job does it on a pull request to a release, with the long
   ones, on the code joined with its base.
   "Native Checks" runs there too when the crate changes: Linux does not see the
   code of the other systems. On the real app, a slice runs the files of the
   journeys it touches. Its report says what did not run. **The whole**: the
   "Release smoke" job, "Native Checks" and the whole suite on the real app.
2. **What runs everything at the commit**, with the reason on the screen: the
   list `REACHES_ALL` of `scripts/affected.ts` (packages and lockfile, settings of
   the tools, CI, what the tests start with, texts), and a file that was removed,
   renamed or replaced by a link, because a test can still ask for it. A test that reads or starts
   a file that it does not import runs at every commit. **The expensive step** is
   the whole suite on the real app (about 25 minutes, Linux, local only): once,
   at the end of the release. Before that only with the reason written: a change
   that all the others stand on (packages, settings, the support of the tests).
3. **What no suite covers**, looked at before a release by who makes it, on the
   installed app: real clicks and keys on Windows and macOS (the pointer and the
   keys of the tests are events), the dialogs of the system, the paper of a
   print, the end of the session, the passwords kept by the system, the update
   from inside the app, and the prompts of Gatekeeper and SmartScreen.
4. **Tests sensitive to a port or to others at the same time**, which run again
   at the release: all of `tests/e2e/tauri` (one run at a time: ports 9323 and
   2446), `scripts/run-e2e-windows.test.ts`, `tools/explore/start.test.ts`,
   `tests/e2e/tauri/support/markdraw-app.test.ts`, and in the crate the tests
   that open a server (`html_preview`, `mcp_server`, `mcp_programs`,
   `ai_mcp_oauth`, `model_list`, `page_access`, `http_body_reads`, `mcp_stdio`).

Before a merge, the base must be in the branch, or the green is of another code:
`git fetch origin && git merge-base --is-ancestor origin/<base> HEAD`. When it is
not, bring the base in and run the affected tests again.

When the whole falls at the end, run only the test that failed, on the merges of
the release, half of them each time, until the slice is found. Correct it, and
run the whole again on the new code.

## Items

1. Typecheck (required): `bun run typecheck` exits 0.
2. Unit (required): the four per-package unit commands each exit 0 with a
   non-zero test count (a zero-match run is NOT RUN, not PASS).
3. Contract (required, desktop frontend or Rust command changes):
   `bun run test:contract` exits 0.
4. Rust (required, crate changes): `bun run test:rust` and
   `bun run lint:rust` exit 0; platform-specific paths stay covered by the
   CI-only Native Checks jobs.
5. e2e (required, user-facing desktop or site changes): the e2e command for
   the affected target; bugbash `fail:` tests may fail while open.
6. e2e explore (changed journeys): one explore run per affected journey,
   triaged in the card. It never blocks a merge or a release: it runs in
   parallel, and its findings become cards. A journey still waiting is
   NOT RUN in the release record, never PASS, and stays in the queue
   (`explorations recorded` in `node tools/coverage/coverage.mjs report`);
   the ones never explored go first. A journey with `blocked` in its header
   cannot be explored, so it is not in the queue.
7. Tear (UI race/state changes, and once on the final code of every version,
   because the CI does not run it): `cd packages/ui-races && bun run test:tear`
   exits 0.
8. Release smoke (required before a merge to `main`): the CI "Release smoke" job
   green, on the code joined with the base as it is now. For a merge to
   `release/**`, the "Affected tests" job.

## Evidence

The runner pastes each command's real output (stdout, stderr, exit code)
verbatim here in fenced blocks, unedited and untruncated; name every
redaction. Per item the evidence is the exit status plus the runner's
summary lines (test counts, skips). Evidence lives in this file and the
run's report; a path, link or count alone is not evidence.

## Results

- PASS: ran and passed.
- FAIL: ran and failed.
- NOT RUN: could run, and did not.
- BLOCKED: a precondition is missing; the item names which.

The overall result is the worst of the item results, in this order: FAIL,
BLOCKED, NOT RUN, PASS. A required item that is not PASS forbids an overall
PASS, and an item that was not proved is never PASS. A command that exits 0
without exercising anything (no test matched, an empty selection, a skipped
suite) is NOT RUN.

`bun test` takes `--conditions browser` in every command of the repository: the app runs
that build of Solid, where a write of a signal waits for the flush. Without it
`solid-browser-build.test.ts` fails. `scripts/release-check.sh` leaves out the two tests
that use the password service of the person, and says so; `--include-keychain` runs them.

## What this does not prove

It does not replace green CI (Native Checks platform matrix, Release smoke,
release build), review, benchmarks (`bun run bench:rust`,
`test:bench`) or the heavy local gates of `scripts/release-check.sh`
(mutation round, full E2E roundtrip, Rust coverage via `cargo llvm-cov`, audits). macOS/Windows
behavior is only proven by the CI-only jobs named above. Explore output is
evidence for triage, not a pass/fail gate.
