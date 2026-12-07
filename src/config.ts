/**
 * ConfigStore — owns config.json inside the extension install dir (§8).
 * The directory is injected (see constructor): index.ts passes the dir of
 * its own module, so the file sits with the .ts sources at ~/.pi/agent/
 * extensions/pi-powercosts/ (or wherever the extension lives).
 *
 *  - First run: file absent ⇒ documented defaults written atomically
 *    (temp file + rename, 0600) and returned.
 *  - load(): parses + validates EVERY key; an invalid file throws
 *    ConfigError with a friendly reason (callers fall back to defaults and
 *    notify once — §8.1).
 *  - No code execution from config anywhere: it is plain data.
 */

import path from "node:path";

export interface Config {
  pricePerKwh: number;
  currency: string;
  pollIntervalMs: number;
  includeIdlePower: boolean;
  trackActiveTurns: boolean;
  displayFormat: "compact" | "detailed";
  /** Optional sysfs override: direct path to a RAPL `energy_uj` file. */
  cpuSensorPath?: string | null;
  /** Optional sysfs override: direct path to a hwmon `powerN_*` file. */
  gpuSensorPath?: string | null;
}

export const DEFAULT_CONFIG: Config = {
  pricePerKwh: 0.32,
  currency: "€",
  pollIntervalMs: 1000,
  includeIdlePower: true,
  trackActiveTurns: true,
  displayFormat: "compact",
  cpuSensorPath: null,
  gpuSensorPath: null,
};

export class ConfigError extends Error {
  /** Friendly, user-facing reason (no stack traces — AGENTS.md §6). */
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = "ConfigError";
    this.reason = reason;
  }
}

export type ValidationResult =
  | { ok: true; config: Config }
  | { ok: false; reason: string };

/** Strict validation of every key; the named reason is testable (§13). */
export function validateConfig(raw: unknown): ValidationResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "config must be a JSON object" };
  }
  const o = raw as Record<string, unknown>;

  const num = (k: string): number | null =>
    typeof o[k] === "number" && Number.isFinite(o[k]) ? o[k] : null;
  const bool = (k: string): boolean | null =>
    typeof o[k] === "boolean" ? o[k] : null;

  const price = num("pricePerKwh");
  if (price === null)
    return { ok: false, reason: 'pricePerKwh must be a finite number' };
  if (price < 0) return { ok: false, reason: "pricePerKwh must be >= 0" };

  if (typeof o.currency !== "string" || o.currency.length === 0 || o.currency.length > 8)
    return { ok: false, reason: "currency must be a non-empty string (<= 8 chars)" };

  const interval = num("pollIntervalMs");
  if (
    interval === null ||
    !Number.isInteger(interval) ||
    interval < 250 ||
    interval > 3_600_000
  )
    return {
      ok: false,
      reason: "pollIntervalMs must be an integer in [250, 3600000] ms",
    };

  if (typeof o.displayFormat !== "string" || o.displayFormat !== "compact" && o.displayFormat !== "detailed")
    return { ok: false, reason: 'displayFormat must be "compact" or "detailed"' };

  const includeIdle = bool("includeIdlePower");
  if (includeIdle === null)
    return { ok: false, reason: "includeIdlePower must be a boolean" };
  const trackTurns = bool("trackActiveTurns");
  if (trackTurns === null)
    return { ok: false, reason: "trackActiveTurns must be a boolean" };

  const sensorPath = (
    k: "cpuSensorPath" | "gpuSensorPath",
  ):
    | { ok: true; value: string | null }
    | { ok: false; reason: string } => {
    const v = o[k];
    if (v === undefined || v === null) return { ok: true, value: null };
    if (typeof v !== "string" || v.length === 0)
      return { ok: false, reason: `${k} must be a non-empty string or null` };
    if (!v.startsWith("/"))
      return { ok: false, reason: `${k} must be an absolute path` };
    return { ok: true, value: v };
  };
  const cpuSensorPath = sensorPath("cpuSensorPath");
  if (!cpuSensorPath.ok) return cpuSensorPath;
  const gpuSensorPath = sensorPath("gpuSensorPath");
  if (!gpuSensorPath.ok) return gpuSensorPath;

  return {
    ok: true,
    config: {
      pricePerKwh: price,
      currency: o.currency as string,
      pollIntervalMs: interval,
      includeIdlePower: includeIdle,
      trackActiveTurns: trackTurns,
      displayFormat: o.displayFormat as "compact" | "detailed",
      cpuSensorPath: cpuSensorPath.value,
      gpuSensorPath: gpuSensorPath.value,
    },
  };
}

export class ConfigStore {
  readonly path: string;

  /**
   * config.json lives DIRECTLY inside `dir` — the extension install dir.
   * `index.ts` passes `dirname(fileURLToPath(import.meta.url))` so the file
   * always sits next to the .ts sources wherever pi installed the extension;
   * tests pass a temp dir.
   */
  constructor(dir: string) {
    this.path = path.join(dir, "config.json");
  }

  async loadAndGenerateIfMissing(): Promise<Config> {
    try {
      return await this.load();
    } catch (e) {
      if (e instanceof ConfigError && /does not exist/i.test(e.reason)) {
        await this.save(DEFAULT_CONFIG);
        return { ...DEFAULT_CONFIG };
      }
      throw e;
    }
  }

  async load(): Promise<Config> {
    const m = await import("node:fs/promises");
    let text: string;
    try {
      text = await m.readFile(this.path, "utf8");
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new ConfigError(`config file does not exist: ${this.path}`);
      }
      throw new ConfigError(`config file is not readable: ${this.path}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new ConfigError(
        `config file is not valid JSON (${(e as Error).message.split("(")[0].trim()})`,
      );
    }
    const v = validateConfig(parsed);
    if (!v.ok) throw new ConfigError(`config is invalid: ${v.reason}`);
    return v.config;
  }

  async save(cfg: Config): Promise<void> {
    const m = await import("node:fs/promises");
    const v = validateConfig(cfg);
    if (!v.ok) throw new ConfigError(`cannot save invalid config: ${v.reason}`);
    // Strip undefined so the file only carries schema keys.
    const clean: Config = {
      ...DEFAULT_CONFIG,
      ...cfg,
      cpuSensorPath: cfg.cpuSensorPath ?? null,
      gpuSensorPath: cfg.gpuSensorPath ?? null,
    };
    const dir = path.dirname(this.path);
    await m.mkdir(dir, { recursive: true });
    // Atomic: temp file in the same directory + rename (§8.1), mode 0600.
    const tmp = `${this.path}.tmp-${process.pid}`;
    try {
      await m.writeFile(tmp, JSON.stringify(clean, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      await m.rename(tmp, this.path);
    } catch (e) {
      await m.unlink(tmp).catch(() => {});
      throw new ConfigError(
        `config file could not be written: ${(e as Error).message}`,
      );
    }
  }
}
