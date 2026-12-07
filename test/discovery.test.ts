/**
 * Sensor discovery tests (architecture §6.2/§6.4, findings F2/F4):
 * override short-circuit, multi-chip hwmon sum, one power file per chip,
 * skipped-chip warning, tool-fallback order and availability.
 *
 * I/O is fully injected: `read` = Map<path, string|Error> script, `readdir`
 * = Map<dir, entries[]>, `toolExists`/`spawn` = counters. No real sysfs,
 * no real process is ever spawned.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { discoverSources } from "../src/sensors/discovery.ts";
import { ToolPowerSource } from "../src/sensors/tool.ts";
import type { Config } from "../src/config.ts";
import type { PowerSource } from "../src/sensors/types.ts";

const cfg: Config = {
  pricePerKwh: 0.32,
  currency: "€",
  pollIntervalMs: 1000,
  includeIdlePower: true,
  trackActiveTurns: true,
  displayFormat: "compact",
  cpuSensorPath: null,
  gpuSensorPath: null,
};

/** Fake sysfs: files = Map<path, content|Error>, dirs = Map<dir, entries>. */
function makeFs(
  files: Record<string, string | Error> = {},
  dirs: Record<string, string[]> = {},
) {
  const powercapCalls: string[] = [];
  return {
    read: async (p: string): Promise<string> => {
      const v = files[p];
      if (v === undefined) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
      if (v instanceof Error) throw v;
      return v;
    },
    readdir: async (dir: string): Promise<string[]> => {
      if (dir === "/sys/class/powercap") powercapCalls.push(dir);
      const e = dirs[dir];
      if (e === undefined) throw Object.assign(new Error("no such dir"), { code: "ENOENT" });
      return e;
    },
    powercapCalls,
  };
}

test("override honored: RAPL source at exactly that path, no auto-detect reads", async () => {
  // The fake RAPL counter must be a plain integer (the hardened probe
  // rejects anything else).
  const fs = makeFs({
    "/sys/class/powercap/intel-rapl:0:0/energy_uj": "123456789",
    // Decoy that must NOT be read: another RAPL zone (auto-detect target,
    // must stay untouched by the override).
    "/sys/class/powercap/intel-rapl:0:0:0/energy_uj": "1",
  });
  const d = await discoverSources(
    {
      ...cfg,
      cpuSensorPath: "/sys/class/powercap/intel-rapl:0:0/energy_uj",
    },
    {
      read: fs.read,
      readdir: fs.readdir,
      toolExists: async () => false,
    },
  );
  assert.equal(d.cpu.length, 1);
  assert.equal(d.cpu[0].provenance, "/sys/class/powercap/intel-rapl:0:0/energy_uj");
  // Short-circuit proof: powercap was never listed (no auto-detect reads).
  assert.deepEqual(fs.powercapCalls, []);
});

test("override honored: hwmon CPU power file ⇒ hwmon source in µW (audit F3)", async () => {
  // The override class is chosen from the path: /sys/class/hwmon ⇒ an
  // INSTANTANEOUS µW value read as-is (13.2 W), never a µJ counter delta.
  const fs = makeFs({
    "/sys/class/hwmon/hwmon7/power1_input": "13200000",
  });
  const d = await discoverSources(
    {
      ...cfg,
      cpuSensorPath: "/sys/class/hwmon/hwmon7/power1_input",
    },
    { read: fs.read, readdir: fs.readdir, toolExists: async () => false },
  );
  assert.equal(d.cpu.length, 1);
  assert.equal(d.cpu[0].kind, "hwmon");
  assert.equal(d.cpu[0].sensorClass, "cpu");
  const r = await d.cpu[0].poll(0);
  assert.ok(r !== null);
  assert.equal(r.watts, 13.2);
});

test("override honored: hwmon path unreadable ⇒ named warning, auto-detect runs (audit F3)", async () => {
  const fs = makeFs(
    {
      "/sys/class/hwmon/hwmon7/power1_input": Object.assign(
        new Error("no such file"),
        { code: "ENOENT" },
      ),
      "/sys/class/powercap/intel-rapl:0:0/energy_uj": "999",
    },
    { "/sys/class/powercap": ["intel-rapl:0:0"] },
  );
  const d = await discoverSources(
    {
      ...cfg,
      cpuSensorPath: "/sys/class/hwmon/hwmon7/power1_input",
    },
    { read: fs.read, readdir: fs.readdir, toolExists: async () => false },
  );
  assert.ok(
    d.warnings.some(
      (w) => w.includes("/sys/class/hwmon/hwmon7/power1_input") && w.includes("auto-detecting"),
    ),
  );
  // Auto-detect still ran and won.
  assert.equal(d.cpu[0].provenance, "/sys/class/powercap/intel-rapl:0:0/energy_uj");
});

test("override in an unknown location ⇒ named warning, auto-detect runs (audit F3)", async () => {
  // Neither /sys/class/powercap nor /sys/class/hwmon: the file type is
  // undecidable, so refuse loudly instead of guessing the unit.
  const fs = makeFs(
    {
      "/elsewhere/power1_input": "13200000",
      "/sys/class/powercap/intel-rapl:0:0/energy_uj": "999",
    },
    { "/sys/class/powercap": ["intel-rapl:0:0"] },
  );
  const d = await discoverSources(
    {
      ...cfg,
      cpuSensorPath: "/elsewhere/power1_input",
    },
    { read: fs.read, readdir: fs.readdir, toolExists: async () => false },
  );
  assert.ok(
    d.warnings.some(
      (w) => w.includes("/elsewhere/power1_input") && w.includes("expected"),
    ),
  );
  assert.equal(d.cpu[0].provenance, "/sys/class/powercap/intel-rapl:0:0/energy_uj");
});

test("override broken: warning naming the override, then auto-detect runs", async () => {
  const fs = makeFs(
    {
      "/broken/energy_uj": Object.assign(new Error("no such file"), { code: "ENOENT" }),
      "/sys/class/powercap/intel-rapl:0:0/energy_uj": "999",
    },
    { "/sys/class/powercap": ["intel-rapl:0:0"] },
  );
  const d = await discoverSources(
    { ...cfg, cpuSensorPath: "/broken/energy_uj" },
    { read: fs.read, readdir: fs.readdir, toolExists: async () => false },
  );
  assert.ok(
    d.warnings.some((w) => w.includes("/broken/energy_uj") && w.includes("auto-detecting")),
  );
  // Auto-detect still ran and won.
  assert.equal(
    d.cpu[0].provenance,
    "/sys/class/powercap/intel-rapl:0:0/energy_uj",
  );
});

test("F2 regression: PATH-only rocm-smi (no /usr/bin) still yields the tool fallback", async () => {
  const fs = makeFs(); // empty sysfs tree: no RAPL, no hwmon at all
  const calls: string[] = [];
  const d = await discoverSources(cfg, {
    read: fs.read,
    readdir: fs.readdir,
    // Simulates a host where /usr/bin/rocm-smi does NOT exist but the tool
    // is on PATH (canonical ROCm install in /opt/rocm/bin).
    toolExists: async (t) => {
      calls.push(t);
      return t === "rocm-smi";
    },
  });
  assert.equal(d.gpu.length, 1);
  assert.equal(d.gpu[0].id, "tool/gpu");
  assert.equal(d.gpu[0].provenance, "rocm-smi --showpower");
  // rocm-smi found ⇒ nvidia-smi never probed (documented preference).
  assert.deepEqual(calls, ["rocm-smi"]);
});

test("hwmon GPU present: hwmon source wins, no tool probe, no warning", async () => {
  const fs = makeFs(
    {
      "/sys/class/hwmon/hwmon0/name": "amdgpu",
      "/sys/class/hwmon/hwmon0/power1_average": "100000000",
    },
    {
      "/sys/class/hwmon": ["hwmon0"],
      "/sys/class/hwmon/hwmon0": ["name", "power1_average"],
    },
  );
  let toolProbes = 0;
  const d = await discoverSources(cfg, {
    read: fs.read,
    readdir: fs.readdir,
    toolExists: async () => {
      toolProbes++;
      return true; // even if tools existed, hwmon must win without probing
    },
  });
  assert.equal(d.gpu.length, 1);
  assert.equal(d.gpu[0].kind, "hwmon");
  assert.equal(toolProbes, 0); // fallback order preserved
  // (The "no RAPL" CPU warning is expected from the empty powercap tree;)
  // the assertion is: nothing about the GPU.)
  assert.ok(!d.warnings.some((w) => w.toLowerCase().includes("gpu")));
});

test("F4: two amdgpu chips ⇒ ONE GPU source summing both power files", async () => {
  const fs = makeFs(
    {
      "/sys/class/hwmon/hwmon0/name": "amdgpu",
      "/sys/class/hwmon/hwmon0/power1_average": "100000000",
      "/sys/class/hwmon/hwmon1/name": "amdgpu",
      "/sys/class/hwmon/hwmon1/power1_average": "200000000",
    },
    {
      "/sys/class/hwmon": ["hwmon0", "hwmon1"],
      "/sys/class/hwmon/hwmon0": ["name", "power1_average"],
      "/sys/class/hwmon/hwmon1": ["name", "power1_average"],
    },
  );
  const d = await discoverSources(cfg, {
    read: fs.read,
    readdir: fs.readdir,
    toolExists: async () => false,
  });
  assert.equal(d.gpu.length, 1);
  const src = d.gpu[0];
  // One source, both files in provenance — the source sums them (§6.4.3).
  assert.ok(src.provenance.includes("/sys/class/hwmon/hwmon0/power1_average"));
  assert.ok(src.provenance.includes("/sys/class/hwmon/hwmon1/power1_average"));
  // End-to-end: the source really sums both files.
  const r = await src.poll(1000);
  assert.ok(r !== null);
  // 100e6 µW + 200e6 µW = 300e6 µW = 300 W.
  assert.equal(r.watts, 300);
});

test("F4: one chip readable + one chip without power file ⇒ one path + one warning naming it", async () => {
  const fs = makeFs(
    {
      "/sys/class/hwmon/hwmon0/name": "amdgpu",
      "/sys/class/hwmon/hwmon0/power1_average": "100000000",
      // hwmon1: matched name, but NO power file at all.
      "/sys/class/hwmon/hwmon1/name": "amdgpu",
    },
    {
      "/sys/class/hwmon": ["hwmon0", "hwmon1"],
      "/sys/class/hwmon/hwmon0": ["name", "power1_average"],
      "/sys/class/hwmon/hwmon1": ["name"],
    },
  );
  const d = await discoverSources(cfg, {
    read: fs.read,
    readdir: fs.readdir,
    toolExists: async () => false,
  });
  assert.equal(d.gpu.length, 1);
  assert.equal(d.gpu[0].provenance, "/sys/class/hwmon/hwmon0/power1_average");
  assert.equal(d.warnings.filter((w) => w.includes("hwmon1")).length, 1);
});

test("F4: zero chips ⇒ gpu: [] with no warning (a host without a GPU is normal)", async () => {
  const fs = makeFs();
  const d = await discoverSources(cfg, {
    read: fs.read,
    readdir: fs.readdir,
    toolExists: async () => false,
  });
  assert.equal(d.gpu.length, 0);
  // The "no RAPL" CPU warning is expected from the empty powercap tree; the
  // assertion is: NO GPU warning — a host without a GPU is not a problem.
  assert.ok(!d.warnings.some((w) => w.toLowerCase().includes("gpu")));
});

test("F4: CPU hwmon fallback sums cpu_thermal AND k10temp chips", async () => {
  const fs = makeFs(
    {
      "/sys/class/hwmon/hwmon0/name": "cpu_thermal",
      "/sys/class/hwmon/hwmon0/power1_input": "100000000",
      "/sys/class/hwmon/hwmon1/name": "k10temp",
      "/sys/class/hwmon/hwmon1/power1_input": "50000000",
    },
    {
      "/sys/class/hwmon": ["hwmon0", "hwmon1"],
      "/sys/class/hwmon/hwmon0": ["name", "power1_input"],
      "/sys/class/hwmon/hwmon1": ["name", "power1_input"],
    },
  );
  const d = await discoverSources(cfg, {
    read: fs.read,
    readdir: fs.readdir,
    toolExists: async () => false,
  });
  // No RAPL counter in the tree ⇒ the warning about it is expected, but
  // the hwmon CPU fallback must still build the summed source.
  assert.equal(d.cpu.length, 1);
  const src = d.cpu[0];
  assert.ok(src.provenance.includes("/sys/class/hwmon/hwmon0/power1_input"));
  assert.ok(src.provenance.includes("/sys/class/hwmon/hwmon1/power1_input"));
  const r = await src.poll(1000);
  assert.ok(r !== null);
  assert.equal(r.watts, 150);
});

test("probeFile guard: \"N/A\" and \"123abc\" are not valid sensor values", async () => {
  // A driver-busy file reads "N/A"; a half-written file reads "123abc".
  // Neither may be probed OK — discovery must refuse to build a source on
  // them (the override-broken path proves the refusal: auto-detect runs).
  const fs = makeFs(
    { "/na/energy_uj": "N/A", "/junk/energy_uj": "123abc" },
    {},
  );
  for (const p of ["/na/energy_uj", "/junk/energy_uj"]) {
    const d = await discoverSources(
      { ...cfg, cpuSensorPath: p },
      { read: fs.read, readdir: fs.readdir, toolExists: async () => false },
    );
    // Override rejected (warning present), CPU falls through to auto-detect,
    // finds nothing ⇒ no source.
    assert.equal(d.cpu.length, 0);
    assert.ok(d.warnings.some((w) => w.includes(p)));
  }
});

test("tool fallback: no hwmon + no tools ⇒ gpu: [] (no warning: common case)", async () => {
  const fs = makeFs();
  const d = await discoverSources(cfg, {
    read: fs.read,
    readdir: fs.readdir,
    toolExists: async () => false,
  });
  assert.equal(d.gpu.length, 0);
  assert.ok(!d.warnings.some((w) => w.toLowerCase().includes("gpu")));
});

test("tool fallback: both tools present ⇒ rocm-smi only (documented preference)", async () => {
  const fs = makeFs();
  const calls: string[] = [];
  const d = await discoverSources(cfg, {
    read: fs.read,
    readdir: fs.readdir,
    toolExists: async (t) => {
      calls.push(t);
      return true;
    },
  });
  assert.equal(d.gpu.length, 1);
  assert.equal(d.gpu[0].provenance, "rocm-smi --showpower");
  assert.deepEqual(calls, ["rocm-smi"]);
});

test("tool fallback: rocm-smi absent, nvidia-smi present ⇒ nvidia-smi source", async () => {
  const fs = makeFs();
  const d = await discoverSources(cfg, {
    read: fs.read,
    readdir: fs.readdir,
    toolExists: async (t) => t === "nvidia-smi",
  });
  assert.equal(d.gpu.length, 1);
  assert.equal(d.gpu[0].provenance, "nvidia-smi --query-gpu=power_readings_watts");
  assert.ok(d.gpu[0] instanceof ToolPowerSource);
});

test("CPU auto-detect chain: RAPL readable ⇒ no CPU hwmon source even with fake CPU chips", async () => {
  // The fake tree contains a valid cpu_thermal chip. With a readable RAPL
  // counter the CPU class must short-circuit at RAPL — the hwmon CPU chip
  // stays unused (no CPU hwmon source is built).
  const fs = makeFs(
    {
      "/sys/class/powercap/intel-rapl:0:0/energy_uj": "1000000000",
      "/sys/class/hwmon/hwmon0/name": "cpu_thermal",
      "/sys/class/hwmon/hwmon0/power1_input": "100000000",
    },
    {
      "/sys/class/powercap": ["intel-rapl:0:0"],
      "/sys/class/hwmon": ["hwmon0"],
      "/sys/class/hwmon/hwmon0": ["name", "power1_input"],
    },
  );
  const d = await discoverSources(cfg, {
    read: fs.read,
    readdir: fs.readdir,
    toolExists: async () => false,
  });
  assert.equal(d.cpu.length, 1);
  assert.equal(d.cpu[0].kind, "rapl");
  // GPU class ran against the same fake tree: cpu_thermal is not a GPU
  // chip name ⇒ no GPU source.
  assert.equal(d.gpu.length, 0);
});

test("RAPL system-zone selection: only the system zone path is used", async () => {
  // Fake mainline layout: one system zone + one package zone. The source
  // must contain ONLY the system zone (package zones would double-count).
  const fs = makeFs(
    {
      "/sys/class/powercap/intel-rapl:0:0/energy_uj": "1000000000",
      "/sys/class/powercap/intel-rapl:0:0:0/energy_uj": "500000000",
    },
    { "/sys/class/powercap": ["intel-rapl:0:0", "intel-rapl:0:0:0"] },
  );
  const d = await discoverSources(cfg, {
    read: fs.read,
    readdir: fs.readdir,
    toolExists: async () => false,
  });
  assert.equal(d.cpu.length, 1);
  const prov: string = d.cpu[0].provenance;
  assert.equal(prov, "/sys/class/powercap/intel-rapl:0:0/energy_uj");
  assert.ok(!prov.includes(":0:0:0"));
});

test("discovery is deterministic given the same fs tree", async () => {
  const mk = () =>
    makeFs(
      {
        "/sys/class/powercap/intel-rapl:0:0/energy_uj": "1",
        "/sys/class/hwmon/hwmon0/name": "amdgpu",
        "/sys/class/hwmon/hwmon0/power1_average": "1",
      },
      {
        "/sys/class/powercap": ["intel-rapl:0:0"],
        "/sys/class/hwmon": ["hwmon0"],
        "/sys/class/hwmon/hwmon0": ["name", "power1_average"],
      },
    );
  const a = await discoverSources(cfg, {
    read: mk().read, readdir: mk().readdir, toolExists: async () => false,
  });
  const b = await discoverSources(cfg, {
    read: mk().read, readdir: mk().readdir, toolExists: async () => false,
  });
  assert.deepEqual(
    [...a.cpu, ...a.gpu].map((s: PowerSource) => s.provenance),
    [...b.cpu, ...b.gpu].map((s) => s.provenance),
  );
});
