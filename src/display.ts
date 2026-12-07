/**
 * Display formatting (architecture §9).
 *
 *  - formatFooter: one single line, ≤ 48 visible cells, state machine from
 *    §9.2 (normal / CPU missing / GPU absent / no sensors / stale).
 *  - formatStatusReport: the multi-line `/power status` report — the only
 *    place technical detail (paths, error codes) is shown.
 *
 * All numbers go through formatNumber() so footer and reports never diverge.
 */

import type { MeterState } from "./meter.ts";
import type { Config } from "./config.ts";
import type { DiscoveredSources, PowerSource } from "./sensors/types.ts";

/** Locale-independent, `.` decimal separator (one helper for all numbers). */
export function formatNumber(v: number, decimals: number): string {
  return v.toFixed(decimals);
}

/**
 * Power: integer W when ≥ 10 W, one decimal otherwise (§9.3).
 * `?` when the class has no sample.
 */
export function formatWatts(w: number | null): string {
  if (w === null || !Number.isFinite(w)) return "?";
  return w >= 10 ? `${Math.round(w)}W` : `${formatNumber(w, 1)}W`;
}

/**
 * Energy (detailed format): Wh with 1 decimal under 100 Wh, kWh with 3
 * decimals at/above (spec example: `42.0 Wh`).
 */
export function formatEnergy(wh: number): string {
  if (wh < 100) return `${formatNumber(wh, 1)} Wh`;
  return `${formatNumber(wh / 1000, 3)} kWh`;
}

/**
 * Energy (compact format): always kWh with 3 decimals
 * (spec example: `0.042 kWh`).
 */
export function formatEnergyKwh(wh: number): string {
  return `${formatNumber(wh / 1000, 3)} kWh`;
}

/**
 * Cost: symbol + 3 decimals below 1, otherwise 2 (§9.3: `0.013 €`).
 */
export function formatCost(cost: number, currency: string): string {
  const d = cost < 1 ? 3 : 2;
  return `${formatNumber(cost, d)} ${currency}`;
}

/**
 * Right-truncate to `maxCells` visible cells, replacing the tail with `…`.
 * (Cells ≈ code points for our output: ⚡/€/W/kWh/€ are all 1 cell each.)
 */
function capLine(s: string, maxCells: number): string {
  const chars = Array.from(s);
  if (chars.length <= maxCells) return s;
  if (maxCells <= 1) return "…";
  return `${chars.slice(0, maxCells - 1).join("")}…`;
}

const STALE_FACTOR = 3;

/**
 * Footer for one tick (architecture §9).
 * @param degraded true ⇒ NO sensor of any class was discovered (renders `n/a`).
 */
export function formatFooter(
  state: MeterState,
  cfg: Config,
  degraded: boolean,
): string {
  if (degraded) {
    return capLine(
      cfg.displayFormat === "detailed" ? "⚡ no sensors" : "⚡ n/a",
      48,
    );
  }

  const stale =
    state.lastSampleAgeMs !== null &&
    state.lastSampleAgeMs > STALE_FACTOR * cfg.pollIntervalMs;

  const energy =
    cfg.displayFormat === "compact"
      ? formatEnergyKwh(state.energyWh)
      : formatEnergy(state.energyWh);
  const cost = formatCost(state.cost, cfg.currency);

  if (cfg.displayFormat === "detailed") {
    const cpu = formatWatts(state.lastCpuWatts);
    const gpu = formatWatts(state.lastGpuWatts);
    const hasCpu = state.lastCpuWatts !== null;
    const hasGpu = state.lastGpuWatts !== null;
    let watts: string;
    if (hasCpu && hasGpu) watts = `CPU ${cpu} + GPU ${gpu}`;
    else if (hasCpu) watts = `CPU ${cpu}`;
    else if (hasGpu) watts = `CPU ? + GPU ${gpu}`;
    else watts = `CPU ? + GPU ?`;
    return capLine(
      `⚡ ${watts} | ${energy} | ${cost}${stale ? " (stale)" : ""}`,
      48,
    );
  }

  // formatWatts already appends "W" ("245W"); "?" when no sample yet.
  const total = formatWatts(state.lastTotalWatts);
  // `(gpu)` marker only when CPU is absent but GPU contributes (§9.2).
  const marker =
    state.lastCpuWatts === null && state.lastGpuWatts !== null ? " (gpu)" : "";
  return capLine(
    `⚡ ${total}${marker} | ${energy} | ${cost}${stale ? " (stale)" : ""}`,
    48,
  );
}

function fmtDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}h ${m}m ${s % 60}s`;
}

function sourceRow(src: PowerSource): string {
  const err = src.lastError ? ` — last error: ${src.lastError}` : "";
  // A source with NO sample yet AND a recorded error is the "permanently
  // failing" state (audit F2): show the error right where the sample would
  // be, not only as a trailing suffix a user may not scroll to.
  const last =
    src.lastWatts === null
      ? src.lastError
        ? `no sample yet (last error: ${src.lastError})`
        : "no sample yet"
      : `last ${formatWatts(src.lastWatts)}${err}`;
  return `  ${src.label} [${src.kind}] ${src.provenance} — ${last}`;
}

/**
 * Multi-line report for `/power status` (architecture §10).
 * `liveIntervalMs` (the ACTUAL loop cadence the seam runs; null = no
 * loop yet) is shown when it differs from the configured value — status
 * reports the truth, not the config file (finding F7).
 */
export function formatStatusReport(
  state: MeterState,
  cfg: Config,
  discovery: DiscoveredSources,
  nowMs: number,
  configPath: string,
  liveIntervalMs: number | null = null,
): string {
  const lines: string[] = [];
  lines.push("pi-powercosts status");
  lines.push(`  config: ${configPath}`);
  const live =
    liveIntervalMs !== null && liveIntervalMs !== cfg.pollIntervalMs
      ? ` (live loop ${liveIntervalMs} ms)`
      : "";
  lines.push(
    `  tariff ${formatNumber(cfg.pricePerKwh, 2)} ${cfg.currency}/kWh, ` +
      `poll ${cfg.pollIntervalMs} ms${live}, format ${cfg.displayFormat}`,
  );
  lines.push(
    `  includeIdlePower ${cfg.includeIdlePower}, trackActiveTurns ${cfg.trackActiveTurns}`,
  );
  // Per-class visibility (spec §12.2): an absent class names itself — the
  // generic "none detected" line is dropped (it would double-say when both
  // classes are empty; F5).
  lines.push("  sensors:");
  if (discovery.cpu.length === 0) lines.push("    no CPU sensor detected");
  for (const s of discovery.cpu) lines.push(sourceRow(s));
  if (discovery.gpu.length === 0) lines.push("    no GPU sensor detected");
  for (const s of discovery.gpu) lines.push(sourceRow(s));
  for (const w of discovery.warnings) lines.push(`    warning: ${w}`);

  lines.push("  energy:");
  lines.push(`    session total  ${formatEnergy(state.energyWh)} — ${formatCost(state.cost, cfg.currency)}`);
  // trackActiveTurns gates REPORTING only (architecture §7.3): the meter
  // always books the split (negligible cost), the flag hides the metrics.
  if (cfg.trackActiveTurns) {
    lines.push(
      `    active only    ${formatEnergy(state.idle.activeEnergyWh)} — ${formatCost(state.costOtherBasis, cfg.currency)}`,
    );
    lines.push(`    idle only      ${formatEnergy(state.idle.idleEnergyWh)}`);
    lines.push(
      `    last turn      ${formatEnergy(state.lastTurnEnergyWh)}; in-flight turn ${formatEnergy(state.currentTurnEnergyWh)}`,
    );
  }
  lines.push(
    `  session ${fmtDuration(state.sessionDurationMs)}, ` +
      `${state.sampleCount} samples, ${state.gapCount} gap ticks, ` +
      `${state.errorCount} tick errors`,
  );
  if (state.lastSampleAgeMs !== null) {
    lines.push(`  last sample ${Math.round(state.lastSampleAgeMs)} ms ago`);
  }
  return lines.join("\n");
}
