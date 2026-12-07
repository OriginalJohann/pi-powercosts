# Implementation of pi-powercosts extension

Status: done (pending: interactive TUI footer smoke + commit confirmation)

Spec: `resources/architecture.md` (single source of truth). Requirements
trace: `INSTRUCTIONS.md`.

## Subtasks

- [x] Plan file created
- [x] Verify runtime/tooling facts (Node 26 native TS type-stripping →
      `node --test` runs `test/*.test.ts` directly; pi loads `src/index.ts`
      via jiti; explicit `.ts` import specifiers satisfy both loaders)
- [x] `package.json` (root, `"type": "module"`, private, test script)
- [x] `src/sensors/types.ts` — PowerReading, PowerSource, DiscoveredSources
- [x] `src/meter.ts` — EnergyMeter (µWh accumulation, idle/active split,
      last-turn, null-tick invariants §5.3)
- [x] `src/sensors/rapl.ts` — RAPL energy-counter source (wrap-around
      discard + re-anchor, plausibility bound)
- [x] `src/sensors/hwmon.ts` — hwmon powerN source (**µW** units, see
      decisions log)
- [x] `src/sensors/tool.ts` — rocm-smi/nvidia-smi fallback (spawn argv
      array, 5 s timeout, 1 spawn / 3 ticks)
- [x] `src/sensors/discovery.ts` — override → auto-detect, probe-once,
      disabled sources never polled (§6.1)
- [x] `src/config.ts` — ConfigStore (~/.pi/pi-power-cost/config.json,
      atomic write 0600, validation, defaults)
- [x] `src/display.ts` — formatFooter (compact/detailed, 48-char cap,
      §9.2 states), formatStatusReport
- [x] `src/commands.ts` — /power [config|reload|reset|status]
- [x] `src/tick.ts` — one poll-loop tick as pure testable function
      (extracted from index.ts for §13 polling tests)
- [x] `src/index.ts` — factory: events → loop/meter/footer, idempotent
      teardown (§11)
- [x] Tests: `test/fixtures/fake-source.ts`, meter, rapl, config,
      display, polling (§13 table) — **46/46 green**
- [x] Run `node --test test/` — all green
- [x] Live smoke: `pi -e ./src/index.ts -p ...` — extension loads in real
      pi, config auto-generated (0600, documented defaults), clean exit;
      discovery verified against live sysfs (GPU `hwmon/gpu` enabled,
      RAPL warning emitted); live GPU poll returns sane watts (240 W vs
      245 W cap under load)
- [x] Interactive TUI (2026-12-06): installed as
      `~/.pi/agent/extensions/pi-powercosts` → symlink to workspace `src/`.
      Live `pi` in tmux: footer `⚡ 11W (gpu) | 0.000 kWh | 0.000 €` live-
      updating (11 W idle ↔ 244 W under load), coexists with other footer
      slots on the same line; `/power status` full report; `/power reset`
      → "session counters reset"; `/reload` → clean re-init (2 samples / 2 s,
      no orphaned loop)
- [x] Update STRUCTURE.md (src/ + test/ live) + README.md (short usage)
- [ ] Commit + push (after user confirmation)

## Live smoke found & fixed

- **`Date.now()` in `src/commands.ts`** (3×): `/power` and `/power status`
      passed epoch ms into the monotonic domain ⇒ status reported
      `session 499049h`, `last sample 1796578258562 ms ago`. Fixed to
      `performance.now()`; `display.test.ts` status-report test now pins
      duration/age values so this class of bug cannot regress.

## Decisions log

- **µW units (2026-12-06, live-verified):** amdgpu `power1_*` hwmon files
  are in **µW** (10⁻⁶ W), not 100 mW: `power1_cap_max` = 245000000 =
  245 W (matches the known PPT cap). `hwmon.ts` converts value / 1e6.
  `architecture.md` §6.4.2/§6.4.3/§17 and `sensor-discovery-notes.md`
  corrected accordingly.
- **`tickOnce` in its own module (`src/tick.ts`):** the §13 polling
  tests need the loop body without a pi mock; the factory keeps only
  state (in-flight guard, quarantine counts, interval).
- **Spec footer examples kept as tests:** compact `⚡ 245W | 0.042 kWh |
  0.013 €` asserted exactly (kWh 3-decimals in compact, Wh 1-decimal in
  detailed — that distinction is why the detailed spec example shows
  `42.0 Wh` for the same meter).
