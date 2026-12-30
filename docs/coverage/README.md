# Measured coverage

Measured coverage says how much of what the app offers was really
exercised, by journey: by the automated tests, by the explorations,
by only one of them, and by none. It is not a gate: a percentage stops
nothing, and no job of CI runs it.

The configuration is `coverage.config.json` at the repository root;
the scripts are `tools/coverage/`, copied from the `qa-workflow`
skill (see `tools/coverage/SKILL_VERSION`).

## What is measured

The TypeScript of the app (`apps/desktop/src`, `packages/{core,diagram,ai,ui}/src`),
in Istanbul counters, by these sources: the unit suites (`core`,
`diagram`, `ai`, `ui-bun`, `ui-vitest`, `desktop`), the Tear model
tests (`tear`: eight of the ten files load the real source in a Bun
process), the Tauri e2e (`e2e-tauri`, by hand) and the explorations
(`explore`, by hand). The two browser-component Tear tests
(`ai-panel-scroll`, `editor-swap-undo`) are not counted: they run in a
browser, and no collector reads their counters yet.

## What is not measured, and why

- The Rust crate: `cargo-llvm-cov` is not installed on the machine
  that measures, and the common collector of Rust is not in the skill
  yet.
- The site: it has no unit test, only an e2e.

Both are declared in `notMeasured` in `coverage.config.json`, with
the reason. `not measured` is never 0%.

## How to run it

```bash
node tools/coverage/coverage.mjs run                          # every automatic source
node tools/coverage/coverage.mjs run --only core              # one source
node tools/coverage/coverage.mjs run --only tear              # the Tear model tests
node tools/coverage/coverage.mjs report --missing             # the table, and what nobody ran
```

Runs go to `.coverage-runs/`, outside Git. The detail of the journeys
and the explorations is in
[docs/ux/README.md](../ux/README.md#medir-o-que-foi-exercitado).

## How to read it

Read it in this order: what was never used, then functions, then
lines. Loading a file runs its first lines, so a line that ran says
little; a function that never ran, and a surface nobody used, say
more. A line that ran does not say that a test checked its result:
that is what mutation testing is for. `report` exits 3 while
something is not measured; that is information, not a failure.

## Version summaries

After each version, add a dated summary of its numbers in this
folder, in a commit of its own.

- [0.30.0](0.30.0.md), 2026-12-30
