/**
 * RAPL power source — CPU package power from intel-rapl energy counters.
 *
 * /sys/class/powercap/intel-rapl:* entries expose cumulative energy in µJ;
 * power is the delta between successive reads (§6.4.1). Wrap-around / kernel
 * resets produce a delta outside [0, plausibleMaxDelta]; such samples are
 * discarded, the counter re-anchored, and one warning recorded (never per
 * tick).
 */

import type { PowerReading, PowerSource } from "./types.ts";

/** Injectable file reader (tests script sequences; default is fs/promises). */
export type FileReadFn = (path: string) => Promise<string>;

export interface RaplSourceOptions {
  /** All `energy_uj` paths of one RAPL domain (system zone covers all
   *  packages); their counters are summed. */
  paths: string[];
  provenance: string;
  id?: string;
  label?: string;
  /** Sustained power ceiling used for the plausibility bound (default 2000 W). */
  maxWattsCeiling?: number;
  /** Expected poll cadence; the bound scales with elapsed time anyway. */
  tickIntervalMs?: number;
  read?: FileReadFn; // dependency injection for unit tests
}

const DEFAULT_MAX_WATTS = 2000;

function defaultRead(path: string): Promise<string> {
  // Lazy import keeps module top-level side-effect-free and makes the
  // reader injectable in tests without loading node:fs at import time.
  return import("node:fs/promises").then((m) => m.readFile(path, "utf8"));
}

export class RaplSource implements PowerSource {
  readonly id: string;
  readonly label: string;
  readonly kind = "rapl" as const;
  readonly sensorClass = "cpu" as const;
  readonly provenance: string;
  lastError: string | null = null;

  private _lastWatts: number | null = null;
  get lastWatts(): number | null {
    return this._lastWatts;
  }

  private readonly paths: string[];
  private readonly maxWattsCeiling: number;
  private readonly read: FileReadFn;
  private lastEnergyUJ: number | null = null;
  private lastPollMs: number | null = null;
  private pendingWarning: string | null = null;

  /**
   * A friendly warning for the loop to surface (at most once per session,
   * per condition); null when nothing to report. Technical detail stays in
   * lastError for /power status.
   */
  consumeWarning(): string | null {
    const w = this.pendingWarning;
    this.pendingWarning = null;
    return w;
  }

  constructor(opts: RaplSourceOptions) {
    this.paths = opts.paths;
    this.provenance = opts.provenance;
    this.id = opts.id ?? "cpu/rapl:package";
    this.label = opts.label ?? "CPU (RAPL package)";
    this.maxWattsCeiling = opts.maxWattsCeiling ?? DEFAULT_MAX_WATTS;
    this.read = opts.read ?? defaultRead;
  }

  async poll(nowMs: number): Promise<PowerReading | null> {
    // Read every path; a partial failure fails the whole sample (the sum
    // would be wrong), recorded for /power status.
    const results = await Promise.allSettled(
      this.paths.map((p) => this.read(p)),
    );
    for (const r of results) {
      if (r.status === "rejected") {
        this.lastError = (r.reason as Error).message ?? String(r.reason);
        return null;
      }
    }
    this.lastError = null;

    let totalUJ = 0n;
    for (const r of results as { value: string }[]) {
      // Transient non-numeric reads ("", "N/A", a half-written file) are
      // handled exactly like a failed read (F3): no exception, no anchor
      // update, `lastError` set, poll ⇒ null. This keeps a good source from
      // tripping the 3-strike quarantine over one bad kernel write, and
      // mirrors HwmonPowerSource's finite/non-negative guard (parity).
      const t = r.value.trim();
      if (!/^-?\d+$/.test(t)) {
        this.lastError =
          `RAPL counter not an integer (transient?): ${t.slice(0, 16)}`;
        return null;
      }
      const v = BigInt(t);
      if (v < 0n) return null; // sanity: counter can never be negative
      totalUJ += v;
    }
    const energyUJ = Number(totalUJ);

    const prev = this.lastEnergyUJ;
    const prevMs = this.lastPollMs;
    this.lastEnergyUJ = energyUJ;
    this.lastPollMs = nowMs;

    // First poll only anchors the counter (§6.5: first tick contributes 0 Wh).
    if (prev === null || prevMs === null) return null;

    const dtSecs = (nowMs - prevMs) / 1000;
    if (dtSecs <= 0) return null;

    const deltaUJ = energyUJ - prev;
    // Plausibility bound: at most maxWattsCeiling sustained over the
    // elapsed interval. Below zero ⇒ wrap/reset; above ⇒ counter reset to a
    // small value (or impossible spike). Discard + re-anchor, warn once.
    const plausibleMax = this.maxWattsCeiling * 1e6 * dtSecs;
    if (deltaUJ < 0 || deltaUJ > plausibleMax) {
      this.lastError = "RAPL counter wrap/reset — sample discarded";
      this.lastEnergyUJ = energyUJ; // re-anchor to the new value
      if (this.pendingWarning === null) {
        this.pendingWarning =
          "CPU power counter was reset by the system; a reading was skipped.";
      }
      return null;
    }

    const watts = deltaUJ / 1e6 / dtSecs;
    this._lastWatts = watts;
    return { watts, atMs: nowMs };
  }

  close(): void {
    // Nothing to release: no handles, no timers. Kept for the contract.
  }
}
