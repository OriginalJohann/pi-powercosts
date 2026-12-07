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
  /** Injectable for tests: fake sysfs tree without touching the real one. */
  readdir?: (dir: string) => Promise<string[]>;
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

/**
 * Tool availability = "spawnable within 2 s". We EXECUTE the probe instead
 * of stat-ing a fixed path (`/usr/bin/<tool>`): that path check silently
 * misses canonical ROCm installs (/opt/rocm/bin/rocm-smi), multi-user
 * layouts and PATH-only installs, which previously disabled the GPU tool
 * fallback without any warning (finding F2). Executing is the only probe
 * that is definitionally consistent with the poll-time spawn — PATH,
 * permissions and resolution can never disagree. `--version` is supported
 * by both supported tools. Cost: one process per (re)discover, bounded
 * 2 s, only reached when hwmon failed; spawnSync blocks the event loop at
 * most 2 s in that case (once per session, acceptable, documented here).
 */
async function defaultToolExists(tool: string): Promise<boolean> {
  try {
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(tool, ["--version"], { timeout: 2000, stdio: "ignore" });
    // r.error set ⇒ ENOENT/EACCES (not usable). Present but refusing
    // --version (exit != 0, no error) ⇒ still present: the real poll uses
    // the tool's own argv and parses stdout.
    return r.error === undefined;
  } catch {
    return false;
  }
}

/**
 * Probe: read a file once and check the whole (trimmed) content is a
 * power/counter value: an optional sign, digits, optional decimals.
 * Rejects "N/A", "123abc", "" so a half-written or driver-busy file can
 * never be mistaken for a sensor (guard hardened in F4).
 */
async function probeFile(
  read: FileReadFn,
  path: string,
): Promise<{ ok: boolean; reason?: string }> {
  try {
    const text = (await read(path)).trim();
    if (!/^-?\d+(\.\d+)?$/.test(text)) return { ok: false, reason: "not a number" };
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
 * Find ALL hwmon chip dirs whose `name` is in `names` (multi-GPU hosts have
 * one chip dir per GPU package; §6.4.3 sums them into one reading).
 * (Discovery is the only place that lists directories — §6.2.)
 * One power file per chip: a chip is a package, and its other `powerN`
 * files are sub-package splits of the SAME package — summing them would
 * double-count. Rule documented here; revisit if a driver ever exposes
 * multiple top-level package power files.
 */
async function findHwmonChips(
  readdir: (d: string) => Promise<string[]>,
  read: FileReadFn,
  names: Set<string>,
  prefer: string[],
  warnings: string[],
): Promise<{ chip: string; powers: string[] }[]> {
  const chips = await listDir(readdir, HWMON_DIR);
  const out: { chip: string; powers: string[] }[] = [];
  for (const chip of chips) {
    if (!chip.startsWith("hwmon")) continue;
    const dir = `${HWMON_DIR}/${chip}`;
    let name: string | null = null;
    try {
      // Injected read (fs/promises in production): keeps the whole fake
      // sysfs tree in one place and makes the chip listing unit-testable.
      name = (await read(`${dir}/name`)).trim();
    } catch {
      continue; // unreadable chip: skip
    }
    if (name === null || !names.has(name)) continue;
    // First readable of the verified file preference order.
    const entries = await listDir(readdir, dir);
    let power: string | null = null;
    for (const want of prefer) {
      if (entries.includes(want)) {
        const p = `${dir}/${want}`;
        if ((await probeFile(read, p)).ok) { power = p; break; }
      }
    }
    if (power === null) {
      // The chip matched but exposes no readable power file: a silent
      // partial sum would hide a missing GPU from the total (the F2
      // failure mode), so name it once (spec §12.1: technical detail in
      // the warning; the one-shot loop notice covers it).
      warnings.push(
        `found ${name} chip ${chip} but no readable power file; its power is not counted.`,
      );
      continue;
    }
    out.push({ chip: dir, powers: [power] });
  }
  return out;
}

async function discoverCpu(
  cfg: Config,
  read: FileReadFn,
  readdir: (d: string) => Promise<string[]>,
  warnings: string[],
): Promise<PowerSource[]> {
  // 1) Override (R1/§6.4.5): the user points at THE file. The source CLASS
  //    is chosen from the path (audit F3): a RAPL energy_uj is a CUMULATIVE
  //    µJ counter (differenced by RaplSource); a hwmon powerN_* is an
  //    INSTANTANEOUS µW value (read as-is by HwmonPowerSource). The old
  //    code always built a RaplSource, so an hwmon power file (near-constant
  //    value) silently yielded ≈ 0 W — a unit trap with no warning.
  if (cfg.cpuSensorPath) {
    const p = cfg.cpuSensorPath;
    if (p.startsWith("/sys/class/hwmon/")) {
      const probe = await probeFile(read, p);
      if (probe.ok) {
        return [
          new HwmonPowerSource({
            paths: [p],
            provenance: p,
            sensorClass: "cpu",
            read,
          }),
        ];
      }
      warnings.push(
        `Configured CPU sensor path ${p} is not usable (${probe.reason}); auto-detecting instead.`,
      );
    } else if (p.startsWith("/sys/class/powercap/")) {
      const probe = await probeFile(read, p);
      if (probe.ok) {
        return [
          new RaplSource({
            paths: [p],
            provenance: p,
            read,
          }),
        ];
      }
      warnings.push(
        `Configured CPU sensor path ${p} is not usable (${probe.reason}); auto-detecting instead.`,
      );
    } else {
      warnings.push(
        `Configured CPU sensor path ${p} is not usable (expected a /sys/class/powercap …/energy_uj RAPL file or a /sys/class/hwmon powerN_* file); auto-detecting instead.`,
      );
    }
  }

  // 2) RAPL auto-detect: /sys/class/powercap/intel-rapl:*/energy_uj.
  const entries = await listDir(readdir, POWERCAP_DIR);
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
  //    Sum every matching chip's package power file into one source (§6.4.3).
  const chips = await findHwmonChips(
    readdir,
    read,
    CPU_CHIP_NAMES,
    ["power1_input", "power1_average"],
    warnings,
  );
  const cpuPaths = chips.flatMap((c) => c.powers);
  if (cpuPaths.length > 0) {
    return [
      new HwmonPowerSource({
        paths: cpuPaths,
        provenance: cpuPaths.join(", "),
        sensorClass: "cpu",
        read,
      }),
    ];
  }
  return [];
}

async function discoverGpu(
  cfg: Config,
  read: FileReadFn,
  readdir: (d: string) => Promise<string[]>,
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
      `Configured GPU sensor path ${cfg.gpuSensorPath} is not usable (${probe.reason}); auto-detecting instead.`,
    );
  }

  // 2) hwmon amdgpu / i915 — sum every chip's package power file into one
  //    source (multi-GPU hosts; §6.4.3).
  const chips = await findHwmonChips(
    readdir,
    read,
    GPU_CHIP_NAMES,
    ["power1_average", "power1_input"],
    warnings,
  );
  const gpuPaths = chips.flatMap((c) => c.powers);
  if (gpuPaths.length > 0) {
    return [
      new HwmonPowerSource({
        paths: gpuPaths,
        provenance: gpuPaths.join(", "),
        sensorClass: "gpu",
        read,
      }),
    ];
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
  const readdir = deps.readdir ?? defaultReaddir;
  const toolExists = deps.toolExists ?? defaultToolExists;
  const warnings: string[] = [];
  const cpu = await discoverCpu(cfg, read, readdir, warnings);
  const gpu = await discoverGpu(cfg, read, readdir, toolExists, deps.spawn, warnings);
  return { cpu, gpu, warnings };
}
