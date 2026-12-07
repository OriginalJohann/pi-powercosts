/**
 * pi-powercosts — sensor source contracts.
 *
 * One-directional data flow (architecture §4): sensors -> meter -> display.
 * Sources are the only producers of power samples; they own nothing about
 * energy accounting.
 */

/** One power sample from a source, or null if the source had no data this tick. */
export interface PowerReading {
  /** Instantaneous power in Watts at the sampling instant. */
  watts: number;
  /** Monotonic timestamp of the sample (performance.now(), ms). */
  atMs: number;
}

export type SensorSourceKind = "rapl" | "hwmon" | "tool";

/** Hardware class a source measures (for per-class footer markers). */
export type SensorClass = "cpu" | "gpu";

/**
 * A pollable power source. Implementations:
 *  - RaplSource (CPU package power via intel-rapl energy counters)
 *  - HwmonPowerSource (CPU or GPU board power via hwmon powerN_* files)
 *  - ToolPowerSource (rocm-smi / nvidia-smi, spawned only on poll)
 *
 * Contract:
 *  - poll() must be non-blocking and must never throw across ticks; a failed
 *    read yields null, and the source records `lastError` for /power status.
 *  - close() must be idempotent and safe to call multiple times.
 *  - A source is only ever constructed after its discovery probe succeeded
 *    (first read OK) — see §6.1 polling discipline.
 */
export interface PowerSource {
  readonly id: string;            // stable unique id, e.g. "cpu/rapl:package"
  readonly label: string;        // human label, e.g. "CPU (RAPL package)"
  readonly kind: SensorSourceKind;
  readonly sensorClass: SensorClass;
  /** Path(s) or tool name behind this source — shown by /power status. */
  readonly provenance: string;
  /** Set when a source has been disabled for the session (tool failure,
   *  session teardown); such sources are skipped by the poll loop. */
  disabled?: boolean;
  /** Last error (technical detail for /power status); null when healthy. */
  lastError: string | null;
  /** Last emitted watts (for /power status); null before first good poll. */
  readonly lastWatts: number | null;
  poll(nowMs: number): Promise<PowerReading | null>;
  /**
   * One-shot friendly warning for the loop to surface (per condition, at
   * most once); null when there is nothing to report. Technical detail
   * stays in lastError for /power status.
   */
  consumeWarning(): string | null;
  close(): void;
}

/** Result of the discovery phase, per hardware class. */
export interface DiscoveredSources {
  cpu: PowerSource[];   // usually one entry (first working CPU source)
  gpu: PowerSource[];   // zero entries when no GPU sensor is available
  /** Warnings collected during discovery (unreadable paths, etc.). */
  warnings: string[];
}
