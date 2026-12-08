---
type: plan
updated: 2026-12-07
---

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

## Follow-up: /power config opens the system default editor (2026-12-07)

- **Why:** the original `/power config` spawned a *detached* `$EDITOR`
  with `stdio: "ignore"` so it would never steal the terminal — on a real
  desktop that produced an invisible background editor (the user saw
  "opened nano" but no window).
- **Fix:** editor resolution is now **XDG desktop default** (`xdg-mime
  query default text/plain`, fallback `xdg-settings get
  default-text-editor`) → `$VISUAL` → `$EDITOR` → `vi`. The editor is run
  in the foreground through a new injected `openEditor` hook; `index.ts`
  implements it with pi's documented suspend pattern
  (`ctx.ui.custom` → `tui.stop()` → `spawnSync(stdio: "inherit")` →
  `tui.start()` → `requestRender(true)`). If the editor binary cannot be
  launched (ENOENT) — or in non-TUI modes — the config *directory* is
  opened in the desktop file manager (`xdg-open`) instead; a manual-open
  notice is the last resort.
- **Live-verified (2026-12-07):** geany (the XDG default on this host)
  opened on `~/.pi/pi-power-cost/config.json`; killing it restored pi's TUI
  cleanly (footer kept integrating: 0.006 kWh while the editor was open).
- **Tests:** `test/commands.test.ts` added (editor resolution order,
  auto-reload on save, unchanged report, non-zero exit, ENOENT file-manager
  fallback, non-TUI mode). Suite: 60/60 green.
- **Docs:** `architecture.md` §10/§14/§15/§17, `README.md`, `STRUCTURE.md`
  updated to the new behavior.

## Follow-up: config moves into the extension install dir (2026-12-07)

- **What:** config.json no longer lives at `~/.pi/pi-power-cost/`; it now
  sits **inside the extension install directory** — `config.json` next to
  the `.ts` files. `ConfigStore` now takes the directory (required
  constructor arg); `index.ts` computes it as
  `dirname(fileURLToPath(import.meta.url))` and passes it to both
  `ConfigStore` sites. pi canonicalizes (`realpath`) the extension path
  before jiti import, so under the symlink install the file lands in the
  real dir `/Data/ai/pi-powercosts/src/config.json` — visible at
  `~/.pi/agent/extensions/pi-powercosts/config.json`.
- **Migration:** existing `~/.pi/pi-power-cost/config.json` (user's
  `pricePerKwh: 0.333`) **moved** (not copied) to the new location, 0600;
  empty old dir removed. `src/config.json` added to `.gitignore`
  (per-user state, not code).
- **Why not the old location:** user wants the file with the extension,
  no extra top-level folder under `~/.pi/`.
- **Tests:** 60/60 green (tests are path-agnostic via `store.path`).
- **Live:** `/power status` shows `config: /Data/ai/pi-powercosts/src/config.json`,
  tariff 0.33 €/kWh; `/power config` opens geany on the new path; footer live.
- **Docs:** README, STRUCTURE.md, architecture.md §4.1/§8/§15/§18 updated.
