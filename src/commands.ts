/**
 * /power command handlers (architecture §10).
 *
 * All handlers are non-blocking. The only subprocess is the DETACHED
 * $EDITOR spawn in `/power config` (argv array, stdio ignored — pi's TUI
 * never waits on the editor). `/power config` also watches the file's
 * mtime while the editor is open and auto-reloads on change.
 */

import { spawn } from "node:child_process";
import os from "node:os";

import type { EnergyMeter, MeterState } from "./meter.ts";
import { ConfigStore, ConfigError, DEFAULT_CONFIG, type Config } from "./config.ts";
import type { DiscoveredSources } from "./sensors/types.ts";
import { formatStatusReport } from "./display.ts";

export interface PowerCommandDeps {
  meter: EnergyMeter;
  configStore: ConfigStore;
  /** Live config (replaced atomically on reload). */
  config: Config;
  discovery: DiscoveredSources;
  ui: {
    notify: (msg: string, kind?: string) => void;
    setStatus: (slot: string, text: string) => void;
  };
  /** Called by /power reload with the new config (index swaps live state). */
  onConfigLoaded: (cfg: Config) => Promise<void>;
  onReset: () => void;
  /** Injectable for tests. */
  spawnEditor?: (file: string, args: string[]) => { on: (e: string, cb: () => void) => void };
}

export type PowerHandler = (args: string, ctx: unknown) => Promise<void>;

const USAGE =
  "/power [config|reload|reset|status] — " +
  "config: open tariff file in $EDITOR · reload: re-read config · " +
  "reset: zero session counters · status: full diagnostic report";

function shortSummary(state: MeterState, cfg: Config): string {
  const w =
    state.lastTotalWatts === null ? "?" : `${Math.round(state.lastTotalWatts)}W`;
  const wh = state.energyWh;
  const e =
    wh < 100
      ? `${wh.toFixed(1)} Wh`
      : `${(wh / 1000).toFixed(3)} kWh`;
  return `⚡ ${w} | ${e} | ${state.cost.toFixed(3)} ${cfg.currency}`;
}

/**
 * Build the /power handler. `index.ts` passes the result to
 * pi.registerCommand("power", { description, handler }).
 */
export function createPowerCommand(deps: PowerCommandDeps): PowerHandler {
  return async (args: string): Promise<void> => {
    const sub = args.trim().split(/\s+/)[0] ?? "";
    try {
      if (sub === "") {
        // Monotonic time: the meter only ever sees performance.now()
        // (Date.now() here would corrupt duration/age by ~epoch seconds).
        deps.ui.notify(
          `${shortSummary(deps.meter.getState(performance.now()), deps.config)} — ${USAGE}`,
          "info",
        );
        return;
      }
      switch (sub) {
        case "config":
          await handleConfig(deps);
          return;
        case "reload":
          await handleReload(deps);
          return;
        case "reset":
          handleReset(deps);
          return;
        case "status":
          handleStatus(deps);
          return;
        default:
          deps.ui.notify(`unknown subcommand "/power ${sub}" — ${USAGE}`, "warning");
      }
    } catch (e) {
      // Friendly catch-all: never show raw stack traces in the TUI
      // (AGENTS.md §6).
      deps.ui.notify(
        `power command failed: ${(e as Error).message}`,
        "warning",
      );
    }
  };
}

async function handleConfig(deps: PowerCommandDeps): Promise<void> {
  // Write documented defaults if the file is missing, then open $EDITOR
  // detached (editor may outlive the session — never awaited).
  try {
    await deps.configStore.load();
  } catch (e) {
    if (e instanceof ConfigError && /does not exist/i.test(e.reason)) {
      await deps.configStore.save(DEFAULT_CONFIG);
    } else {
      throw e;
    }
  }

  const editor = process.env.EDITOR || "vi";
  const child = (deps.spawnEditor ?? spawn)(editor, [deps.configStore.path], {
    stdio: "ignore",
    detached: true,
  } as Parameters<typeof spawn>[2] as never) as unknown as { on: (e: string, cb: () => void) => void };

  // mtime watcher: while the editor is open, a changed mtime ⇒ reload.
  // stat once per 2 s, stop when the editor exits (or 10 min cap).
  const { stat } = await import("node:fs/promises");
  let lastMtime = (await stat(deps.configStore.path)).mtimeMs;
  const timer = setInterval(async () => {
    try {
      const st = await stat(deps.configStore.path);
      if (st.mtimeMs !== lastMtime) {
        lastMtime = st.mtimeMs;
        clearInterval(timer);
        await handleReload(deps, "config saved");
      }
    } catch {
      clearInterval(timer); // file gone (user deleted it): stop watching
    }
  }, 2000);
  // Bound the watcher even if the 'exit' callback never fires.
  const cap = setTimeout(() => clearInterval(timer), 10 * 60 * 1000);
  cap.unref?.();
  timer.unref?.();
  child.on("exit", () => clearInterval(timer));
  deps.ui.notify(
    `config opened in ${editor}; pi-powercosts will reload it automatically when you save.`,
    "info",
  );
}

async function handleReload(deps: PowerCommandDeps, note?: string): Promise<void> {
  let cfg: Config;
  try {
    cfg = await deps.configStore.load();
  } catch (e) {
    // Keep the live config; friendly reason (§8.1 / §12.2 "Config invalid").
    deps.ui.notify(
      `config reload failed (${(e as Error).message}); keeping the previous values.`,
      "warning",
    );
    return;
  }
  await deps.onConfigLoaded(cfg);
  deps.ui.notify(
    note ??
      `config reloaded: ${cfg.pricePerKwh} ${cfg.currency}/kWh, poll ${cfg.pollIntervalMs} ms`,
    "info",
  );
}

function handleReset(deps: PowerCommandDeps): void {
  deps.onReset();
  deps.ui.notify("session counters reset", "info");
}

function handleStatus(deps: PowerCommandDeps): void {
  // Monotonic clock, matching the poll loop (performance.now()).
  const now = performance.now();
  deps.ui.notify(
    formatStatusReport(
      deps.meter.getState(now),
      deps.config,
      deps.discovery,
      now,
      deps.configStore.path,
    ),
    "info",
  );
}
