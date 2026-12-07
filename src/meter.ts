/**
 * EnergyMeter — the single owner of energy accounting.
 *
 * Integrates per-tick power samples into Wh/kWh and cost using the
 * rectangular rule (architecture §6.5). Accumulates in µWh so that 6+
 * decimals stay accurate at typical session magnitudes (§7.3).
 *
 * All mutation happens in tick()/reset()/boundary events; reads are
 * consistent snapshots (no torn state). No code path can produce
 * NaN/Infinity: only finite, non-negative watt values are integrated.
 */

export interface IdleActiveSplit {
  idleEnergyWh: number;    // energy attributed to idle time
  activeEnergyWh: number;  // energy attributed to active agent runs
}

export interface MeterState {
  energyWh: number;        // cumulative session total since last reset
  energyKwh: number;      // = energyWh / 1000
  /** Cost of the CONFIGURED cost basis (see includeIdlePower), in currency. */
  cost: number;
  /** Cost of the other basis, for /power status comparison. */
  costOtherBasis: number;
  idle: IdleActiveSplit;
  /** Energy of the last completed turn (Wh); frozen at turn_end. */
  lastTurnEnergyWh: number;
  /** Energy of the in-flight turn so far (Wh); 0 when no turn is open. */
  currentTurnEnergyWh: number;
  sessionDurationMs: number;   // wall time since reset (monotonic-anchored)
  sampleCount: number;         // total integrated samples (for /power status)
  /** Instantaneous watts per class; null when that class has no sample. */
  lastCpuWatts: number | null;
  lastGpuWatts: number | null;
  /** Last instantaneous total power (W); null if no source sampled. */
  lastTotalWatts: number | null;
  lastSampleAgeMs: number | null; // now - lastSampleAtMs, for staleness display
  errorCount: number;      // loop-level tick failures (§12.3)
  gapCount: number;        // suspend-gap ticks (§6.5)
}

export interface MeterOptions {
  pricePerKwh: number;
  /** When false, the cost basis is active energy only (§7.2 table). */
  includeIdlePower: boolean;
  /** When true, keep the active/idle split and last-turn metrics. */
  trackActiveTurns: boolean;
  /** Poll cadence; a Δt > 5× this marks a suspend-gap tick (§6.5). */
  pollIntervalMs: number;
}

/**
 * One power sample for one tick, per hardware class. `total` is the sum of
 * all available classes; a class is null when no source of that class
 * produced a reading this tick.
 */
export interface PowerSample {
  total: number | null;
  cpu: number | null;
  gpu: number | null;
}

export class EnergyMeter {
  private opts: MeterOptions;
  private anchorMs: number;          // reset()/constructor anchor
  private lastSampleMs: number | null; // last NON-NULL sample (clock ref)
  private energyUWh = 0;            // µWh accumulated (all energy)
  private activeEnergyUWh = 0;      // µWh accumulated while a run is active
  private lastTurnUWh = 0;          // frozen µWh of the last completed turn
  private currentTurnUWh = 0;       // µWh accumulated in the open turn
  private currentTurnStartMs: number | null;
  private runActive = false;
  private runStartMs: number | null;
  private sampleCount = 0;
  private errorCount = 0;
  private gapCount = 0;
  private lastCpuWatts: number | null = null;
  private lastGpuWatts: number | null = null;
  private lastTotalWatts: number | null = null;
  private lastSampleAtMs: number | null;

  constructor(opts: MeterOptions, nowMs: number) {
    this.opts = { ...opts };
    this.lastSampleMs = null;
    this.lastSampleAtMs = nowMs; // staleness reference = "now" at reset
    this.anchorMs = nowMs;
  }

  /** Integrate one total-power sample (Watts) since the previous tick. */
  tick(sample: PowerSample | null, nowMs: number): void {
    if (
      sample === null ||
      sample.total === null ||
      !Number.isFinite(sample.total) ||
      sample.total < 0
    ) {
      // No data this tick: NO energy accrual and the clock reference does not
      // advance (the next non-null sample integrates Δt to the last non-null
      // sample, using the NEW sample's watts — never 0 W, never stale).
      return;
    }
    const watts = sample.total;
    // Class values must also be finite/non-negative to keep the whole
    // state NaN/Infinity-free (display reads them directly).
    this.lastTotalWatts = watts;
    this.lastCpuWatts =
      sample.cpu === null || !Number.isFinite(sample.cpu) || sample.cpu < 0
        ? null
        : sample.cpu;
    this.lastGpuWatts =
      sample.gpu === null || !Number.isFinite(sample.gpu) || sample.gpu < 0
        ? null
        : sample.gpu;
    this.lastSampleAtMs = nowMs;
    this.sampleCount++;

    const dtMs = nowMs - (this.lastSampleMs ?? nowMs); // first tick: anchor only
    this.lastSampleMs = nowMs;
    if (dtMs <= 0) return; // monotonic clock: guard against equal timestamps

    if (dtMs > 5 * this.opts.pollIntervalMs) this.gapCount++;

    // Rectangular rule: P × Δt. µJ-free: W × h = Wh, stored in µWh.
    const deltaUWh = watts * (dtMs / 3_600_000) * 1_000_000;
    if (!Number.isFinite(deltaUWh) || deltaUWh < 0) return; // hygiene guard
    this.energyUWh += deltaUWh;

    if (this.runActive) this.activeEnergyUWh += deltaUWh;
    if (this.currentTurnStartMs !== null) this.currentTurnUWh += deltaUWh;
  }

  /** Agent-run boundary. Idempotency-guarded (§5.3): double start/end are no-ops. */
  startRun(nowMs: number): void {
    if (this.runActive) return; // continued/nested runs: extend, don't restart
    this.runActive = true;
    this.runStartMs = nowMs;
  }

  endRun(nowMs: number): void {
    if (!this.runActive) return;
    this.runActive = false;
    this.runStartMs = null;
  }

  /** Turn opened; energy from now on accrues into the in-flight turn. */
  turnStart(nowMs: number): void {
    if (this.currentTurnStartMs !== null) return; // nested turn: keep outer
    this.currentTurnStartMs = nowMs;
    this.currentTurnUWh = 0;
  }

  /**
   * Turn closed: freeze "energy between this run's turn_start and now" as
   * lastTurnEnergyWh. Only the last completed turn is kept (spec: "Last
   * Turn"); a newer turn shifts the previous value out.
   */
  turnEnd(nowMs: number): void {
    if (this.currentTurnStartMs === null) return;
    this.lastTurnUWh = this.currentTurnUWh;
    this.currentTurnStartMs = null;
    this.currentTurnUWh = 0;
  }

  /** Zeroes everything and re-anchors timestamps (§10 /power reset). */
  reset(nowMs: number): void {
    this.energyUWh = 0;
    this.activeEnergyUWh = 0;
    this.lastTurnUWh = 0;
    this.currentTurnUWh = 0;
    this.currentTurnStartMs = null;
    this.runActive = false;
    this.runStartMs = null;
    this.sampleCount = 0;
    this.gapCount = 0;
    this.lastCpuWatts = null;
    this.lastGpuWatts = null;
    this.lastTotalWatts = null;
    this.lastSampleMs = null;
    this.lastSampleAtMs = nowMs;
    this.anchorMs = nowMs;
  }

  /** Re-apply config values on /power reload (atomic config swap). */
  cloneOptions(opts: MeterOptions): void {
    this.opts = { ...opts };
  }

  recordTickError(): void {
    this.errorCount++;
  }

  isActive(): boolean {
    return this.runActive;
  }

  getState(nowMs: number): MeterState {
    const energyWh = this.energyUWh / 1_000_000;
    const energyKwh = energyWh / 1000;
    const activeWh = this.activeEnergyUWh / 1_000_000;
    const activeKwh = activeWh / 1000;
    // Cost basis: includeIdlePower ? session total : active energy (§7.2).
    const basisKwh = this.opts.includeIdlePower ? energyKwh : activeKwh;
    const otherKwh = this.opts.includeIdlePower ? activeKwh : energyKwh;
    return {
      energyWh,
      energyKwh,
      cost: basisKwh * this.opts.pricePerKwh,
      costOtherBasis: otherKwh * this.opts.pricePerKwh,
      idle: {
        idleEnergyWh: energyWh - activeWh,
        activeEnergyWh: activeWh,
      },
      lastTurnEnergyWh: this.lastTurnUWh / 1_000_000,
      currentTurnEnergyWh: this.currentTurnUWh / 1_000_000,
      sessionDurationMs: nowMs - this.anchorMs,
      sampleCount: this.sampleCount,
      lastCpuWatts: this.lastCpuWatts,
      lastGpuWatts: this.lastGpuWatts,
      lastTotalWatts: this.lastTotalWatts,
      lastSampleAgeMs:
        this.lastSampleAtMs === null ? null : nowMs - this.lastSampleAtMs,
      errorCount: this.errorCount,
      gapCount: this.gapCount,
    };
  }
}
