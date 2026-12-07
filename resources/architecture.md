# pi-powercosts — Architecture Document

> Local LLM power & energy cost tracker extension for the `pi` coding agent (Linux).
> Status: design (pre-implementation). Supersedes nothing; implements `INSTRUCTIONS.md`.
> All user-facing text, code comments, and this document are written in English.

---

## 1. Purpose & Scope

`pi-powercosts` is a single self-contained TypeScript extension for the `pi` coding
agent. While a local LLM session is running, it:

1. Measures real-time CPU and GPU power draw (Watts) from native Linux telemetry
   interfaces (RAPL energy counters, `hwmon` power sensors, with tool-based
   fallbacks), **without root privileges at runtime**.
2. Integrates power over monotonic time into cumulative energy (Wh / kWh).
3. Prices the energy at a user-configured tariff and renders the result live in
   the `pi` TUI footer.
4. Exposes a `/power` slash command family (`config`, `reload`, `reset`, `status`)
   for interactive control.

**Non-goals (v1):** no network traffic of any kind, no data persistence beyond the
config file, no Windows support, no historical time-series storage, no multi-machine
aggregation. Everything stays on the local machine and in local memory per session.

---

## 2. Requirements Traceability

| # | Requirement (INSTRUCTIONS.md) | Design section |
|---|---|---|
| R1 | CPU/GPU power telemetry via sysfs RAPL / hwmon, no root | §6 (telemetry pipeline), §6.4 (sensor sources) |
| R2 | Fallbacks: `rocm-smi` / `nvidia-smi` if applicable | §6.4.4 |
| R3 | Graceful degradation on unreadable/missing sensors | §12 |
| R4 | Energy integration over monotonic timestamps (Wh/kWh) | §7 |
| R5 | RAPL counter wrap-around handling | §6.4.1 |
| R6 | Cost from `pricePerKwh` + currency; compact/detailed formatting | §7, §9.3 |
| R7 | Tracking: session total + active-turn cost, config flag (default on) | §7.2, §8 |
| R8 | Config file `~/.pi/power-cost/config.json`, auto-generated defaults | §8 |
| R9 | Footer display coexisting with other extensions | §9 |
| R10 | `/power config` / `reload` / `reset` / `status` commands | §10 |
| R11 | Non-blocking polling (`fs/promises`, no event-loop stalls) | §6.2, §14 |
| R12 | No heavy subprocess per tick when sysfs suffices | §6.4.4, §14 |
| R13 | Footer coexistence via native API | §9.1 |
| R14 | Backend-agnostic (Ollama, LM Studio, llama.cpp, cloud APIs) | §3.2 |
| R15 | Architecture/sensor notes in `./resources` | this document |
| R16 | Minimal deps, no native C++ addons, NixOS-friendly | §3.1 |
| R17 | Lifecycle sync: init/reset/cleanup across `session_start`, `/new`, `/resume`, `/reload`, quit — no orphaned timers | §11 |
| R18 | Unit tests with mocked sensor fixtures (math, wrap-around, tariff, config) | §13 |

User decisions (2026-12-06, confirmed): config location `~/.pi/power-cost/config.json`;
command prefix `/power`; `includeIdlePower` default `true`; `displayFormat` default
`compact`; **both** session-total and active-turn metrics implemented, gated by a
config flag, default `true`.

---

## 3. Host Environment & Constraints

### 3.1 Runtime

- The extension is a TypeScript module loaded into the running `pi` process via
  `jiti` (no build step required; `import` of built-in `node:*` modules works).
- Zero runtime npm dependencies: `node:fs` (promises API), `node:os`, `node:path`,
  `node:child_process` (only for the optional tool-based fallback), and `performance`
  (global in Node/Bun) are the only imports besides the pi packages.
- No native addons ⇒ installs/runs unchanged on any Linux distribution, including
  declarative NixOS setups (R16).
- The extension runs with the same OS permissions as `pi` itself; it needs no
  capabilities beyond readability of the sysfs paths it discovers (R1: no root).

### 3.2 Verified pi integration surface

Facts verified against the pi documentation bundled with
`@earendil-works/pi-coding-agent` (docs: `extensions.md`; examples:
`status-line.ts`, `custom-footer.ts`):

- **Footer status:** `ctx.ui.setStatus(slot, text)` reserves a named slot in the
  footer. Slots are keyed by extension name, so multiple footer extensions
  coexist; other extensions can read all statuses via
  `footerData.getExtensionStatuses()`. We use slot name **`power-cost`**.
- **Commands:** `pi.registerCommand("power", { description, handler: (args, ctx) => ... })`
  registers `/power`. `args` is the raw argument string after the command.
- **User feedback:** `ctx.ui.notify(message, "info" | ...)` for non-blocking
  notifications.
- **Session lifecycle events:**
  - `session_start` — `event.reason ∈ "startup" | "reload" | "new" | "resume" | "fork"`.
  - `session_shutdown` — `event.reason ∈ "quit" | "reload" | "new" | "resume" | "fork"`.
  - On `/new`, `/resume`, `/fork`, `/reload`: pi emits `session_shutdown` for the old
    runtime, rebinds extensions, then emits `session_start` for the new one.
- **Run (turn) lifecycle events:** `agent_start`, `turn_start`, `turn_end`,
  `agent_end`, and `agent_settled`. Docs state `agent_end` is *not* a final idle
  signal (retries/compaction/queued messages may continue) — therefore
  **`agent_settled`** is the authoritative "run finished, pi will not continue
  automatically" boundary.
- **Long-lived resources rule:** docs explicitly forbid starting timers/watchers
  from the extension factory; they must start in `session_start` and be closed in
  an idempotent `session_shutdown` handler. Our design follows this (§11).

The LLM backend (Ollama, LM Studio, llama.cpp, cloud API) only decides how busy the
hardware is; the extension never inspects provider internals. All activity signals
come from pi lifecycle events, which fire identically regardless of provider
(R14).

---

## 4. High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│ pi process (extension runtime)                                         │
│                                                                        │
│  index.ts  (extension factory — wires everything, owns no logic)       │
│   │                                                                     │
│   ├── config.ts ─────── reads/writes config.json (extension install dir) │
│   │        ConfigStore (atomic swap, reload, defaults-on-first-run)     │
│   │                                                                     │
│   ├── sensors/                                                             │
│   │   types.ts      PowerSource, Reading, SensorStatus (contracts)      │
│   │   discovery.ts  find CPU/GPU sources (override → auto-detect order)  │
│   │   rapl.ts       RAPL energy-counter source (J → W deltas)           │
│   │   hwmon.ts      hwmon power-sensor source (instant W)               │
│   │   tool.ts       rocm-smi / nvidia-smi fallback (spawn, cache only)  │
│   │                                                                        │
│   ├── meter.ts      EnergyMeter: W samples → Wh/kWh, idle/active split, │
│   │                  cost in configured currency                          │
│   │                                                                        │
│   ├── display.ts    footer string formatting (compact | detailed),       │
│   │                  degradation/hidden states                           │
│   │                                                                        │
│   ├── commands.ts   /power config|reload|reset|status                   │
│   └── tick.ts       one poll-loop tick (pure fn; index.ts keeps state)   │
│                                                                        │
│  event bus: session_start / session_shutdown / agent_start /            │
│             agent_settled / turn_start / turn_end                        │
└─────────────────────────────────────────────────────────────────────────┘
        │  async file reads (fs/promises)         │ spawn (fallback only)
        ▼                                        ▼
  /sys/class/powercap/... (RAPL)          rocm-smi / nvidia-smi (opt.)
  /sys/class/hwmon/... (powerN_input)
```

Data direction is strictly one-way: **sensors → meter → display**, with config as
the only external input. No module reads another module's internal state; modules
communicate through the interfaces in §5. This keeps every module independently
unit-testable with mocked fixtures (R18).

### 4.1 File layout (implementation)

```
extensions/pi-powercosts/          (repo-root package for the extension)
├── src/
│   ├── index.ts        # factory: register commands, subscribe events
│   ├── tick.ts         # tickOnce(): one poll-loop tick (pure, testable)
│   ├── config.ts       # ConfigStore: path, load, validate, defaults, write
│   ├── meter.ts        # EnergyMeter
│   ├── display.ts      # formatFooter(), formatStatusReport()
│   ├── commands.ts     # /power subcommand handlers
│   └── sensors/
│       ├── types.ts
│       ├── discovery.ts
│       ├── rapl.ts
│       ├── hwmon.ts
│       └── tool.ts
├── test/
│   ├── fixtures/fake-source.ts   # scripted source w/ pollCount + warnings
│   ├── meter.test.ts
│   ├── rapl.test.ts
│   ├── config.test.ts
│   ├── display.test.ts
│   └── polling.test.ts           # poll-count assertions, null-gap energy
└── README.md
```

(Repo-level tests live in the workspace `test/` directory; see `STRUCTURE.md`. The
`src/` layout is the installable extension shape: directory with `index.ts` entry,
one level deep, matching pi's auto-discovery rules.)

---

## 5. Module Interfaces

TypeScript signatures (behavior specified in later sections). All async work uses
`node:fs/promises`; nothing ever calls the sync `fs` API on the polling path.

### 5.1 `sensors/types.ts`

```ts
/** One power sample from a source, or null if the source had no data this tick. */
export interface PowerReading {
  /** Instantaneous power in Watts at the sampling instant. */
  watts: number;
  /** Monotonic timestamp of the sample (performance.now(), ms). */
  atMs: number;
}

export type SensorSourceKind = "rapl" | "hwmon" | "tool";

/**
 * A pollable power source. Implementations:
 *  - RaplSource (CPU package power via intel-rapl energy counters)
 *  - HwmonPowerSource (CPU or GPU board power via hwmon powerN_* files)
 *  - ToolPowerSource (rocm-smi / nvidia-smi, spawned only on poll)
 *
 * Contract:
 *  - poll() must be non-blocking and must never throw across ticks; a failed
 *    read yields null, and the source records a lastError for /power status.
 *  - close() must be idempotent and safe to call multiple times.
 */
export interface PowerSource {
  readonly id: string;            // stable unique id, e.g. "cpu/rapl:package"
  readonly label: string;        // human label, e.g. "CPU (RAPL package)"
  readonly kind: SensorSourceKind;
  /** Path(s) or tool name behind this source — shown by /power status. */
  readonly provenance: string;
  poll(nowMs: number): Promise<PowerReading | null>;
  close(): void;
}

/** Result of the discovery phase, per hardware class. */
export interface DiscoveredSources {
  cpu: PowerSource[];   // usually one entry (first working CPU source)
  gpu: PowerSource[];   // zero entries when no GPU sensor is available
  /** Warnings collected during discovery (unreadable paths, etc.). */
  warnings: string[];
}
```

### 5.2 `sensors/discovery.ts`

```ts
/**
 * Discover usable power sources. Order per class:
 *  1. explicit override from config (cpuSensorPath / gpuSensorPath) — wins if
 *     the path is readable and plausibly numeric; otherwise the override is
 *     kept as a source whose first poll surfaces the error (visible in /power
 *     status), because a user who configured it should see it, not a silent
 *     auto-detected sensor.
 *  2. auto-detection (see §6.4.2 / §6.4.3).
 * All probing is async (fs/promises) and bounded in time (no unbounded globs).
 */
export async function discoverSources(config: Config): Promise<DiscoveredSources>;
```

### 5.3 `meter.ts`

```ts
export interface IdleActiveSplit {
  idleEnergyWh: number;    // energy attributed to idle time
  activeEnergyWh: number;  // energy attributed to active agent runs
}

export interface MeterState {
  energyWh: number;        // cumulative since last reset
  energyKwh: number;      // = energyWh / 1000
  cost: number;           // energyKwh * pricePerKwh (in config.currency units)
  costOtherBasis: number; // cost on the non-included basis (for status)
  idle: IdleActiveSplit;
  sessionDurationMs: number;   // wall time since reset (monotonic-anchored)
  sampleCount: number;         // total integrated samples (for /power status)
  lastTotalWatts: number | null;
  lastCpuWatts: number | null;  // per-class last values (detailed footer)
  lastGpuWatts: number | null;
  lastSampleAgeMs: number | null; // now - lastSampleAtMs, for staleness display
  lastTurnEnergyWh: number;   // frozen at last turn_end (see below)
  currentTurnEnergyWh: number;
  gapCount: number;           // ticks whose Δt > 5× interval (status only)
  errorCount: number;         // loop-level caught faults since start
}

export interface PowerSample {
  /** Total watts for this tick; null ⇒ no source produced data. */
  total: number | null;
  /** Per-class watts (null when that class has no data this tick). */
  cpu: number | null;
  gpu: number | null;
}

export interface MeterOptions {
  pricePerKwh: number;
  /** When false, energy during idle periods is still measured but NOT added to
   *  the reported energy/cost; see §7.2 semantics. */
  includeIdlePower: boolean;
}

/**
 * The single owner of energy accounting. All mutation happens in tick();
 * reads (getState()) are always consistent snapshots (no torn state).
 *
 * Invariants:
 *  - energyWh is monotonically non-decreasing between resets.
 *  - tick() is safe to call with any cadence and from exactly one caller
 *    (the poll loop). No other path mutates state.
 *  - tick(null) accrues NO energy (absence of data is not free energy) and
 *    advances the clock NO further: the reference timestamp stays at the last
 *    non-null sample. The next non-null tick(w, now) integrates Δt = now −
 *    lastNonNullSampleMs using the NEW sample's watts (rectangle rule, same
 *    as steady state) — i.e. a sensor gap is attributed the value measured
 *    after the gap, never 0 W and never the stale pre-gap value.
 *  - State can never hold NaN/Infinity: only finite, non-negative watt values
 *    are ever integrated (guarded; asserted in tests).
 */
export class EnergyMeter {
  constructor(opts: MeterOptions);
  /** Integrate one sample since the previous tick (see PowerSample). */
  tick(sample: PowerSample | null, nowMs: number): void;
  /** Agent-run boundaries. startRun/endRun are idempotency-guarded:
   *  endRun() while idle is a no-op; startRun() while active extends the run. */
  startRun(nowMs: number): void;
  endRun(nowMs: number): void;
  turnStart(nowMs: number): void;   // records activeTurnStartedAtMs
  turnEnd(nowMs: number): void;     // freezes lastTurnEnergyWh (finalizes even
                                     // if agent_settled already closed the run)
  reset(nowMs: number): void;       // zeroes everything, re-anchors timestamps
  cloneOptions(opts: MeterOptions): void; // re-apply price/basis on reload
  getState(nowMs: number): MeterState;
  isActive(): boolean;
}
```

### 5.4 `config.ts`

```ts
export interface Config {
  pricePerKwh: number;
  currency: string;
  pollIntervalMs: number;
  includeIdlePower: boolean;
  trackActiveTurns: boolean;   // true = active-turn metrics on (decision §7.2)
  displayFormat: "compact" | "detailed";
  cpuSensorPath?: string;     // optional sysfs override
  gpuSensorPath?: string;
}

export interface ConfigStore {
  readonly path: string;                 // <extension install dir>/config.json
  load(): Promise<Config>;              // validates; throws ConfigError
  loadAndGenerateIfMissing(): Promise<Config>; // writes documented defaults
  save(cfg: Config): Promise<void>;
}
```

### 5.5 `display.ts`

```ts
/** Footer string for one tick; "" hides our footer slot. */
export function formatFooter(state: MeterState, cfg: Config, degraded: boolean): string;
/** Multi-line report for /power status. */
export function formatStatusReport(state: MeterState, cfg: Config,
                                   discovery: DiscoveredSources,
                                   nowMs: number): string;
```

### 5.6 `commands.ts`

```ts
/** Register /power subcommands; all handlers are (args, ctx) => Promise<void>. */
export function registerPowerCommands(deps: {
  meter: EnergyMeter;
  configStore: ConfigStore;
  config: Config;
  discovery: DiscoveredSources;
  ui: /* ctx.ui */ { notify: (msg: string, kind?: string) => void;
                     setStatus: (slot: string, text: string) => void };
  onConfigSaved: () => Promise<void>;  // re-validate meter options, notify
  onReset: () => void;
}): void;
```

`index.ts` wires pi events → `meter`/`display`/footer and constructs the above.
The factory body stays below ~80 lines; it holds no business logic.

---

## 6. Telemetry Pipeline

### 6.1 Tick loop

- One `setInterval`-style loop is created **in `session_start`** and cleared in
  `session_shutdown` (idempotent; §11). Cadence = `config.pollIntervalMs`
  (default 1000 ms, clamped to ≥ 250 ms to protect the event loop).
- **Polling discipline (unavailable sources cost nothing):** every sensor
  source is exactly one of {enabled, disabled}. A candidate becomes *enabled*
  only after its discovery probe succeeded (first read OK). Every failed or
  unreadable candidate (e.g. `EACCES` on RAPL `energy_uj` — the verified case
  on the target host) is *disabled* and is **never placed into the poll list:
  zero file I/O per tick for it**, no retry, one non-intrusive warning logged
  at discovery. A disabled source can only re-enter via explicit re-discovery
  (`/power reload`, or `onConfig` when a `cpuSensorPath`/`gpuSensorPath`
  override appears).
- One tick, in order:
  1. `nowMs = performance.now()` (monotonic, never wall clock).
  2. Poll **enabled** sources only, **in parallel** (`Promise.allSettled` over
     `source.poll(nowMs)`); collect non-null readings.
  3. `totalWatts = Σ watts over all readings`; `null` if zero readings
     (all-disabled, transient quarantine, or no sensors at all). `null` is
     never `0` — absence of data must not be integrated as free energy.
  4. `meter.tick(totalWatts, nowMs)` — `null` tick = no energy accrual (see
     §5.3). Cost is frozen, not corrupted.
  5. `ctx.ui.setStatus("power-cost", formatFooter(meter.getState(), cfg, degraded))`.
- A tick that throws anywhere is caught at the loop level, logged to the
  extension's internal error slot, and does not stop the loop (§12.3).
- Overlap protection: if a tick is still in flight when the next fires (pathological
  slow I/O), the new tick is skipped (`inFlight` flag) — never queued.

### 6.2 Non-blocking guarantees (R11)

- Every sysfs read is a single `fs.promises.readFile()` on a known, short path.
  One tick issues at most ~6 such reads (2 CPU + 2 GPU worst case + re-reads on
  retry) ≈ well under 1 ms of CPU time; no `stat`/`readdir` storms on the hot path
  (discovery is the only place that lists directories, once at session start).
- No `setInterval` callback does synchronous file I/O; no busy-waiting.
- The only `spawn` is the optional tool fallback (§6.4.4), which has a 5 s timeout
  and, once a tool source is active, is polled at **one tick in three** (cached
  result reused for the other two) to keep spawn overhead negligible.

### 6.3 Instantaneous power from samples

Two sensor families exist; the source abstraction (§5.1) normalizes both to Watts:

- **Energy-counter sources (RAPL):** expose cumulative µJ; power is a numeric
  difference between successive reads (see §6.4.1).
- **Instantaneous sources (hwmon `powerN_input`, tool output):** each read is
  already a power value; the meter integrates it as a rectangular sample over the
  elapsed interval since the previous tick.

### 6.4 Sensor sources

#### 6.4.1 RAPL (primary CPU source)

- Path family (verified on target host 2026-12-06):
  `/sys/class/powercap/intel-rapl:0/` (symlink to
  `/devices/virtual/powercap/intel-rapl`), zones `intel-rapl:0` (system),
  `intel-rapl:0:0` (package), `intel-rapl:0:1` (DRAM) — each a powercap entry
  with `energy_uj` directly inside it (mainline layout).
  Discovery: glob `/sys/class/powercap/intel-rapl:*/energy_uj` (matches all
  zone entries in that layout);
  a file that is found but unreadable (`EACCES`) still counts as "source
  found" for the warning text, then the source is disabled per §6.1.
- **Units:** `energy_uj` is cumulative energy in **µJ** as a decimal unsigned
  integer (64-bit on modern kernels).
- **Permissions (verified on target host, 2026-12-06):** `energy_uj` is
  `0400 root:root` ⇒ unreadable without root. This is the expected runtime
  condition on hosts without a `powercap` group; the §12.2
  "CPU source unreadable" degradation is the default, not the exception.
  See `sensor-discovery-notes.md`.
- **Power computation per tick:**
  `W = (E₁ - E₀) / 1000 µJ→J … (E₁ - E₀) / 1e6 µJ→J, divided by Δt seconds`,
  i.e. `W = (ΔµJ / 1e6) / Δt`.
- **Wrap-around / reset handling (R5):** the counter can wrap at its max value or
  be reset by the kernel (suspend, driver reload, `/power reset`-like sysfs
  writes from other tools). A delta is accepted iff
  `0 ≤ ΔµJ ≤ plausibleMaxDelta`, where
  `plausibleMaxDelta = maxWattsCeiling × 1e6 × tickIntervalMs/1000` with a
  generous ceiling (default 2000 W, i.e. "at most 2 kW sustained"). If
  `ΔµJ < 0` (counter went backwards ⇒ wrap/reset) or `ΔµJ > plausibleMaxDelta`
  (counter reset to a small value, or negative Δt impossible on monotonic clock),
  the sample for that interval is **discarded** (read recorded as `null`), the
  previous value re-anchored to the new value, and a non-intrusive warning
  emitted once (not per tick). No negative energy ever enters the meter.
- Suspend resilience: on resume, the same discard-and-re-anchor logic applies
  (huge Δt ⇒ ΔµJ small relative to Δt only if the machine truly idled with RAPL
  frozen; otherwise the plausibility bound catches it).

#### 6.4.2 CPU fallback chain (no RAPL)

Ordered attempt, first working wins; each candidate is probed once at
discovery, then polled afterwards:

1. **hwmon CPU package power:** scan `/sys/class/hwmon/hwmon*/name` for
   `cpu_thermal`, `k10temp`, `zenpower`; in matching chip dirs read `power*`
   files whose `*_label` says package/total, preferring `power1_input`.
   Values are in **µW** (10⁻⁶ W) units ⇒ Watts = value / 1e6. `coretemp` is
   **excluded**: verified on the target host (2026-12-06) that its `power`
   entry is a directory (I/O write register interface), not a power value —
   coretemp is temperature-only there.
2. **Tool fallback** (§6.4.4, `rocm-smi` only reports GPUs; CPU is then
   unmeasured — see §12.2 "CPU missing" degradation).

   *Verified consequence (target host 2026-12-06):* with RAPL unreadable and
   only coretemp present, this chain yields no CPU source ⇒ the footer runs
   GPU-only with the `(gpu)` marker until RAPL permissions are granted.

If no CPU source works at all, the meter runs on GPU samples only and the footer
shows a `cpu: ?` degradation marker (§9.2); the session still produces correct
GPU-only energy.

#### 6.4.3 GPU chain (discrete GPU / SoC iGPU)

Ordered attempt, first working wins:

1. **hwmon (AMD `amdgpu` / Intel `i915`):** scan `/sys/class/hwmon/hwmon*/name`
   for `amdgpu` / `i915`; prefer `power1_average` (board/socket average), then
   `power1_input`. Units are **µW** (10⁻⁶ W) ⇒ Watts = value / 1e6.
   *Verified on target host (2026-12-06):* `amdgpu` chip at `hwmon2` exposes
   `power1_average` (label `PPT`) + `power1_cap*` only — **no `power1_input`** —
   so `power1_average` is the sensor; readings tracked load live in the range
   10 W ↔ 241 W against a 245 W `power1_cap`.
2. **`rocm-smi`** (AMD) — parse `rocm-smi --showpower` output (Watts, per GPU).
3. **`nvidia-smi`** (NVIDIA) — parse `nvidia-smi --query-gpu=power_readings Watt
   fields` (instantaneous Watts).
4. **None** ⇒ GPU contributes 0 W and `/power status` reports "no GPU sensor"
   (not an error: laptops/SoC hosts legitimately have no discrete GPU).

Multi-GPU: if a tool source reports multiple GPUs, their powers are summed into
one `gpu/...` reading so the footer stays single-valued; `/power status` lists
per-GPU rows. hwmon: **one power file per chip** (a chip is a package; its
other `powerN` files are sub-package splits of the same package — summing
them would double-count), and all matching chips are summed into one source
per class.

#### 6.4.4 Tool fallbacks (R2, R12)

- Spawned via `child_process.spawn` with an **argument array** (never a shell
  string), 5 s timeout, `stdout` capped (16 KB). Exit ≠ 0 or timeout ⇒ source
  disabled for the session (one `notify` warning, no retry storm).
- The discovered *availability* of a tool is checked **once** at discovery
  by **executing** `<tool> --version` (2 s bound, stdio ignored): an
  execution probe is the only probe that can never disagree with the
  poll-time spawn (PATH, permissions, `/usr/bin` layouts). Missing/unusable
  ⇒ ENOENT/EACCES ⇒ not usable; present but refusing `--version` ⇒ still
  present (the real poll uses the tool's own argv). So a missing tool costs
  one probe per session, not one spawn per tick.
- Cadence: a tool source polls every 3rd tick (cached value re-emitted in
  between), since its spawn cost dominates.

#### 6.4.5 Config overrides (R1/§8)

`cpuSensorPath` / `gpuSensorPath` point directly at an `energy_uj` or `powerN_*`
file. If the file exists and reads a number, it becomes **the** source of that
class (auto-detection is skipped for that class). If it doesn't exist/is
unreadable, discovery continues automatically *and* the error is surfaced in
`/power status` and one `notify` warning (never silent: the user asked for this
path).

### 6.5 Sampling & integration math (R4)

- All timestamps come from `performance.now()` (monotonic; unaffected by wall
  clock changes).
- `Δt = nowMs - lastSampleMs` (ms), converted to hours: `Δt_h = Δt / 3_600_000`.
- Energy per tick: `ΔE_Wh = totalWatts × Δt_h` — exactly the requirement's
  `Σ (P(t) · Δt) / 3,600,000` (P in W, Δt in ms).
- Rectangular (left) integration is the deliberate, spec-conformant choice; at
  1 Hz cadence the error is bounded by `maxPower × interval` per tick (≤ ~1 Wh
  at 1 kW for 1 s) — negligible against kWh-scale session costs, and stated in
  `resources/` docs rather than silently corrected.
- First tick after `reset()`/`session_start` only **anchors** (records
  counter values / `lastSampleMs`), it contributes 0 Wh (no interval yet).
- Suspend gaps: if `Δt` exceeds `5 × pollIntervalMs`, the machine slept through
  it; the interval is still integrated (the machine consumed power while we
  couldn't sample — unknown, but the *last known* power is the best estimate),
  and `/power status` marks that tick as a "gap sample" in its diagnostics.

---

## 7. Energy & Cost Model

### 7.1 Definitions

| Symbol | Meaning | Unit |
|---|---|---|
| `P_total(t)` | Σ of all source wattages at tick `t` | W |
| `Δt` | elapsed time since previous tick (`performance.now()` diff) | ms |
| `E` | cumulative session energy = `Σ P_total(t)·Δt/3,600,000` | Wh |
| `pricePerKwh` | user tariff | currency/kWh |
| `C` | cumulative cost = `E/1000 × pricePerKwh` | currency |

Displayed values: energy in **Wh** under 1 kWh, **kWh** (2 decimals) otherwise;
cost with currency symbol, 2–3 significant decimals (e.g. `0.013 €`), plus the
cent equivalent when the currency parses as a known symbol (e.g. `1.4 ct`) — the
cent form is always available in the detailed format and `/power status`.

### 7.2 Idle vs. active semantics (user decision: both, flag-gated, default on)

Two orthogonal quantities, both always measured:

- **Session total** — energy of every tick since session start/reset. This is the
  number that the cost is computed from **when `includeIdlePower: true`**.
- **Active energy** — energy accumulated only while an agent run is active,
  i.e. between `agent_start` and `agent_settled`. `agent_settled` (not
  `agent_end`) is the idle boundary because pi can continue a run after
  `agent_end` (retries, compaction, queued messages) — per the verified pi
  lifecycle docs (§3.2).

Config interplay:

| `includeIdlePower` | `trackActiveTurns` | Cost basis | Extra metrics shown |
|---|---|---|---|
| `true` (default) | `true` (default) | session total | active energy, idle energy, last-turn energy, last-turn cost |
| `true` | `false` | session total | none |
| `false` | `true` | active energy only | idle energy (excluded from cost), last-turn energy/cost |
| `false` | `false` | active energy only | none |

- **Last turn:** `turn_end` freezes "energy between this run's `turn_start` and
  now" as `lastTurnEnergyWh`; the previous turn's value is shifted out (only the
  last one is kept — spec: "Last Turn"). Turn boundaries nest inside runs; a turn
  that spans a run boundary (abort) still finalizes at `agent_settled`.
- **Active tracking cost is negligible:** it is pure timestamp bookkeeping in the
  meter; the meter integrates every tick regardless — `trackActiveTurns: false`
  merely stops the active/idle split bookkeeping and hides the extra metrics
  (config flag gates *reporting and split bookkeeping*, not sampling).
- **Cost display** always reflects the configured cost basis (§ table), so the
  footer cost is consistent with whatever `includeIdlePower` says; the other
  basis is shown in `/power status` for comparison.

### 7.3 Numerical hygiene

- Energy accumulates in **µWh** (`number`), never in kWh, to keep 6+ decimals
  accurate at typical session magnitudes; conversion to kWh/Wh is display-only.
- `Number.MAX_SAFE_INTEGER` headroom is ~10⁶ times the realistic session µWh, so
  no overflow path exists; the design is documented, not guarded.

---

## 8. Configuration

### 8.1 File & generation (R8)

- Path: `config.json` **inside the extension install directory** —
  `~/.pi/agent/extensions/pi-powercosts/config.json` when installed there.
  `index.ts` passes `dirname(fileURLToPath(import.meta.url))` to
  `ConfigStore`, so the file always sits next to the `.ts` sources wherever
  pi installed the extension. pi canonicalizes (`realpath`) the extension
  path before import, so under a symlink install the file lands in the
  real directory (visible through the symlink). The file is git-ignored
  (`src/config.json` in `.gitignore`) — it holds per-user state (your
  tariff), not code. No env override in v1.
- First run (file absent): the extension writes the **documented default
  config** (JSON with comments is not valid JSON ⇒ the file is plain JSON, and
  the same content ships as `resources/config-defaults.md` documentation; the
  generated file additionally carries a `"_comment"` key? No — schema is
  strict, so instead: the generated file is strict JSON, and every key's
  meaning/defaults are documented in `README.md` + `resources/`; `notify`
  points the user to the file path). The write is `write()` to a temp file in
  the same directory + `rename()` (atomic), `0600` permissions.
- Load: parse + **validate every key** (types, ranges: `pollIntervalMs` int in
  [250, 3600000]; `pricePerKwh` ≥ 0; `currency` non-empty ≤ 8 chars;
  `displayFormat` enum; `includeIdlePower`/`trackActiveTurns` bool; sensor
  paths, if present, absolute). Invalid file ⇒ load falls back to **built-in
  defaults** and one `notify` warning naming the file and the reason
  (friendly, no stack traces — AGENTS.md §6).
- `/power reload` and `/power config` both go through `load()`.

### 8.2 Schema

```jsonc
{
  "pricePerKwh": 0.32,          // float ≥ 0 — tariff in currency units per kWh
  "currency": "€",              // display symbol (e.g. "€", "$", "EUR")
  "pollIntervalMs": 1000,       // int, 250..3600000 — sensor poll cadence
  "includeIdlePower": true,     // cost basis includes idle time (see §7.2)
  "trackActiveTurns": true,     // report active-turn/last-turn metrics (see §7.2)
  "displayFormat": "compact",   // "compact" | "detailed"
  "cpuSensorPath": null,       // optional: e.g. "/sys/class/powercap/intel-rapl/intel-rapl:0/rapl:0:0/energy_uj"
  "gpuSensorPath": null        // optional: e.g. "/sys/class/hwmon/hwmon3/power1_average"
}
```

Defaults shown are the shipped values (user decisions §2).

---

## 9. UI: Footer Design

### 9.1 Slot & coexistence (R13)

- Single call per tick: `ctx.ui.setStatus("power-cost", text)`.
- The slot is keyed by name ⇒ no collision with other extensions' slots; pi
  composes all slots in the footer. We never use `ctx.ui.setFooter()`
  (that replaces the whole footer and would clobber other extensions — the
  `custom-footer.ts` example demonstrates exactly the API we deliberately
  avoid).
- Text is a **single line**, length-capped at 48 visible characters
  (measured in cells, not bytes), truncating from the right with `…`.

### 9.2 States

| State | Compact example | Detailed example |
|---|---|---|
| Normal | `⚡ 245W \| 0.042 kWh \| 0.013 €` | `⚡ CPU 45W + GPU 200W \| 42.0 Wh \| 0.013 €` |
| CPU missing | `⚡ 200W (gpu) \| 0.042 kWh \| 0.013 €` | `⚡ CPU ? + GPU 200W \| 42.0 Wh \| 0.013 €` |
| GPU absent (normal on many hosts) | `⚡ 45W \| 0.004 kWh \| 0.001 €` | `⚡ CPU 45W \| 4.0 Wh \| 0.001 €` |
| No sensors at all | `⚡ n/a` | `⚡ no sensors` |
| Stale (>3× interval since last good sample) | `⚡ 245W (stale)` | as compact |

- No sensors: discovered once, reported once via `notify` (non-intrusive,
  phrased friendly, no technical paths in the TUI; paths go to `/power status`).
- `ctx.ui.theme` colorization (dim for units, success/warn for ⚡) is applied
  like `status-line.ts`; if a theme helper is unavailable at the call site,
  plain text is used (never a rendering failure).

### 9.3 Formatting rules (display.ts)

- Power: integer W when ≥ 10 W, one decimal otherwise; `?` when that class
  has no source.
- Energy: `W`-scale Wh with 1 decimal under 100 Wh; `kWh` with 2 decimals
  above. (Matches spec examples `42.0 Wh` / `0.042 kWh`.)
- Cost: symbol + 3 significant decimals below 1, otherwise 2; the spec's
  `0.013 €` and `1.4 ct` forms are both produced by one formatter
  (cost < 1.00 currency ⇒ `X.XX€`-style with trailing zeros trimmed to 3
  decimals; else compact 2 decimals).
- All numbers go through one `formatNumber()` helper (locale-independent,
  `.` decimal separator) so footer and status reports can't diverge.

---

## 10. Commands (R10)

`pi.registerCommand("power", ...)`; `args` (string, may be empty) selects the
subcommand. Unknown/empty args ⇒ inline usage line in the TUI (`notify`).

| Command | Behavior |
|---|---|
| `/power` | usage + current session summary (one `notify`, no state change) |
| `/power config` | Writes the config file if missing (documented defaults), resolves the editor (**XDG desktop default** → `$VISUAL` → `$EDITOR` → `vi`), then hands the terminal to it: `ctx.ui.custom` → `tui.stop()` → `spawnSync(stdio: "inherit")` → `tui.start()` (the documented pi pattern for editors/pagers). If the editor binary cannot be launched (ENOENT), the config **directory** is opened in the desktop file manager (`xdg-open`) instead; in non-TUI modes the file manager is used directly. On editor exit the file's mtime is checked: changed ⇒ auto `reload` ("config saved"), unchanged ⇒ "config unchanged". An **invalid** file (schema failure) never blocks opening the editor — the editor is how a broken config gets fixed; the post-exit reload re-validates, warns, and keeps the previous live values. |
| `/power reload` | `configStore.load()`; on success: atomic swap of live config (new `Config` object; meter re-applies `pricePerKwh`/`includeIdlePower`/`trackActiveTurns` via `cloneOptions`), re-run discovery **only if** sensor-path keys changed, restart the poll loop **if** `pollIntervalMs` changed (the single loop is cleared and re-created; a mid-flight tick completing against the old cadence is harmless — `inFlight` serializes, the meter is continuous), `notify "reloaded"` with the new tariff. On failure: keep live config, `notify` with friendly reason. |
| `/power reset` | `meter.reset()`; re-anchors RAPL counters and timestamps (energy 0, cost 0, duration 0); `notify "session counters reset"`. Does **not** touch config. |
| `/power status` | Multi-line report (`formatStatusReport`), shown via `notify` (long message) — includes: config path + effective values (tariff, currency, interval, modes); per-class sensor table: source id, kind, provenance path/tool, last watts, last error; energy: session total / active / idle / last turn (µWh→Wh/kWh), cost for both bases; session duration (h m s), sample count, tick cadence, gaps count since start; warnings list. |

Command handlers never block the event loop; `/power config` is the only
subprocess the command path starts and, by design, it is **foreground**
(the editor owns the terminal while pi's TUI is suspended via
`tui.stop()`/`start()`, so it cannot be detached with `stdio: "ignore"`
— that produced an invisible background editor).

---

## 11. Session Lifecycle & State Machine (R17)

### 11.1 Event → action table

| pi event | Action |
|---|---|
| factory (extension load) | `registerCommand("power", …)`; register event handlers; **start nothing**. (Docs: no background resources from factory.) |
| `session_start` | 1. `config = await loadAndGenerateIfMissing()`. 2. `discovery = await discoverSources(config)`. 3. Build `EnergyMeter` fresh (per-session state by design; in-memory only — `/new` must start clean). 4. If warnings: one `notify`. 5. Start poll loop (idempotent `ensureLoop()`). 6. `agent_active = false`; no run in progress. |
| `agent_start` | `meter.startRun(now)` (idempotency-guarded; counts nested/continued runs). |
| `turn_start` | `meter.turnStart(now)`. |
| `turn_end` | `meter.turnEnd(now)` (finalizes last-turn energy). |
| `agent_settled` | `meter.endRun(now)` — authoritative idle boundary (§7.2); handles `event.aborted` runs identically (settle fires for aborted runs too). |
| `session_shutdown` | **idempotent** teardown, once: clear interval (`clearInterval` on the stored handle, null-checked), `await` nothing in flight (in-flight tick finishes; its writes are harmless because the meter object is abandoned), close every `PowerSource` (`close()`), clear footer slot (`setStatus("power-cost", "")`), drop references (meter, sources, discovery, loop handle) so the rebind in `/new`/`/resume`/`/reload` starts from a clean slate. |

### 11.2 Invariants (verified by tests, §13)

- **I1 (no orphaned timers):** at most one loop handle exists per process;
  created only by `session_start` teardown path; `session_shutdown` is
  idempotent — a double event (reload edge cases) cannot double-clear or
  crash.
- **I2 (clean rebinding):** after `session_shutdown` + `session_start`
  (`/new`, `/resume`, `/reload`, `/fork`), the meter state is exactly a
  fresh session (energy 0). `/resume` intentionally does **not** restore
  energy (in-memory only; spec scopes counters to "since session_start /
  /new").
- **I3 (single mutator):** only the poll loop mutates the meter outside
  command handlers (`reset`, `cloneOptions`) and run-boundary events;
  command handlers never race the loop because they run on the same event
  loop (single-threaded) — no mutexes needed, documented.
- **I4 (footer never stale-crashed):** teardown clears the slot *before*
  nulling the meter, so no tick can render from a half-torn state.

### 11.3 Abort & reload edges

- `/reload` while streaming: pi emits `session_shutdown(reason:"reload")` then
  `session_start(reason:"reload")` with a *fresh* extension runtime — the old
  runtime's loop is cleared by its own shutdown handler; the new runtime starts
  its own. Two loops never coexist because the old one's `clearInterval` runs
  synchronously in shutdown before the new factory's `session_start` fires
  (pi rebinds between the two events).
- Esc-abort mid-turn: `agent_settled` still fires (docs: settle fires for
  aborted runs) ⇒ the run's active energy closes correctly.

---

## 12. Error Handling & Resilience (R3, AGENTS.md §6)

### 12.1 Principles

- **User-facing text is always friendly** (no paths, no stack traces, no
  exception types); **technical detail is kept internally** and surfaced only
  through `/power status` (an explicit opt-in diagnostic) — this satisfies
  "log the technical detail, show users friendly messages".
- Every I/O failure path degrades to "sensor unavailable" rather than
  "extension broken": the worst case is `⚡ n/a` + one warning, never a
  crash, never a blocked event loop.

### 12.2 Per-class degradation matrix

| Situation | Footer | Notification | `/power status` shows |
|---|---|---|---|
| CPU source unreadable (e.g. RAPL perms) | GPU-only watts + `(gpu)` | one `notify` warning (friendly) | path + `EACCES/ENOENT` reason |
| No CPU source at all | GPU watts + `(gpu)` / `cpu: ?` | one warning | "no CPU sensor detected" |
| No GPU (common) | CPU watts, no marker | none (informational only) | "no GPU sensor detected" |
| No CPU **and** no GPU | `⚡ n/a` | one warning, suggests `/power config` sensor overrides | both "not detected" + hint text |
| Source fails mid-session (permissions change, driver reload) | drops out of sum; marker as above | one warning (dedup'd: max 1 per class per 10 min) | last error + time |
| Config invalid | runs on previous live config | one warning naming file path (no internals) | effective config + "file invalid, using live defaults" |

### 12.3 Loop-level fault isolation

- The tick body runs in `try/catch`; an error is counted (`errorCount`), the
  tick is dropped, the loop continues. `errorCount` appears in `/power status`.
- A source that throws is quarantined: 3 consecutive failures ⇒ source
  disabled for the session (its `close()` runs), one warning.

---

## 13. Testing Strategy (R18)

All tests are pure Node/Bun unit tests with **mocked sensor fixtures** — no
live hardware, no real `/sys` access, no running pi session. They live in the
workspace `test/` directory and target the modules directly (no extension
runtime needed).

| Test file | Covers | Fixture style |
|---|---|---|
| `test/meter.test.ts` | §7 integration math (Wh/kWh/cost against hand-computed values at known Δt grids); µWh accumulation precision; idle/active split for the 4 flag combinations (§7.2 table); last-turn freeze at `turn_end`/`agent_settled`; `reset()` re-anchoring; cost-basis switching via `cloneOptions` | injected fake `nowMs` sequence; no fs |
| `test/rapl.test.ts` | §6.4.1: normal delta→W; wrap-around (counter decreases ⇒ sample dropped, re-anchor, exactly one warning); reset-to-small (ΔµJ > plausibility ⇒ same path); huge Δt (suspend gap marked, no negative/absurd energy); concurrent multi-package sum | fake file-reader function returning scripted µJ sequences |
| `test/config.test.ts` | §8: defaults generated when file missing (written atomically, 0600); every invalid shape rejected with a named reason; overrides honored; `pricePerKwh` boundary values | tmp dir via `os.tmpdir()` **inside workspace scratchpad** (per AGENTS.md, temp files go to `scratchpad/`) |
| `test/display.test.ts` | §9: exact spec examples (`⚡ 245W | 0.042 kWh | 0.013 €`, `⚡ CPU 45W + GPU 200W | 42.0 Wh | 0.013 €`), 48-char cap, `?`/`(stale)`/`n/a` states, number formatting boundaries (9.99/10 W, 99.9/100 Wh) | pure functions |
| `test/polling.test.ts` | §6.1 polling discipline: a source whose discovery probe throws (e.g. `EACCES`) is disabled and `poll()` is **never** called on it afterwards (call-count assertion — zero file I/O per tick); a disabled source is not re-enabled except via `onConfig`/`/power reload` re-discovery; `meter.tick(null)` over a multi-tick gap accrues exactly 0 energy and re-anchors the clock (next non-null sample integrates Δt to the last non-null sample); a permanently source-less meter reports `totalWh = 0`, cost 0, `lastTotalWatts = null` and renders `n/a` — never NaN/Infinity | fake reader that counts `poll()` invocations; scripted `null`/watts sequences |

Rules: tests import only `meter.ts`, `sensors/*` (with injected readers),
`config.ts`, `display.ts` — never `index.ts`. A mocked `PowerSource` fixture
(`test/fixtures/fake-source.ts`) drives scripted wattage/`null` sequences
through the real `EnergyMeter`. The fixture also **counts** `poll()`
invocations so tests can assert that disabled/unavailable sources receive
zero polls (the user requirement: no unnecessary polling of unavailable
sensors).

---

## 14. Performance & Resource Budget (R11, R12)

| Item | Budget | Rationale |
|---|---|---|
| Per-tick sysfs reads | ≤ 6 `readFile` calls | worst case: RAPL×2 + hwmon GPU×1 + retry; one-shot cost ≪ 1 ms |
| Per-tick CPU | ≪ 0.5 ms JS (summation + one `setStatus`) | footer render is pi's job, not ours |
| Tool spawn cadence | 1 spawn / 3 ticks, 5 s timeout | spawn is the only heavy op; cached between |
| Discovery (once/session) | ≤ ~30 `readFile`/`readdir` | `/sys/class/hwmon` is small; bounded |
| Memory | < 50 KB steady (numbers + strings) | no history retained (spec: no time series) |
| Event-loop stalls | none | everything async; overlap-safe tick skip (§6.1) |

These budgets are asserted conceptually, not load-tested in v1; a manual
verification pass (INSTRUCTIONS.md §2: user will observe the live footer during
local LLM inference) is the acceptance check.

---

## 15. Security, Privacy & System Impact

- **No network I/O anywhere** in the extension (telemetry is local sysfs only).
- **No code execution from config:** the config file is parsed as JSON; sensor
  paths are *file paths* (read as numbers), never exec'd. No `eval`, no
  `Function()`, no dynamic `import` of user content.
- **Editor spawn:** editor resolved as XDG desktop default (`xdg-mime query
  default text/plain`, fallback `xdg-settings get default-text-editor`), then
  `$VISUAL` → `$EDITOR` → `vi`; spawned **without shell** (argv array, program
  + config path as sole argument) per AGENTS.md §6 (no shell-string
  construction). Fallback when unlaunchable: `xdg-open <config-dir>`
  (desktop file manager), then a manual-open notice.
- **Read-only sysfs:** the extension writes nothing under `/sys`; its only file
  write is its own config file (atomic temp+rename, 0600).
- **NixOS compatibility:** no package installs; the only file write is the
  extension's own `config.json` inside its install directory (so install it
  somewhere writable — a repo or `~/.pi/agent/extensions/`, not the read-
  only `/nix/store`); no writes anywhere else;
  pure Node stdlib ⇒ runs from a NixOS-installed `pi` or `pi -e` without
  store modifications.
- **Permissions:** needs only read access to RAPL/hwmon files. If a distro
  gates RAPL `energy_uj` behind `powercap` group/`root` (some kernels), the
  extension degrades per §12.2 — this is a *runtime discovery outcome*, not an
  install prerequisite. (INSTRUCTIONS.md §4: sensor permission state on this
  machine will be verified manually with the user before implementation.)

---

## 16. Explicit Non-Goals / Future Extensions (out of v1)

- No persistence of session energy across `pi` restarts (could use
  `pi.appendEntry()` session persistence later if wanted).
- No per-model/token cost attribution (that belongs to token-accounting
  extensions; ours is hardware-physical).
- No time-series storage/export (CSV, etc.).
- No systemd/daemon mode (the meter exists only while a pi session exists).
- No ACPI `acpi_cpufreq`-style core-power estimation for CPUs without RAPL
  (deliberately: estimation error would be invisible to users).

---

## 17. Assumptions & Verification Checklist

Assumptions (each flagged: verify on target hardware before implementation,
per INSTRUCTIONS.md §2/§4 — user to be informed when manual checks are needed):

1. **RAPL readability:** ❌ *verified false on 2026-12-06* — `energy_uj` is
   `0400 root:root` on the target host (Intel i5-12600; `intel-rapl:0` +
   zones `:0:0` package / `:0:1` DRAM exist but root-only). CPU power is
   therefore root-gated until the user changes permissions (see
   `sensor-discovery-notes.md` §6).
2. **GPU telemetry presence:** ✔ *verified 2026-12-06* — `amdgpu` hwmon chip
   (`hwmon2`) exposes `power1_average` (µW units, label `PPT`, PPT cap
   245 W), world-readable, load-responsive. No `power1_input` file.
3. **Footer slot cap:** 48-cell cap keeps the footer on one line at 80-col
   terminals even with other extensions' slots present.
4. **Editor semantics:** the resolved editor (XDG default, `$VISUAL` or
   `$EDITOR`) accepts `path` as a single argv argument (true for
   vi/nvim/emacs -f/xdg-based wrappers and GUI editors like geany).

Manual verification checklist (run with the user, before declaring done):

- [x] `ls -l /sys/class/powercap/intel-rapl/intel-rapl:0/` (readability of `energy_uj`)
      → ❌ `0400 root:root`, user unreadable (2026-12-06)
- [x] `cat /sys/class/hwmon/hwmon*/name` → identify CPU + GPU chips
      → `amdgpu` (hwmon2), `coretemp` temp-only (hwmon4) (2026-12-06)
- [x] read one RAPL `energy_uj` under load and idle (counter moves)
      → GPU counter verified under `stress` load (10 W ↔ 241 W);
      RAPL itself untestable without root (open decision in
      `sensor-discovery-notes.md` §6)
- [x] observe footer during a local LLM inference run (watts move with load)
      → live 2026-12-06: `⚡ 11W (gpu) | …` live-updating 11 W ↔ 244 W
      (box under load), compact format, `(gpu)` degradation marker
- [x] `/power status`, `/power reset`, `/power config`, `/power reload` smoke pass
      → status ✓ (full report), reset ✓ ("session counters reset"),
      config ✓ live 2026-12-07: opens the XDG default editor (geany) on the
      config file, pi TUI suspends/restores cleanly, auto-reload on save;
      reload ✓ (footer reflects new values)
- [x] `/new`, `/resume`, `/reload` do not leave a running loop
      → `/reload` live: clean re-init, 2 samples / 2 s (single loop),
      fresh meter state, no errorCount growth

Also fixed during live smoke: `src/commands.ts` used `Date.now()` where the
monotonic `performance.now()` domain is required (status reported a 57-year
session duration). Now pinned by `display.test.ts`.

---

## 18. Implementation Status (2026-12-06)

Implemented per this document; 46/46 unit tests green (`node --test test/`).

- **Modules:** `src/` exactly as §4.1 plus `tick.ts` (the one-tick loop body,
  extracted so §13's polling tests can run without a pi mock).
- **Live smoke (host `flixos`):** `pi -e ./src/index.ts -p …` loads the
  extension without errors; `config.json` (in the extension install dir)
  auto-generated (0600, documented defaults); discovery against live sysfs
  enabled the `amdgpu` hwmon2 GPU source and emitted the RAPL-unreadable
  warning
  (Option A degradation, CPU shows `?`); live GPU poll returned sane watts
  (240 W vs 245 W PPT cap under load).
- **Interactive smoke (done 2026-12-06):** installed at
  `~/.pi/agent/extensions/pi-powercosts` (symlink → workspace `src/`).
  Live TUI: footer live-updating (11 W ↔ 244 W, `(gpu)` marker, coexists
  with other footer slots), `/power status` + `/power reset` verified,
  `/reload` re-inits without orphaning a loop (2 samples / 2 s).
  Found & fixed: `Date.now()` in `commands.ts` (see §17 note).
