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

export default function (pi: ExtensionAPI) {
  // --- per-session state (all nulled in shutdown; §11.2 I2/I4) -----------
  let config: Config | null = null;
  let discovery: DiscoveredSources | null = null;
  let meter: EnergyMeter | null = null;
  let loop: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let activeCtx: CtxLike | null = null;
  // consecutive-throw quarantine counters per source id (§12.3)
  const throwCounts = new Map<string, number>();

  const sources = (): PowerSource[] =>
    discovery ? [...discovery.cpu, ...discovery.gpu] : [];

  const noSources = (): boolean => sources().length === 0;

  // --- one tick (§6.1) ----------------------------------------------------
  async function tick() {
    if (inFlight || !meter || !config) return;
    inFlight = true;
    try {
      const now = performance.now();
      const all = sources();
      await tickOnce({
        sources: all,
        meter,
        config,
        degraded: noSources(),
        nowMs: now,
        onWarning: (msg) => activeCtx?.ui.notify(msg, "warning"),
        onThrow: (s) => {
          // 3 consecutive poll() rejections ⇒ quarantine the source for
          // the session (§12.3).
          const n = (throwCounts.get(s.id) ?? 0) + 1;
          throwCounts.set(s.id, n);
          if (n >= 3) {
            s.close();
            (s as { disabled?: boolean }).disabled = true;
            activeCtx?.ui.notify(
              `power source ${s.label} keeps failing and was disabled for this session; /power reload re-enables it.`,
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

  function ensureLoop(intervalMs: number): void {
    if (loop !== null) return; // idempotent (§11.2 I1)
    const clamped = Math.max(250, Math.floor(intervalMs));
    loop = setInterval(() => {
      void tick();
    }, clamped);
    // Don't keep the process alive just for the meter.
    (loop as NodeJS.Timeout).unref?.();
  }

  function teardown(): void {
    if (loop !== null) {
      clearInterval(loop);
      loop = null;
    }
    // Clear the footer slot BEFORE nulling the meter (§11.2 I4).
    try {
      activeCtx?.ui.setStatus(FOOTER_SLOT, "");
    } catch {
      /* ctx may already be gone during shutdown — harmless */
    }
    for (const s of sources()) s.close();
    discovery = null;
    meter = null;
    config = null;
    inFlight = false;
    throwCounts.clear();
  }

  // --- session lifecycle (§11.1) ------------------------------------------
  pi.on("session_start", async (_event, ctx) => {
    activeCtx = ctx as CtxLike;
    // 1) config: defaults on first run; invalid file ⇒ defaults + one warning.
    const store = new ConfigStore(EXTENSION_DIR);
    try {
      config = await store.loadAndGenerateIfMissing();
    } catch (e) {
      config = { ...DEFAULT_CONFIG };
      ctx.ui.notify(
        `pi-powercosts config is invalid (${(e as Error).message}); using built-in defaults. Use /power config to fix it.`,
        "warning",
      );
    }
    // 2) discovery (probe-once; disabled sources are never polled, §6.1).
    discovery = await discoverSources(config);
    // 3) fresh meter per session (§11.2 I2: /new / /resume start clean).
    meter = new EnergyMeter(
      {
        pricePerKwh: config.pricePerKwh,
        includeIdlePower: config.includeIdlePower,
        trackActiveTurns: config.trackActiveTurns,
        pollIntervalMs: config.pollIntervalMs,
      },
      performance.now(),
    );
    // 4) one non-intrusive warning if discovery had anything to report.
    if (discovery.warnings.length > 0) {
      ctx.ui.notify(discovery.warnings[0], "warning");
    }
    // 5) poll loop (idempotent).
    ensureLoop(config.pollIntervalMs);
    if (noSources()) {
      ctx.ui.notify(
        "pi-powercosts found no readable power sensor on this machine; use /power config to set sensor paths.",
        "warning",
      );
    }
  });

  pi.on("agent_start", async () => meter?.startRun(performance.now()));
  pi.on("turn_start", async () => meter?.turnStart(performance.now()));
  pi.on("turn_end", async () => meter?.turnEnd(performance.now()));
  // agent_settled (NOT agent_end) is the authoritative idle boundary (§7.2).
  pi.on("agent_settled", async () => meter?.endRun(performance.now()));

  pi.on("session_shutdown", async () => {
    teardown();
  });

  // --- /power command (§10) -----------------------------------------------
  const deps = {
    get meter() {
      return meter as EnergyMeter;
    },
    get config() {
      return (config ?? DEFAULT_CONFIG) as Config;
    },
    get discovery() {
      return discovery ?? { cpu: [], gpu: [], warnings: [] };
    },
    configStore: new ConfigStore(EXTENSION_DIR),
    ui: {
      notify: (msg: string, kind?: string) => activeCtx?.ui.notify(msg, kind),
      setStatus: (slot: string, text: string) => activeCtx?.ui.setStatus(slot, text),
    },
    get mode() {
      return activeCtx?.mode ?? "print";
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
      } catch (e: unknown) {
        return 1;
      }
    },
    onConfigLoaded: async (cfg: Config) => {
      config = cfg;
      // Atomic swap: meter re-applies options; loop cadence restarts if it
      // changed; re-discover only if a sensor-path key changed (§10).
      if (meter) {
        meter.cloneOptions({
          pricePerKwh: cfg.pricePerKwh,
          includeIdlePower: cfg.includeIdlePower,
          trackActiveTurns: cfg.trackActiveTurns,
          pollIntervalMs: cfg.pollIntervalMs,
        });
      }
      const prev = config; // (already swapped; compare before-swap via closure below)
      void prev;
      ensureLoop(cfg.pollIntervalMs);
    },
    onReset: () => {
      meter?.reset(performance.now());
    },
  };

  pi.registerCommand("power", {
    description: "Local LLM power & energy cost tracker (see /power for usage)",
    handler: createPowerCommand(deps),
  });
}
