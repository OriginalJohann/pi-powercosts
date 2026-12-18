# STRUCTURE.md

Workspace overview. Workspace root = this repository (`/Data/ai/pi-powercosts`).

Format: annotated tree, one line per entry. Cross-references: `§N` =
`INSTRUCTIONS.md` section, `F<n>` = fix id from the audit/review plans listed under `plans/`.

```
pi-powercosts/
├── AGENTS.md                        # Agent workflow rules (governs all work in this repo)
├── INSTRUCTIONS.md                  # Product requirements for the `pi-powercosts` extension
├── STRUCTURE.md                     # This file — keep updated when files are added/removed/changed
├── README.md                        # Project readme (usage/testing → HANDBOOK.html)
├── HANDBOOK.html                  # User Handbook (usage, config, testing)
├── package.json                     # ESM package metadata + `test` script (`node --test test/`)
├── plans/                           # Plan files, one per task (`snake_case_YYYY-MM-DD_HH-MM.md`)
│   ├── architecture_doc_2026-12-06_07-08.md   # Plan + decisions log for the architecture document task
│   ├── implementation_2026-12-06_10-04.md     # Plan + status for the implementation task
│   ├── review_fixes_2026-12-07_08-15.md       # Plan + status for the 2026-12-07 code-review fixes (F1–F6)
│   └── audit_fixes_2026-12-07_11-42.md        # Plan for the 2026-12-07 repo-audit fixes (F1–F7)
├── resources/                       # Architecture notes, sensor discovery notes, analysis docs
│   │                                 #   (required location for these per `INSTRUCTIONS.md` §3)
│   ├── architecture.md              # Full design: sensor pipeline, energy/cost model, config schema,
│   │                                 #   footer & `/power` design, lifecycle state machine, error
│   │                                 #   handling, testing strategy; §6/§17 live hardware
│   │                                 #   verification (2026-12-06, incl. µW units)
│   └── sensor-discovery-notes.md    # Live hardware sensor discovery results for host `flixos`
│                                     #   (RAPL perms, hwmon chips, GPU load response)
├── scratchpad/                      # Temporary working files (git-ignored; deleted after confirmed commits)
├── shells/                          # Reserved for shell snippets (currently empty)
├── src/                             # Extension source
│   ├── index.ts                     # Extension factory (default export): pi lifecycle events → poll
│   │                                 #   loop → footer; owns no business logic; footer slot
│   │                                 #   `power-cost`; exports `createReloadSeam`/`ReloadSeam`/
│   │                                 #   `ReloadSeamDeps` (reload seam, see Conventions)
│   ├── tick.ts                      # `tickOnce()` — one poll-loop tick as a pure testable
│   │                                 #   function (§6.1); loop-level fault isolation (F5)
│   ├── config.ts                    # `ConfigStore` for `config.json` in the extension install
│   │                                 #   dir (dir injected via constructor), `ConfigError`
│   ├── config.json                  # Runtime config, written on first run (git-ignored)
│   ├── display.ts                   # `formatFooter` (48-cell cap, §9.2), `formatStatusReport`
│   │                                 #   (only place with technical detail), number/energy formatters
│   ├── commands.ts                  # `/power [config|reload|reset|status]` via `createPowerCommand()`
│   ├── meter.ts                     # `EnergyMeter`: µWh accumulation, idle/active split, null-tick
│   │                                 #   invariants (see Conventions)
│   └── sensors/
│       ├── types.ts                 # `PowerReading`, `PowerSource` contract (incl. `consumeWarning()`,
│       │                             #   optional session `disabled` flag, F5), `DiscoveredSources`
│       ├── discovery.ts             # Discovery: config override → auto-detect; per-class warnings
│       ├── rapl.ts                  # `RaplSource` (CPU): cumulative `energy_uj` delta→W, `BigInt`
│       ├── hwmon.ts                 # `HwmonPowerSource` (GPU, CPU fallback): `powerN_*` files
│       └── tool.ts                  # `ToolPowerSource` (GPU fallback): argv-array spawn, cadence gate
└── test/                            # Unit tests (mocked sensor fixtures; no live hardware)
    ├── fixtures/fake-source.ts      # `FakeSource`: scripted watt/null sequence, `pollCount` counting,
    │                                 #   one-shot warning queue
    ├── discovery.test.ts            # Override short-circuit, RAPL zone selection, multi-chip sum,
    │                                 #   probe guard, tool-fallback order (F2)
    ├── lifecycle.test.ts            # Reload seam (F1): exactly one loop after swap, re-discovery
    │                                 #   order, idempotence
    ├── meter.test.ts                # Integration math, µWh precision, idle/active split,
    │                                 #   null-tick invariants, cost-basis switching
    ├── rapl.test.ts                 # Delta→W, wrap-around, reset-to-small, huge Δt (suspend),
    │                                 #   multi-zone sum, unreadable file
    ├── config.test.ts               # Defaults generation (0600), invalid shapes rejected with
    │                                 #   named reason, invalid on-disk file never clobbered (F4)
    ├── commands.test.ts             # Editor resolution, `/power config` flow: auto-reload,
    │                                 #   file-manager fallback, non-TUI mode
    ├── display.test.ts              # Exact spec footer strings, 48-cell cap, degradation states,
    │                                 #   `trackActiveTurns` gate (F1), error inline (F2)
    └── polling.test.ts              # Polling discipline: disabled sources never polled, one
                                     # poll/source/tick, one-shot warnings, contract-defense (F5)
```

## Conventions & gotchas

- **Reload seam (F1)** — `index.ts` exports `createReloadSeam`/`ReloadSeam`/`ReloadSeamDeps`:
  config swap, conditional re-discovery, loop restart. This makes `/power reload` behavior
  testable without pi (`test/lifecycle.test.ts`): interval change → exactly one loop
  (clear + make); path change → re-discovery with close-after-swap order; price-only →
  meter `cloneOptions` only; degraded heal notice is one-shot; failed re-discovery keeps
  old sources; a stale source is never polled.
- **tick.ts** — surfaces one-shot warnings also on null readings (F2); session-disabled
  sources are skipped; one footer per tick; a contract-violating `poll()` rejection
  degrades the tick, never crashes the loop (F5).
- **config.ts** — first run: defaults written atomically, 0600; strict per-key
  validation (`validateConfig` with named reasons).
- **meter.ts** — µWh accumulation via rectangular rule over monotonic
  `performance.now()`; `cloneOptions()` for reload; null-tick invariants: no accrual,
  clock frozen, never NaN/Infinity.
- **commands.ts** — `/power config` editor resolution: XDG-default → `$VISUAL` →
  `$EDITOR` → `vi`; terminal hand-over via injected `openEditor` hook; file-manager
  fallback; mtime auto-reload on return (an invalid file never blocks the editor —
  fix-broken path); friendly catch-all, no stack traces.
- **discovery.ts** — config override is routed by path: powercap ⇒ RAPL, hwmon ⇒
  hwmon µW, else named warning (F3); auto-detect; probe-once (`probeFile` numeric
  guard); disabled sources never polled; multi-chip hwmon sum (one power file per
  chip); tool availability probed by **execution** (`--version`, 2 s).
- **rapl.ts** — wrap/reset: discard delta, re-anchor, one warning; plausibility bound;
  `FileReadFn` (reused by hwmon).
- **hwmon.ts** — `powerN_*` values are in **µW** (value / 1e6 = W; verified on flixos:
  `power1_cap_max` 245000000 = 245 W); multi-path sum; finite/non-negative guard;
  sanity ceiling.
- **tool.ts** — 5 s timeout, 16 KB cap, cadence gate (1 spawn / 3 ticks), one-shot
  disable on exit≠0/timeout/parse failure; `parseWatts` required (F7); parsers:
  `parseNvidiaSmiPower` (multi-GPU sum; rejects junk/`[N/A]`/empty),
  `parseRocmSmiPower`.
- **display.ts** — `formatStatusReport` is gated: extra metrics only with
  `trackActiveTurns` (F1); a no-sample source inlines its `lastError` (F2); one number
  helper for all outputs (`formatNumber`/`formatWatts`/`formatEnergy`/
  `formatEnergyKwh`/`formatCost`).
- **types.ts** — `PowerSource` contract: `consumeWarning()` for one-shot warnings;
  optional session `disabled` flag (F5).
