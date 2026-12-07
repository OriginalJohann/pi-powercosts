# STRUCTURE.md

Workspace overview. Workspace root = this repository (`/Data/ai/pi-powercosts`).

## Root

| Path | Purpose |
|---|---|
| `AGENTS.md` | Agent workflow rules (governs all work in this repo) |
| `INSTRUCTIONS.md` | Product requirements for the `pi-powercosts` extension |
| `STRUCTURE.md` | This file — keep updated when files are added/removed/changed |
| `README.md` | Project readme (short usage) |
| `package.json` | ESM package metadata + `test` script (`node --test test/`) |

## Directories

| Path | Purpose |
|---|---|
| `plans/` | Plan files, one per task (`snake_case_YYYY-MM-DD_HH-MM.md`) |
| `resources/` | Architecture notes, sensor discovery notes, analysis docs (required location for these per `INSTRUCTIONS.md` §3) |
| `scratchpad/` | Temporary working files (git-ignored; deleted after confirmed commits) |
| `shells/` | Reserved for shell snippets (currently empty) |
| `src/` | Extension source (see below) |
| `test/` | Unit tests (mocked sensor fixtures; no live hardware) |

## Source (`src/`)

| Path | Purpose |
|---|---|
| `src/index.ts` | Extension factory (default export): wires pi lifecycle events → poll loop → footer; owns no business logic. Footer slot `power-cost`. Exports `createReloadSeam`/`ReloadSeam`/`ReloadSeamDeps` — the reload seam (config swap, conditional re-discovery, loop restart) so `/power reload` behavior is testable without pi |
| `src/tick.ts` | `tickOnce()` — one poll-loop tick as a pure testable function (§6.1): polls enabled sources, surfaces one-shot warnings (also on null readings, audit F2), session-disabled sources skipped, one footer per tick, loop-level fault isolation; a contract-violating `poll()` rejection degrades the tick, never crashes the loop (audit F5) |
| `src/config.ts` | `ConfigStore` for `config.json` in the extension install dir (dir injected via constructor; first run: defaults written atomically, 0600), strict per-key validation (`validateConfig` with named reasons), `ConfigError` |
| `src/meter.ts` | `EnergyMeter`: µWh accumulation (rectangular rule over monotonic `performance.now()`), idle/active split, last-turn freeze, `cloneOptions()` for reload, null-tick invariants (no accrual, clock frozen, never NaN/Infinity) |
| `src/display.ts` | `formatFooter` (compact/detailed, 48-cell cap, §9.2 degradation states), `formatStatusReport` (only place with technical detail; extra metrics gated on `trackActiveTurns` (audit F1); a no-sample source inlines its `lastError` (audit F2)), `formatNumber`/`formatWatts`/`formatEnergy`/`formatEnergyKwh`/`formatCost` (one number helper for all outputs) |
| `src/commands.ts` | `/power [config\|reload\|reset\|status]` via `createPowerCommand()`; `/power config`: XDG-default → `$VISUAL` → `$EDITOR` → `vi` resolution, terminal hand-over via injected `openEditor` hook, file-manager fallback, mtime auto-reload on return (invalid file never blocks the editor — fix-broken path); friendly catch-all (no stack traces) |
| `src/sensors/types.ts` | `PowerReading`, `PowerSource` contract (incl. `consumeWarning()`, optional session `disabled` flag (audit F5)), `DiscoveredSources` |
| `src/sensors/discovery.ts` | Discovery: config override (CPU override routed by path: powercap ⇒ RAPL, hwmon ⇒ hwmon µW, else named warning — audit F3) → auto-detect; probe-once (`probeFile` numeric guard); disabled sources never polled; per-class warnings; multi-chip hwmon sum (one power file per chip); tool availability by **execution** probe (`--version`, 2 s) |
| `src/sensors/rapl.ts` | `RaplSource` (CPU): cumulative `energy_uj` delta→W, `BigInt`, wrap/reset discard + re-anchor + one warning, plausibility bound; `FileReadFn` (reused by hwmon) |
| `src/sensors/hwmon.ts` | `HwmonPowerSource` (GPU, CPU fallback): `powerN_*` files in **µW** (value / 1e6 = W, verified: `power1_cap_max` 245000000 = 245 W), multi-path sum, finite/non-negative guard, sanity ceiling |
| `src/sensors/tool.ts` | `ToolPowerSource` (GPU fallback): argv-array spawn, 5 s timeout, 16 KB cap, cadence gate (1 spawn / 3 ticks), one-shot disable; `parseWatts` required (audit F7); `parseNvidiaSmiPower`, `parseRocmSmiPower` |

## Tests (`test/`)

| Path | Purpose |
|---|---|
| `test/fixtures/fake-source.ts` | `FakeSource`: scripted watt/null sequence, `pollCount` counting, one-shot warning queue |
| `test/discovery.test.ts` | Discovery: override short-circuit (incl. broken override), RAPL zone selection, multi-chip sum, one power file per chip, skipped-chip warning, probe numeric guard, tool-fallback order, PATH-only tool (F2) |
| `test/lifecycle.test.ts` | Reload seam (F1): interval change → exactly one loop (clear+make), path change → re-discovery with close-after-swap order, price-only → meter `cloneOptions` only, degraded heal notice (one-shot), failed re-discovery keeps old sources, stale source never polled, idempotence |
| `test/tool.test.ts` | Tool fallback: cadence (spawn every Nth tick, cached re-emit), one-shot disable on exit≠0/timeout/parse failure, warning consumed once, `close()` stops spawning; `parseNvidiaSmiPower`/`parseRocmSmiPower` (multi-GPU sum, junk/`[N/A]`/empty rejected) |
| `test/meter.test.ts` | Integration math, µWh precision, idle/active split, last-turn freeze, reset re-anchoring, null-tick invariants, cost-basis switching |
| `test/rapl.test.ts` | Delta→W, wrap-around, reset-to-small, huge Δt (suspend), multi-zone sum, unreadable file |
| `test/config.test.ts` | Defaults generation (0600), every invalid shape rejected with named reason, overrides, boundaries; invalid on-disk file is never clobbered with defaults (audit F4) |
| `test/commands.test.ts` | Editor resolution (XDG → `$VISUAL` → `$EDITOR` → `vi`), `/power config` flow: auto-reload on save, unchanged report, non-zero exit, file-manager fallback (ENOENT), non-TUI mode |
| `test/display.test.ts` | Exact spec footer strings, 48-cell cap, degradation states, formatter helpers, status report shape; `trackActiveTurns` gate (F1); no-sample-source error inline (F2) |
| `test/polling.test.ts` | Polling discipline: session-disabled sources never polled, 1 poll/source/tick, null-gap energy, source-less `n/a`, one-shot warnings (incl. on null readings, F2), contract-defense rejection safety (F5) |

## Documents

| Path | Purpose |
|---|---|
| `resources/architecture.md` | Detailed architecture for `INSTRUCTIONS.md` requirements: sensor pipeline (RAPL/hwmon/tools), energy/cost model, config schema, footer & `/power` command design, lifecycle state machine, error handling, testing strategy. §6/§17 live hardware verification (2026-12-06, incl. µW units) |
| `resources/sensor-discovery-notes.md` | Live hardware sensor discovery results for host `flixos` (RAPL perms, hwmon chips, GPU load response) |
| `plans/architecture_doc_2026-12-06_07-08.md` | Plan + decisions log for the architecture document task |
| `plans/implementation_2026-12-06_10-04.md` | Plan + status for the implementation task |
| `plans/review_fixes_2026-12-07_08-15.md` | Plan + status for the 2026-12-07 code-review fixes (F1–F6) |
| `plans/audit_fixes_2026-12-07_11-42.md` | Plan for the 2026-12-07 repo-audit fixes (F1–F7) |
