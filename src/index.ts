/**
 * pi-powercosts — extension entry (factory).
 *
 * Wires pi lifecycle events to the sensor → meter → display pipeline
 * (architecture §11). Owns NO business logic: all behavior lives in the
 * modules. Per the pi docs, long-lived resources (the poll loop) start in
 * `session_start` and are torn down idempotently in `session_shutdown`.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { ConfigStore, DEFAULT_CONFIG, type Config } from "./config.ts";
import { EnergyMeter } from "./meter.ts";
import { discoverSources, type DiscoveredSources } from "./sensors/discovery.ts";
import type { PowerSource } from "./sensors/types.ts";
import { tickOnce } from "./tick.ts";
import { createPowerCommand } from "./commands.ts";

/**
 * The extension's own install directory: wherever pi loaded this module
 * from (auto-discovered dir, `pi -e`, or a copy). pi canonicalizes the
 * extension path before import, so import.meta.url is the real location
 * and the config file always sits next to the .ts sources.
 */
const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));

const FOOTER_SLOT = "power-cost";

/** Minimal structural view of the ctx pi passes to handlers (§3.2). */
interface TuiLike {
  stop: () => void;
  start: () => void;
  requestRender: (force?: boolean) => void;
}
interface Ui {
  notify: (msg: string, kind?: string) => void;
  setStatus: (slot: string, text: string) => void;
  custom: <T>(
    factory: (
      tui: TuiLike,
      theme: unknown,
      keybindings: unknown,
      done: (result: T) => void,
    ) => object,
  ) => Promise<T>;
}
interface CtxLike {
  ui: Ui;
  mode: string;
}

/**
 * Reload seam (architecture §10): the ONLY place a (re)loaded Config is
 * applied to a live session — meter options, sensor overrides
 * (re-discovery), poll interval (loop restart). `index.ts` wires it once
 * per session_start with the real discovery / fresh meter / real timers
 * and hands `apply` to the /power command's `onConfigLoaded`; tests wire
 * fakes so every reload behavior is unit-testable without a pi session.
 *
 * Mechanics:
 *  - config swap is first (the meter options apply to the NEW config);
 *  - re-discovery ONLY when a sensor-path key changed (§10: "re-run
 *    discovery only if sensor-path keys changed"). Old sources are closed
 *    AFTER the new ones are installed — never before (no source-less gap);
 *  - if `discover` rejects, `discovery` is untouched (we only swap after
 *    the await) and the error propagates to the caller, whose existing
 *    catch notifies "config reload failed" — never a source-less reload;
 *  - interval change ⇒ exactly one clear + one make: the `inFlight`
 *    guard already serializes ticks, so an in-flight tick from the old
 *    loop finishes harmlessly against the current refs (≤ one extra
 *    footer render);
 *  - a re-discovery can HEAL a degraded session (0 → ≥1 sources): exactly
 *    one "tracking started" notice, never again (same one-shot discipline
 *    as the startup "no sensors" notice); still-nothing ⇒ no new noise
 *    (the startup notice already said it).
 */
export interface ReloadSeam {
  apply(cfg: Config): Promise<void>;
  /** The per-session meter the seam applies config to (never changes). */
  readonly meter: EnergyMeter;
  /** Live config (the applied one; §10: reload replaces it atomically). */
  readonly config: Config;
  /** Live discovery result (installed sources + its warnings). */
  readonly discovery: DiscoveredSources;
  /** Observable for tests: ids of the currently installed sources. */
  readonly sourceIds: string[];
  /** Observable for tests: the live loop interval in ms; null = no loop. */
  readonly loopIntervalMs: number | null;
}

export interface ReloadSeamDeps {
  initial: Config;
  discover: (cfg: Config) => Promise<DiscoveredSources>;
  meter: EnergyMeter;
  /** Real wiring: unref'd setInterval, returns the interval actually used. */
  makeLoop: (intervalMs: number) => number;
  clearLoop: () => void;
  notify: (msg: string, kind: "info" | "warning") => void;
}

export function createReloadSeam(deps: ReloadSeamDeps): ReloadSeam {
  let config: Config = deps.initial;
  let discovery: DiscoveredSources = { cpu: [], gpu: [], warnings: [] };
  let loopIntervalMs: number | null = null;
  let sensorHealed = false;
  let booted = false;

  const hasSources = (d: DiscoveredSources): boolean =>
    d.cpu.length + d.gpu.length > 0;

  return {
    async apply(cfg: Config) {
      const prevCfg = config; // BEFORE the swap (F1: used to be dead `prev`)
      const wasBooted = booted;
      config = cfg;
      // Meter re-applies options atomically; the meter object itself is
      // the per-session one passed in (§11.2 I2).
      deps.meter.cloneOptions({
        pricePerKwh: cfg.pricePerKwh,
        includeIdlePower: cfg.includeIdlePower,
        trackActiveTurns: cfg.trackActiveTurns,
        pollIntervalMs: cfg.pollIntervalMs,
      });

      // 1) First apply boots the session (always discovers + starts the
      //    loop); later applies re-discover ONLY when a sensor-path key
      //    changed (spec §10, §6.1 re-entry). Tariff/currency/format/mode
      //    changes never touch sensors. Old sources close only AFTER the
      //    new ones are up.
      const pathChanged =
        prevCfg.cpuSensorPath !== cfg.cpuSensorPath ||
        prevCfg.gpuSensorPath !== cfg.gpuSensorPath;
      if (!booted || pathChanged) {
        const old = discovery;
        const fresh = await deps.discover(cfg); // rejects ⇒ old stays
        for (const s of [...old.cpu, ...old.gpu]) {
          try {
            s.close(); // idempotent contract (§4 PowerSource)
          } catch {
            /* contract: close must not throw */
          }
        }
        discovery = fresh;
        // Mid-session heal: 0 → ≥1 sources flips the footer from `n/a`
        // back to numbers. One-shot; N → M swaps are silent. NOT on boot:
        // booting with sensors is the normal case (and booting WITHOUT
        // them already notifies "no readable power sensor").
        if (wasBooted && !sensorHealed && hasSources(fresh)) {
          sensorHealed = true;
          deps.notify("power-costs: sensors detected, tracking started", "info");
        }
      }

      // 2) Boot starts the loop; later interval changes restart it.
      //    Always clear-then-make (at boot the clear is a harmless no-op):
      //    even a repeated session_start cannot leak a stale handle.
      booted = true;
      if (!wasBooted || prevCfg.pollIntervalMs !== cfg.pollIntervalMs) {
        deps.clearLoop();
        loopIntervalMs = deps.makeLoop(cfg.pollIntervalMs);
      }
    },
    get meter() {
      return deps.meter;
    },
    get config() {
      return config;
    },
    get discovery() {
      return discovery;
    },
    get sourceIds() {
      return [...discovery.cpu, ...discovery.gpu].map((s) => s.id);
    },
    get loopIntervalMs() {
      return loopIntervalMs;
    },
  };
}

export default function (pi: ExtensionAPI) {
  // --- per-session state ---------------------------------------------------
  // `seam` owns config + discovery + meter for the duration of a session
  // (fresh per session_start: §11.2 I2). The poll loop handle and the
  // `inFlight`/quarantine bookkeeping stay in this closure.
  let seam: ReloadSeam | null = null;
  let loop: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let activeCtx: CtxLike | null = null;
  // consecutive-throw quarantine counters per source id (§12.3)
  const throwCounts = new Map<string, number>();

  const allSources = (): PowerSource[] =>
    seam ? [...seam.discovery.cpu, ...seam.discovery.gpu] : [];

  // --- one tick (§6.1) ----------------------------------------------------
  // `degraded` is RECOMPUTED from the live `discovery` every tick (not a
  // captured boolean): a mid-session re-discovery that heals a degraded
  // session therefore flips the footer out of `n/a` without a restart.
  async function tick() {
    const s = seam;
    if (inFlight || s === null) return;
    inFlight = true;
    try {
      const now = performance.now();
      const all = allSources();
      await tickOnce({
        sources: all,
        meter: s.meter,
        config: s.config,
        degraded: all.length === 0,
        nowMs: now,
        onWarning: (msg) => activeCtx?.ui.notify(msg, "warning"),
        onThrow: (src) => {
          // 3 consecutive poll() rejections ⇒ quarantine the source for
          // the session (§12.3).
          const n = (throwCounts.get(src.id) ?? 0) + 1;
          throwCounts.set(src.id, n);
          if (n >= 3) {
            src.close();
            (src as { disabled?: boolean }).disabled = true;
            activeCtx?.ui.notify(
              `power source ${src.label} keeps failing and was disabled for this session; /power reload re-enables it.`,
              "warning",
            );
          }
        },
        onFooter: (text) => activeCtx?.ui.setStatus(FOOTER_SLOT, text),
      });
    } finally {
      inFlight = false;
    }
  }

  // Returns the clamped interval actually used (the seam tracks it for
  // tests; the loop handle stays owned by this closure).
  function ensureLoop(intervalMs: number): number {
    const clamped = Math.max(250, Math.floor(intervalMs));
    const handle = setInterval(() => {
      void tick();
    }, clamped);
    // Don't keep the process alive just for the meter.
    (handle as NodeJS.Timeout).unref?.();
    loop = handle;
    return clamped;
  }

  function clearLoop(): void {
    if (loop !== null) {
      clearInterval(loop);
      loop = null;
    }
  }

  function teardown(): void {
    clearLoop();
    // Clear the footer slot BEFORE closing sources (§11.2 I4).
    try {
      activeCtx?.ui.setStatus(FOOTER_SLOT, "");
    } catch {
      /* ctx may already be gone during shutdown — harmless */
    }
    const s = seam;
    seam = null;
    for (const src of s ? [...s.discovery.cpu, ...s.discovery.gpu] : []) {
      try {
        src.close();
      } catch {
        /* contract: close must not throw */
      }
    }
    inFlight = false;
    throwCounts.clear();
  }

  // --- session lifecycle (§11.1) ------------------------------------------
  pi.on("session_start", async (_event, ctx) => {
    activeCtx = ctx as CtxLike;
    // 1) config: defaults on first run; invalid file ⇒ defaults + one warning.
    const store = new ConfigStore(EXTENSION_DIR);
    let cfg: Config;
    try {
      cfg = await store.loadAndGenerateIfMissing();
    } catch (e) {
      cfg = { ...DEFAULT_CONFIG };
      ctx.ui.notify(
        `pi-powercosts config is invalid (${(e as Error).message}); using built-in defaults. Use /power config to fix it.`,
        "warning",
      );
    }
    // 2) per-session seam: fresh meter (§11.2 I2: /new / /resume start
    //    clean), first discovery, first loop boot — the SAME code path as
    //    every later /power reload, so there is one state, not two.
    const s = createReloadSeam({
      initial: { ...DEFAULT_CONFIG },
      discover: (c) => discoverSources(c),
      meter: new EnergyMeter(
        {
          pricePerKwh: DEFAULT_CONFIG.pricePerKwh,
          includeIdlePower: DEFAULT_CONFIG.includeIdlePower,
          trackActiveTurns: DEFAULT_CONFIG.trackActiveTurns,
          pollIntervalMs: DEFAULT_CONFIG.pollIntervalMs,
        },
        performance.now(),
      ),
      makeLoop: ensureLoop,
      clearLoop: clearLoop,
      notify: (msg, kind) => activeCtx?.ui.notify(msg, kind),
    });
    await s.apply(cfg);
    seam = s;
    // 3) one non-intrusive warning if discovery had anything to report.
    const w = s.discovery.warnings[0];
    if (w !== undefined) {
      ctx.ui.notify(w, "warning");
    }
    // 4) no-sensor notice (one-shot; a mid-session heal notifies again).
    if (s.sourceIds.length === 0) {
      ctx.ui.notify(
        "pi-powercosts found no readable power sensor on this machine; use /power config to set sensor paths.",
        "warning",
      );
    }
  });

  pi.on("agent_start", async () => seam?.meter.startRun(performance.now()));
  pi.on("turn_start", async () => seam?.meter.turnStart(performance.now()));
  pi.on("turn_end", async () => seam?.meter.turnEnd(performance.now()));
  // agent_settled (NOT agent_end) is the authoritative idle boundary (§7.2).
  pi.on("agent_settled", async () => seam?.meter.endRun(performance.now()));

  pi.on("session_shutdown", async () => {
    teardown();
  });

  // --- /power command (§10) -----------------------------------------------
  const deps = {
    get meter() {
      return seam!.meter;
    },
    get config() {
      return seam!.config;
    },
    get discovery() {
      return seam?.discovery ?? { cpu: [], gpu: [], warnings: [] };
    },
    configStore: new ConfigStore(EXTENSION_DIR),
    ui: {
      notify: (msg: string, kind?: string) => activeCtx?.ui.notify(msg, kind),
      setStatus: (slot: string, text: string) => activeCtx?.ui.setStatus(slot, text),
    },
    get mode() {
      return activeCtx?.mode ?? "print";
    },
    // The ACTUAL loop cadence (F7): boot/reload always clear+make, so this
    // is authoritative; null outside a live session.
    get loopIntervalMs() {
      return seam?.loopIntervalMs ?? null;
    },
    // Hand the terminal to the editor and wait for it (interactive-shell.ts
    // pattern: tui.stop() → child owns the tty → tui.start()). Blocks until
    // the editor exits; the pi TUI is restored afterwards.
    openEditor: async (editor: string, args: string[]) => {
      const ctx = activeCtx;
      if (!ctx) throw new Error("no active session");
      return await ctx.ui.custom<number | null>((tui, _theme, _kb, done) => {
        tui.stop();
        process.stdout.write("\x1b[2J\x1b[H"); // clear screen for the editor
        let status: number | null = null;
        let error: unknown = null;
        try {
          const r = spawnSync(editor, args, {
            stdio: "inherit",
            env: process.env,
          });
          status = r.status ?? null;
        } catch (e) {
          // Missing/unlaunchable binary (ENOENT): remember to rethrow so
          // /power config can fall back to the file manager.
          error = e;
        } finally {
          // The TUI is restored even on the error path: spawnSync throws
          // synchronously before the child could own the terminal.
          tui.start();
          tui.requestRender(true);
        }
        if (error !== null) throw error;
        done(status);
        return { render: () => [], invalidate: () => {} };
      });
    },
    // Fallback when no editor binary can be launched: the desktop file
    // manager pointed at the config directory (xdg-open).
    openFileManager: async (dir: string) => {
      try {
        const r = spawnSync("xdg-open", [dir], {
          stdio: "ignore",
          timeout: 5000,
        });
        return r.status === 0 ? 0 : 1;
      } catch {
        // xdg-open missing or failing: the file manager is unavailable.
        return 1;
      }
    },
    // All reload logic lives in the seam (§10): meter options, sensor-path
    // re-discovery (old sources closed only after the new ones are up),
    // poll-interval loop restart. A rejection (invalid config) is caught
    // by handleReload's existing catch ("config reload failed").
    onConfigLoaded: async (cfg: Config) => {
      await seam?.apply(cfg);
    },
    onReset: () => {
      seam?.meter.reset(performance.now());
    },
  };

  pi.registerCommand("power", {
    description: "Local LLM power & energy cost tracker (see /power for usage)",
    handler: createPowerCommand(deps),
  });
}
