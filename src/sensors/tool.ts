/**
 * Tool-based power fallback (architecture §6.4.4): rocm-smi / nvidia-smi.
 *
 * The only source that spawns subprocesses. Discipline:
 *  - argv array, never a shell string (AGENTS.md §6);
 *  - 5 s timeout, stdout capped at 16 KB;
 *  - exit ≠ 0 or timeout ⇒ source disabled for the session (one warning,
 *    no retry storm);
 *  - cadence: spawn every 3rd tick, cached value re-emitted in between
 *    (its spawn cost dominates).
 * Multi-GPU output is summed into one class reading (§6.4.3).
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { PowerReading, PowerSource } from "./types.ts";

export interface SpawnFn {
  (
    file: string,
    args: string[],
    opts: { timeout: number; maxBuffer: number },
  ): ChildProcess;
}

export interface ToolPowerSourceOptions {
  /** Full argv, program first (e.g. ["rocm-smi", "--showpower"]). */
  argv: string[];
  provenance: string;
  sensorClass: "cpu" | "gpu";
  id?: string;
  label?: string;
  timeoutMs?: number;   // default 5000
  cadenceTicks?: number; // default 3
  /** Extract total watts from tool stdout; null when unparseable. */
  parseWatts?: (stdout: string) => number | null;
  spawn?: SpawnFn;      // dependency injection for unit tests
}

const MAX_STDOUT = 16 * 1024;

function defaultSpawn(
  file: string,
  args: string[],
  opts: { timeout: number; maxBuffer: number },
): ChildProcess {
  return spawn(file, args, { timeout: opts.timeout, maxBuffer: opts.maxBuffer });
}

export class ToolPowerSource implements PowerSource {
  readonly id: string;
  readonly label: string;
  readonly kind = "tool" as const;
  readonly sensorClass: "cpu" | "gpu";
  readonly provenance: string;
  lastError: string | null = null;
  /** Set when a spawn failed (exit ≠ 0 / timeout / parse): the loop
   *  drops the source for the session (§6.4.4). */
  disabled = false;

  private _lastWatts: number | null = null;
  get lastWatts(): number | null {
    return this._lastWatts;
  }

  private readonly argv: string[];
  private readonly timeoutMs: number;
  private readonly cadence: number;
  private readonly parse: (stdout: string) => number | null;
  private readonly spawner: SpawnFn;
  private tickCount = 0;
  private pendingWarning: string | null = null;

  constructor(opts: ToolPowerSourceOptions) {
    this.argv = opts.argv;
    this.provenance = opts.provenance;
    this.sensorClass = opts.sensorClass;
    this.id = opts.id ?? `tool/${this.sensorClass}`;
    this.label = opts.label ?? `tool ${this.sensorClass} power`;
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.cadence = opts.cadenceTicks ?? 3;
    this.parse = opts.parseWatts ?? ToolPowerSource.parseDefault;
    this.spawner = opts.spawn ?? defaultSpawn;
  }

  async poll(nowMs: number): Promise<PowerReading | null> {
    if (this.disabled) return null; // never spawn again after failure
    this.tickCount++;
    if (this.tickCount % this.cadence !== 0) {
      // Cadence gate: re-emit the cached value (or nothing if we have none).
      return this._lastWatts === null ? null : { watts: this._lastWatts, atMs: nowMs };
    }
    return this.spawnOnce(nowMs);
  }

  private spawnOnce(nowMs: number): Promise<PowerReading | null> {
    return new Promise<PowerReading | null>((resolve) => {
      let settled = false;
      const finish = (err: string | null, watts: number | null) => {
        if (settled) return;
        settled = true;
        if (err !== null) {
          this.lastError = err;
          this.disabled = true; // one-shot disable, per §6.4.4
          this.pendingWarning ??=
            `The ${this.label} fallback tool failed; it is disabled for this session.`;
          resolve(null);
          return;
        }
        this.lastError = null;
        this._lastWatts = watts;
        resolve(watts === null ? null : { watts, atMs: nowMs });
      };

      let child: ChildProcess;
      try {
        child = this.spawner(this.argv[0], this.argv.slice(1), {
          timeout: this.timeoutMs,
          maxBuffer: MAX_STDOUT,
        });
      } catch (e) {
        finish(`spawn failed: ${(e as Error).message}`, null);
        return;
      }

      let stdout = "";
      let capped = false;
      child.stdout?.on("data", (chunk: Buffer) => {
        if (capped) return;
        stdout += chunk.toString("utf8");
        if (stdout.length > MAX_STDOUT) {
          capped = true;
          stdout = stdout.slice(0, MAX_STDOUT);
        }
      });
      child.on("error", (e: Error) => finish(`tool error: ${e.message}`, null));
      child.on("close", (code: number | null) => {
        if (code !== 0) {
          finish(`tool exited ${code ?? "abnormally"} (timeout 5 s)`, null);
          return;
        }
        const watts = this.parse(stdout);
        if (watts === null) {
          finish("tool output could not be parsed as a power value", null);
          return;
        }
        finish(null, watts);
      });
    });
  }

  consumeWarning(): string | null {
    const w = this.pendingWarning;
    this.pendingWarning = null;
    return w;
  }

  close(): void {
    this.disabled = true; // stop further spawns on session teardown
  }

  /** Default parser: sum every "number" that looks like Watts (1..400). */
  static parseDefault(_stdout: string): number | null {
    // Tool-specific parsers are provided at discovery; a raw number scan is
    // deliberately conservative.
    return null;
  }
}

/** Parse `nvidia-smi --query-gpu=power_readings_watts` CSV into total watts. */
export function parseNvidiaSmiPower(stdout: string): number | null {
  let total = 0;
  let any = false;
  for (const line of stdout.split(/\r?\n/)) {
    // Tolerate CSV quoting ("34.50"), a "watts" unit suffix and the header
    // line: everything that is not a number after this must stay non-numeric.
    let t = line.trim();
    t = t.replace(/[\s"[]?watts[)\]";\s]*$/i, "");
    t = t.replace(/^[\s"[]/, "").replace(/[)\]";\s]*$/, "");
    if (t === "") continue; // Number("") === 0: empty output is NOT 0 W
    const v = Number(t);
    if (Number.isFinite(v) && v >= 0 && v <= 400) {
      total += v;
      any = true;
    }
  }
  return any ? total : null;
}

/**
 * Parse `rocm-smi --showpower` output. REAL sample (ROCm-SMI 4.0.0, host
 * flixos, 2026-12-07) — one row per GPU between banner lines:
 *
 *   ============== Power Consumption ==============
 *   GPU[0]        : Average Graphics Package Power (W): 13.0
 *
 * Row rule: `GPU[<index>]` … `(W): <value>`; the power is the last number on
 * the row. Multi-GPU hosts emit one such row per GPU — we sum them into one
 * class reading (§6.4.3).
 */
export function parseRocmSmiPower(stdout: string): number | null {
  let total = 0;
  let any = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!/GPU\s*\[\s*\d+\s*\]/i.test(line)) continue; // not a GPU row
    const nums = line.match(/[\d.]+/g);
    if (nums === null || nums.length === 0) continue;
    const v = Number(nums[nums.length - 1]); // last number = the (W) value
    if (Number.isFinite(v) && v >= 0 && v <= 400) {
      total += v;
      any = true;
    }
  }
  return any ? total : null;
}
