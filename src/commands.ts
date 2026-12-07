/**
 * /power command handlers (architecture §10).
 *
 * `/power config` resolves the user's editor (XDG desktop default →
 * $VISUAL → $EDITOR → vi), then hands the TERMINAL to it via the
 * injected `openEditor` hook (index.ts uses ctx.ui.custom →
 * tui.stop()/start(), the documented pi pattern for editors/pagers). If
 * no editor binary can be launched, the config directory is opened in
 * the desktop file manager instead. On editor exit the file's mtime is
 * checked: changed ⇒ auto `reload`. No detached background editor: it
 * would own no terminal and be invisible.
 */

import { dirname } from "node:path";
import { spawnSync } from "node:child_process";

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
  /** pi run mode; terminal editors need "tui". */
  mode: string;
  /**
   * Open `editor args…` in the user's terminal; resolves with the exit
   * code after the editor exits (index.ts: ctx.ui.custom → tui.stop() →
   * spawn stdio-inherit → tui.start()). Rejects (ENOENT) if the binary
   * cannot be launched. Injectable for tests.
   */
  openEditor: (editor: string, args: string[]) => Promise<number | null>;
  /**
   * Last-resort fallback when no editor binary is available: open the
   * config file's directory in the desktop file manager (xdg-open).
   * Resolves with 0 on success, 1 otherwise.
   */
  openFileManager: (dir: string) => Promise<number>;
  /**
   * The ACTUAL loop interval the session seam runs (null = no loop yet);
   * `/power status` reports it instead of trusting the config file (F7).
   */
  loopIntervalMs: number | null;
  /** Applied after a successful reload (index.ts: seam.apply(cfg)). */
  onConfigLoaded: (cfg: Config) => void | Promise<void>;
  /** `reset` handler (index.ts: meter.reset(now)). */
  onReset: () => void;
}

export type PowerHandler = (args: string, ctx: unknown) => Promise<void>;

const USAGE =
  "/power [config|reload|reset|status] — " +
  "config: open tariff file in your editor · reload: re-read config · " +
  "reset: zero session counters · status: full diagnostic report";

/**
 * XDG desktop default editor (Linux desktops); null when not available.
 * Primary query: xdg-mime (reads ~/.config/mimeapps.list); fallback:
 * xdg-settings. A .desktop suffix is stripped to the command name.
 */
async function xdgDefaultEditor(): Promise<string | null> {
  for (const cmd of [
    ["xdg-mime", ["query", "default", "text/plain"]],
    ["xdg-settings", ["get", "default-text-editor"]],
  ]) {
    try {
      const r = spawnSync(cmd[0], cmd[1], { encoding: "utf8", timeout: 3000 });
      if (r.status !== 0) continue;
      const desktop = (r.stdout ?? "").trim().replace(/\.desktop$/i, "");
      if (desktop) return desktop;
    } catch {
      // binary missing — try the next tool
    }
  }
  return null;
}

/**
 * Editor resolution: XDG desktop default first (the system's default text
 * editor, per user requirement), then $VISUAL → $EDITOR, then `vi` as
 * the universal last resort.
 */
export async function resolveEditor(
  env: Record<string, string | undefined> = process.env,
  xdg: () => Promise<string | null> = xdgDefaultEditor,
): Promise<string> {
  const desktop = await xdg();
  if (desktop) return desktop;
  const visual = (env.VISUAL ?? "").trim();
  if (visual) return visual;
  const editor = (env.EDITOR ?? "").trim();
  if (editor) return editor;
  return "vi";
}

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
  // Write documented defaults if the file is missing, so the editor always
  // has a file to open. An INVALID file does NOT block opening the editor:
  // the editor is precisely how you fix a broken config. The post-exit
  // reload re-validates and keeps the previous values on failure (warning),
  // so this pre-read only ever acts on the missing-file case.
  try {
    await deps.configStore.load();
  } catch (e) {
    if (e instanceof ConfigError && /does not exist/i.test(e.reason)) {
      await deps.configStore.save(DEFAULT_CONFIG);
    }
    // else: invalid file — open it as-is; see note above.
  }

  const configDir = dirname(deps.configStore.path);

  if (deps.mode !== "tui") {
    // No terminal available (print/RPC/JSON modes): try the desktop file
    // manager, else report where the config lives. NOTE (audit F6): the
    // editor is NOT resolved here — resolution spawns xdg tools (blocking,
    // up to ~6 s) for a value this branch only used to name in a message.
    deps.ui.notify(`opening file manager for ${configDir}…`, "info");
    const fm = await deps.openFileManager(configDir);
    if (fm !== 0) {
      deps.ui.notify(
        `no terminal available in ${deps.mode} mode and no file manager; open ${deps.configStore.path} in your editor manually.`,
        "warning",
      );
    }
    return;
  }

  const editor = await resolveEditor();
  const { stat } = await import("node:fs/promises");
  let mtimeBefore: number;
  try {
    mtimeBefore = (await stat(deps.configStore.path)).mtimeMs;
  } catch {
    mtimeBefore = 0;
  }

  // Hand the terminal to the editor (blocks until it exits — index.ts
  // suspends and restores the pi TUI around the child). If the editor
  // binary cannot be launched, fall back to the file manager.
  deps.ui.notify(`opening ${editor}…`, "info");
  let code: number | null;
  try {
    code = await deps.openEditor(editor, [deps.configStore.path]);
  } catch (e) {
    deps.ui.notify(
      `could not open ${editor} (${(e as Error).message}); opening file manager instead.`,
      "warning",
    );
    const fm = await deps.openFileManager(configDir);
    if (fm !== 0) {
      deps.ui.notify(
        `and no file manager is available; open ${deps.configStore.path} manually.`,
        "warning",
      );
    }
    return;
  }

  // "reload settings upon return" (INSTRUCTIONS.md): auto-reload when the
  // file changed, report otherwise.
  let mtimeAfter = mtimeBefore;
  try {
    mtimeAfter = (await stat(deps.configStore.path)).mtimeMs;
  } catch {
    mtimeAfter = 0; // file deleted by the editor: nothing to reload
  }
  const changed = mtimeAfter !== mtimeBefore;
  if (code !== 0 && code !== null) {
    deps.ui.notify(
      `${editor} exited with code ${code}${changed ? "; reloading saved changes" : "."}`,
      "warning",
    );
  }
  if (changed) {
    await handleReload(deps, "config saved");
  } else if (code === 0 || code === null) {
    deps.ui.notify("config unchanged", "info");
  }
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
      deps.loopIntervalMs,
    ),
    "info",
  );
}
