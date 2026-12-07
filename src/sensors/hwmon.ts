/**
 * hwmon power source — instantaneous board/package power from hwmon
 * `powerN_*` files (architecture §6.4.2 / §6.4.3).
 *
 * hwmon power values are in **µW** (10⁻⁶ W) units ⇒ Watts = value / 1e6
 * (verified on the target host: amdgpu `power1_average`, `power1_cap_max`
 * = 245000000 = 245 W — matching the known PPT cap).
 * Multiple files (e.g. several GPU chips) are summed into one reading so
 * the footer stays single-valued per class (§6.4.3 multi-GPU).
 */

import type { PowerReading, PowerSource } from "./types.ts";
import type { FileReadFn } from "./rapl.ts";

export interface HwmonSourceOptions {
  /** `powerN_*` sysfs file(s); all are summed into one class reading. */
  paths: string[];
  provenance: string;
  id?: string;
  label?: string;
  sensorClass: "cpu" | "gpu";
  /** Sanity ceiling for a single reading (default 1000 W). */
  maxWatts?: number;
  read?: FileReadFn; // dependency injection for unit tests
}

function defaultRead(path: string): Promise<string> {
  return import("node:fs/promises").then((m) => m.readFile(path, "utf8"));
}

export class HwmonPowerSource implements PowerSource {
  readonly id: string;
  readonly label: string;
  readonly kind = "hwmon" as const;
  readonly sensorClass: "cpu" | "gpu";
  readonly provenance: string;
  lastError: string | null = null;

  private _lastWatts: number | null = null;
  get lastWatts(): number | null {
    return this._lastWatts;
  }

  private readonly paths: string[];
  private readonly maxWatts: number;
  private readonly read: FileReadFn;
  private pendingWarning: string | null = null;

  constructor(opts: HwmonSourceOptions) {
    this.paths = opts.paths;
    this.provenance = opts.provenance;
    this.sensorClass = opts.sensorClass;
    this.id = opts.id ?? `hwmon/${this.sensorClass}`;
    this.label = opts.label ?? `hwmon ${this.sensorClass} power`;
    this.maxWatts = opts.maxWatts ?? 1000;
    this.read = opts.read ?? defaultRead;
  }

  async poll(nowMs: number): Promise<PowerReading | null> {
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

    let watts = 0;
    for (const r of results as { value: string }[]) {
      const v = Number(r.value.trim());
      // hwmon may report "N/A"-style text or negative junk; reject hard.
      if (!Number.isFinite(v) || v < 0) {
        this.lastError = "hwmon power value not a finite non-negative number";
        return null;
      }
      watts += v / 1_000_000; // µW -> W
    }
    if (watts > this.maxWatts) {
      this.lastError = `hwmon power reading ${watts} W exceeds sanity ceiling`;
      return null;
    }

    this._lastWatts = watts;
    return { watts, atMs: nowMs };
  }

  /** Same contract as RaplSource (loop surfaces at most one warning). */
  consumeWarning(): string | null {
    const w = this.pendingWarning;
    this.pendingWarning = null;
    return w;
  }

  close(): void {
    // Nothing to release: no handles, no timers. Kept for the contract.
  }
}
