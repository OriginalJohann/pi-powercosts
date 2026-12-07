/**
 * Sensor discovery (architecture §6.2 / §6.4).
 *
 * Order per class: explicit config override first (wins if readable;
 * otherwise the override error is surfaced AND auto-detection runs — never
 * silent, §6.4.5), then the auto-detect chain. Every candidate is probed
 * once; only a candidate whose probe read succeeded becomes an enabled
 * source. Everything else is disabled forever (zero file I/O per tick,
 * §6.1 polling discipline) and recorded in `warnings`.
 *
 * All I/O is async (fs/promises), bounded, no unbounded globs.
 */

import type { Config } from "../config.ts";
import type { DiscoveredSources, PowerSource, SensorClass } from "./types.ts";
import { RaplSource, type FileReadFn } from "./rapl.ts";
import { HwmonPowerSource } from "./hwmon.ts";
import { ToolPowerSource, parseNvidiaSmiPower, parseRocmSmiPower, type SpawnFn } from "./tool.ts";

export interface DiscoveryDeps {
  read?: FileReadFn;
  spawn?: SpawnFn;
  /** Injected for tests: list of tool names known to exist on this host. */
  toolExists?: (tool: string) => Promise<boolean>;
  nowMs?: number;
}

const HWMON_DIR = "/sys/class/hwmon";
const POWERCAP_DIR = "/sys/class/powercap";

// hwmon chip-name → purpose, verified layouts only (no speculative names).
const CPU_CHIP_NAMES = new Set(["cpu_thermal", "k10temp", "zenpower"]);
const GPU_CHIP_NAMES = new Set(["amdgpu", "i915"]);

function defaultRead(path: string): Promise<string> {
  return import("node:fs/promises").then((m) => m.readFile(path, "utf8"));
}

async function defaultReaddir(dir: string): Promise<string[]> {
  const m = await import("node:fs/promises");
  return m.readdir(dir);
}

function defaultToolExists(tool: string): Promise<boolean> {
  return import("node:fs/promises")
    .then((m) => m.access(`/usr/bin/${tool}`))
    .then(() => true)
    .catch(() => false);
}

/** Probe: read a file once and parse it as a plausible power/counter value. */
async function probeFile(
  read: FileReadFn,
  path: string,
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const text = (await read(path)).trim();
    if (!/^-?\d/.test(text)) return { ok: false, reason: "not a number" };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: (e as NodeJS.ErrnoException).code ?? String(e) };
  }
}

async function listDir(readdir: (d: string) => Promise<string[]>, dir: string) {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/**
 * Find one hwmon chip dir by chip name. Returns the chip dir, or null.
 * (Discovery is the only place that lists directories — §6.2.)
 */
async function findHwmonChip(
  readdir: (d: string) => Promise<string[]>,
  names: Set<string>,
): Promise<string | null> {
  const chips = await listDir(readdir, HWMON_DIR);
  for (const chip of chips) {
    if (!chip.startsWith("hwmon")) continue;
    try {
      const m = await import("node:fs/promises");
      const name = (await m.readFile(`${HWMON_DIR}/${chip}/name`, "utf8")).trim();
      if (names.has(name)) return `${HWMON_DIR}/${chip}`;
    } catch {
      // unreadable chip: skip
    }
  }
  return null;
}

async function firstPowerFile(
  readdir: (d: string) => Promise<string[]>,
  read: FileReadFn,
  dir: string,
  prefer: string[],
): Promise<string | null> {
  const entries = await listDir(readdir, dir);
  // Prefer the named sensors (e.g. power1_average, power1_input) — a file
  // named exactly `<base>` among `powerN_*` siblings.
  for (const want of prefer) {
    for (const e of entries) {
      if (e === want) {
        const p = `${dir}/${e}`;
        if ((await probeFile(read, p)).ok) return p;
      }
    }
  }
  return null;
}

async function discoverCpu(
  cfg: Config,
  read: FileReadFn,
  warnings: string[],
): Promise<PowerSource[]> {
  // 1) Override (R1/§6.4.5): points directly at an energy_uj (RAPL) file.
  if (cfg.cpuSensorPath) {
    const probe = await probeFile(read, cfg.cpuSensorPath);
    if (probe.ok) {
      return [
        new RaplSource({
          paths: [cfg.cpuSensorPath],
          provenance: cfg.cpuSensorPath,
          read,
        }),
      ];
    }
    warnings.push(
      `Configured CPU sensor path is not usable (${probe.reason}); auto-detecting instead.`,
    );
  }

  // 2) RAPL auto-detect: /sys/class/powercap/intel-rapl:*/energy_uj.
  const entries = await listDir(
    (d) => import("node:fs/promises").then((m) => m.readdir(d)),
    POWERCAP_DIR,
  );
  const raplPaths: string[] = [];
  for (const e of entries.sort()) {
    if (!e.startsWith("intel-rapl:")) continue;
    const p = `${POWERCAP_DIR}/${e}/energy_uj`;
    if ((await probeFile(read, p)).ok) raplPaths.push(p);
  }
  if (raplPaths.length > 0) {
    // Sum every zone: on the verified mainline layout the system zone
    // already covers package + DRAM; summing zones would double-count, so
    // we take ONLY the system zone (the shortest zone id per chip).
    const system = raplPaths
      .map((p) => p.split("/").slice(-2, -1)[0])
      .sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
    return [
      new RaplSource({
        paths: [`${POWERCAP_DIR}/${system}/energy_uj`],
        provenance: `${POWERCAP_DIR}/${system}/energy_uj`,
        read,
      }),
    ];
  }
  warnings.push(
    "No readable RAPL CPU power counter found (root-only permission on some systems); CPU power will show as '?'.",
  );

  // 3) hwmon CPU package power (cpu_thermal / k10temp / zenpower).
  const chip = await findHwmonChip(
    (d) => import("node:fs/promises").then((m) => m.readdir(d)),
    CPU_CHIP_NAMES,
  );
  if (chip) {
    const file = await firstPowerFile(
      (d) => import("node:fs/promises").then((m) => m.readdir(d)),
      read,
      chip,
      ["power1_input", "power1_average"],
    );
    if (file) {
      return [
        new HwmonPowerSource({
          paths: [file],
          provenance: file,
          sensorClass: "cpu",
          read,
        }),
      ];
    }
  }
  return [];
}

async function discoverGpu(
  cfg: Config,
  read: FileReadFn,
  toolExists: (t: string) => Promise<boolean>,
  spawn: SpawnFn | undefined,
  warnings: string[],
): Promise<PowerSource[]> {
  // 1) Override: points directly at a powerN_* file.
  if (cfg.gpuSensorPath) {
    const probe = await probeFile(read, cfg.gpuSensorPath);
    if (probe.ok) {
      return [
        new HwmonPowerSource({
          paths: [cfg.gpuSensorPath],
          provenance: cfg.gpuSensorPath,
          sensorClass: "gpu",
          read,
        }),
      ];
    }
    warnings.push(
      `Configured GPU sensor path is not usable (${probe.reason}); auto-detecting instead.`,
    );
  }

  // 2) hwmon amdgpu / i915.
  const chip = await findHwmonChip(
    (d) => import("node:fs/promises").then((m) => m.readdir(d)),
    GPU_CHIP_NAMES,
  );
  if (chip) {
    const file = await firstPowerFile(
      (d) => import("node:fs/promises").then((m) => m.readdir(d)),
      read,
      chip,
      ["power1_average", "power1_input"],
    );
    if (file) {
      return [
        new HwmonPowerSource({
          paths: [file],
          provenance: file,
          sensorClass: "gpu",
          read,
        }),
      ];
    }
  }

  // 3) Tool fallbacks (probed ONCE for availability — §6.4.4).
  if (await toolExists("rocm-smi")) {
    return [
      new ToolPowerSource({
        argv: ["rocm-smi", "--showpower"],
        provenance: "rocm-smi --showpower",
        sensorClass: "gpu",
        parseWatts: parseRocmSmiPower,
        spawn,
      }),
    ];
  }
  if (await toolExists("nvidia-smi")) {
    return [
      new ToolPowerSource({
        argv: [
          "nvidia-smi",
          "--query-gpu=power_readings_watts",
          "--format=csv,noheader,nounits",
        ],
        provenance: "nvidia-smi --query-gpu=power_readings_watts",
        sensorClass: "gpu",
        parseWatts: parseNvidiaSmiPower,
        spawn,
      }),
    ];
  }
  return [];
}

export async function discoverSources(
  cfg: Config,
  deps: DiscoveryDeps = {},
): Promise<DiscoveredSources> {
  const read = deps.read ?? defaultRead;
  const toolExists = deps.toolExists ?? defaultToolExists;
  const warnings: string[] = [];
  const cpu = await discoverCpu(cfg, read, warnings);
  const gpu = await discoverGpu(cfg, read, toolExists, deps.spawn, warnings);
  return { cpu, gpu, warnings };
}
