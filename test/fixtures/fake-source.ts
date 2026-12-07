/**
 * Fake sensor source for unit tests (§13): scripted watt/null sequence,
 * poll() invocation counting (zero-poll assertions), warning queue.
 */

import type { PowerSource } from "../../src/sensors/types.ts";

export interface FakeSourceOptions {
  id?: string;
  sensorClass: "cpu" | "gpu";
  /** Watts per poll; null = no data. Last value repeats when exhausted. */
  script: Array<number | null>;
  /** One-shot warnings returned by consumeWarning() in order. */
  warnings?: string[];
  label?: string;
}

export class FakeSource implements PowerSource {
  readonly id: string;
  readonly label: string;
  readonly kind = "hwmon" as const;
  readonly sensorClass: "cpu" | "gpu";
  readonly provenance = "fake";
  lastError: string | null = null;
  /** How many times poll() was invoked (polling-discipline assertions). */
  pollCount = 0;
  private script: Array<number | null>;
  private warnings: string[];
  private idx = 0;
  private last: number | null = null;

  constructor(opts: FakeSourceOptions) {
    this.id = opts.id ?? `fake/${opts.sensorClass}`;
    this.label = opts.label ?? `fake ${opts.sensorClass}`;
    this.sensorClass = opts.sensorClass;
    this.script = opts.script;
    this.warnings = opts.warnings ? [...opts.warnings] : [];
  }

  async poll(nowMs: number) {
    this.pollCount++;
    const w = this.script[Math.min(this.idx, this.script.length - 1)];
    this.idx++;
    if (w === null) return null;
    this.last = w;
    return { watts: w, atMs: nowMs };
  }

  consumeWarning(): string | null {
    return this.warnings.length > 0 ? this.warnings.shift()! : null;
  }

  close(): void {
    /* nothing */
  }

  get lastWatts(): number | null {
    return this.last;
  }
}
