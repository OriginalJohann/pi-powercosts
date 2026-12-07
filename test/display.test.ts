/**
 * Display tests (architecture §13): the exact footer strings from the
 * spec examples, the 48-cell cap, degradation states, cost/energy
 * formatting, and a well-formed status report.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  formatFooter,
  formatWatts,
  formatEnergy,
  formatEnergyKwh,
  formatCost,
  formatNumber,
  formatStatusReport,
} from "../src/display.ts";
import { EnergyMeter } from "../src/meter.ts";
import type { Config } from "../src/config.ts";
import type { DiscoveredSources } from "../src/sensors/types.ts";
import { FakeSource } from "./fixtures/fake-source.ts";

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

/**
 * Drive a real meter to: total 245 W (CPU 45 + GPU 200), 42 Wh, 0.013 €.
 * The t=0 tick only anchors, so 101 ticks: first at 0 (0 Wh), 99 × 1 s at
 * 1512 W (each 0.42 Wh = 41.58 Wh), last at 1 s at 245 W (245/3600 Wh).
 * Total 41.845… Wh ⇒ "0.042 kWh" / "42.0 Wh" / "0.013 €" on display.
 */
function meterAtSpecExample(): EnergyMeter {
  const m = new EnergyMeter(
    { pricePerKwh: 0.32, includeIdlePower: true, trackActiveTurns: true, pollIntervalMs: 1000 },
    0,
  );
  for (let t = 0; t <= 99; t++) {
    m.tick({ total: 1512, cpu: 45, gpu: 1467 }, t * 1000);
  }
  m.tick({ total: 245, cpu: 45, gpu: 200 }, 100 * 1000);
  return m;
}

test("spec example (compact): ⚡ 245W | 0.042 kWh | 0.013 €", () => {
  const m = meterAtSpecExample();
  const s = m.getState(101 * 1000);
  assert.ok(Math.abs(s.energyWh - (41.58 + 245 / 3600)) < 1e-9);
  assert.equal(formatFooter(s, cfg, false), "⚡ 245W | 0.042 kWh | 0.013 €");
});

test("detailed footer: CPU 45W + GPU 200W | Wh + cost (spec §9.2 shape)", () => {
  const m = meterAtSpecExample();
  const s = m.getState(101 * 1000);
  const d: Config = { ...cfg, displayFormat: "detailed" };
  assert.equal(
    formatFooter(s, d, false),
    "⚡ CPU 45W + GPU 200W | 41.6 Wh | 0.013 €",
  );
});

test("CPU missing: compact shows ? and (gpu) marker; detailed shows CPU ?", () => {
  const m = new EnergyMeter(
    { pricePerKwh: 0.32, includeIdlePower: true, trackActiveTurns: true, pollIntervalMs: 1000 },
    0,
  );
  m.tick({ total: 200, cpu: null, gpu: 200 }, 0);
  m.tick({ total: 200, cpu: null, gpu: 200 }, 1000); // 200/3600 Wh
  const s = m.getState(2000);
  // Total is known (GPU 200 W) ⇒ compact shows 200W with the (gpu) marker.
  assert.equal(
    formatFooter(s, cfg, false),
    `⚡ 200W (gpu) | ${formatEnergyKwh(200 / 3600)} | ${formatCost((200 / 3600 / 1000) * 0.32, "€")}`,
  );
  const d: Config = { ...cfg, displayFormat: "detailed" };
  assert.ok(
    formatFooter(s, d, false).startsWith("⚡ CPU ? + GPU "),
  );
});

test("no sensor: compact ⚡ n/a, detailed ⚡ no sensors", () => {
  const m = new EnergyMeter(
    { pricePerKwh: 0.32, includeIdlePower: true, trackActiveTurns: true, pollIntervalMs: 1000 },
    0,
  );
  m.tick(null, 0);
  const s = m.getState(1000);
  assert.equal(formatFooter(s, cfg, true), "⚡ n/a");
  assert.equal(formatFooter(s, { ...cfg, displayFormat: "detailed" }, true), "⚡ no sensors");
});

test("first sample pending: watts ?, zero energy, zero cost (not n/a)", () => {
  const m = new EnergyMeter(
    { pricePerKwh: 0.32, includeIdlePower: true, trackActiveTurns: true, pollIntervalMs: 1000 },
    0,
  );
  const s = m.getState(0);
  assert.equal(formatFooter(s, cfg, false), "⚡ ? | 0.000 kWh | 0.000 €");
  assert.equal(formatFooter(s, { ...cfg, displayFormat: "detailed" }, false),
    "⚡ CPU ? + GPU ? | 0.0 Wh | 0.000 €");
});

test("stale: last sample > 3× interval ⇒ (stale) suffix", () => {
  const m = meterAtSpecExample();
  m.tick({ total: 245, cpu: 45, gpu: 200 }, 101 * 1000);
  const fresh = formatFooter(m.getState(101 * 1000), cfg, false);
  const stale = formatFooter(m.getState(105 * 1000), cfg, false);
  assert.ok(!fresh.includes("stale"));
  assert.ok(stale.endsWith("(stale)"));
});

test("footer is capped at 48 visible cells (… replacement)", () => {
  const m = meterAtSpecExample();
  const s = m.getState(101 * 1000);
  const d: Config = { ...cfg, displayFormat: "detailed", currency: "€" };
  const out = formatFooter(s, d, false);
  assert.ok(Array.from(out).length <= 48);
  assert.ok(out.endsWith("…") || Array.from(out).length < 48);
});

test("formatWatts: integer ≥10, one decimal <10, ? for null", () => {
  assert.equal(formatWatts(245), "245W");
  assert.equal(formatWatts(9.6), "9.6W");
  assert.equal(formatWatts(null), "?");
  assert.equal(formatWatts(Number.NaN), "?");
});

test("formatEnergy / formatEnergyKwh: Wh under 100, kWh at/above; compact always kWh", () => {
  assert.equal(formatEnergy(42), "42.0 Wh");
  assert.equal(formatEnergy(99.95), "100.0 Wh"); // rounds up at the boundary
  assert.equal(formatEnergy(1234), "1.234 kWh");
  assert.equal(formatEnergyKwh(42), "0.042 kWh");
});

test("formatCost: 3 decimals < 1, 2 decimals ≥ 1", () => {
  assert.equal(formatCost(0.01344, "€"), "0.013 €");
  assert.equal(formatCost(1.234, "€"), "1.23 €");
});

test("formatNumber: locale-independent '.' separator", () => {
  assert.equal(formatNumber(42, 1), "42.0");
  assert.equal(formatNumber(0.042, 3), "0.042");
});

test("status report: well-formed, contains paths and values", () => {
  const m = meterAtSpecExample();
  const cpu = new FakeSource({ sensorClass: "cpu", script: [45] });
  const gpu = new FakeSource({ sensorClass: "gpu", script: [200] });
  cpu.lastError = "simulated: EACCES";
  const discovery: DiscoveredSources = {
    cpu: [cpu],
    gpu: [gpu],
    warnings: ["test warning"],
  };
  cpu.provenance; // (interface: string)
  // nowMs must be in the monotonic domain (performance.now()), like the poll
  // loop, and must match the state's own now (single instant, like the live
  // command): last tick at 100 s ⇒ sample 2 s old at 102 s; duration 102 s.
  const report = formatStatusReport(m.getState(102 * 1000), cfg, discovery, 102 * 1000, "/fake/config.json");
  const lines = report.split("\n");
  assert.ok(lines.length >= 8);
  assert.ok(report.includes("/fake/config.json"));
  assert.ok(report.includes("41.6 Wh"));
  assert.ok(report.includes("0.013 €"));
  assert.ok(report.includes("simulated: EACCES"));
  assert.ok(report.includes("test warning"));
  assert.ok(report.includes("session 0h 1m 42s"));
  assert.ok(report.includes("last sample 2000 ms ago"));
  assert.ok(!report.includes("undefined"));
  assert.ok(!report.includes("null"));
  assert.ok(!report.includes("NaN"));
});

test("F5: per-class \"not detected\" lines replace the generic one", () => {
  const m = meterAtSpecExample();
  const state = m.getState(102 * 1000);
  const cpu = new FakeSource({ sensorClass: "cpu", script: [45] });
  const gpu = new FakeSource({ sensorClass: "gpu", script: [200] });
  const both: DiscoveredSources = { cpu: [cpu], gpu: [gpu], warnings: [] };
  const none: DiscoveredSources = { cpu: [], gpu: [], warnings: [] };
  const cpuOnly: DiscoveredSources = { cpu: [cpu], gpu: [], warnings: [] };

  const bothReport = formatStatusReport(state, cfg, both, 102 * 1000, "/x");
  assert.ok(!bothReport.includes("no CPU sensor detected"));
  assert.ok(!bothReport.includes("no GPU sensor detected"));

  const noneReport = formatStatusReport(state, cfg, none, 102 * 1000, "/x");
  assert.ok(noneReport.includes("no CPU sensor detected"));
  assert.ok(noneReport.includes("no GPU sensor detected"));
  assert.ok(!noneReport.includes("none detected")); // generic line dropped

  const cpuOnlyReport = formatStatusReport(state, cfg, cpuOnly, 102 * 1000, "/x");
  assert.equal(
    cpuOnlyReport.match(/no GPU sensor detected/g)?.length ?? 0,
    1,
  );
  assert.ok(!cpuOnlyReport.includes("no CPU sensor detected"));
});

test("status report: no-sample source shows its queued error inline (audit F2)", () => {
  const m = meterAtSpecExample();
  const state = m.getState(102 * 1000);
  const dead = new FakeSource({ sensorClass: "cpu", script: [null] });
  dead.lastError = "simulated: EACCES";
  const live = new FakeSource({ sensorClass: "gpu", script: [200] });
  const report = formatStatusReport(
    state,
    cfg,
    { cpu: [dead], gpu: [live], warnings: [] },
    102 * 1000,
    "/x",
  );
  // The dead source (never sampled) names its error where the sample is.
  assert.ok(report.includes("no sample yet (last error: simulated: EACCES)"));
  // A healthy no-sample source stays plain.
  const pristine = new FakeSource({ sensorClass: "gpu", script: [200] });
  const pristineReport = formatStatusReport(
    state,
    cfg,
    { cpu: [], gpu: [pristine], warnings: [] },
    102 * 1000,
    "/x",
  );
  assert.ok(pristineReport.includes("no sample yet"));
  assert.ok(!pristineReport.includes("(last error:"));
});

test("status report: trackActiveTurns=false hides the extra metric lines (audit F1)", () => {
  const m = meterAtSpecExample();
  const state = m.getState(102 * 1000);
  const discovery: DiscoveredSources = { cpu: [], gpu: [], warnings: [] };
  const on = formatStatusReport(state, cfg, discovery, 102 * 1000, "/x");
  assert.ok(on.includes("active only"));
  assert.ok(on.includes("idle only"));
  assert.ok(on.includes("last turn"));

  const off = formatStatusReport(
    state,
    { ...cfg, trackActiveTurns: false },
    discovery,
    102 * 1000,
    "/x",
  );
  assert.ok(!off.includes("active only"));
  assert.ok(!off.includes("idle only"));
  assert.ok(!off.includes("last turn"));
  // Unconditional lines survive.
  assert.ok(off.includes("session total"));
  assert.ok(off.includes("samples"));
});

test("status report: live loop interval shown when it differs from config (F7)", () => {
  const m = meterAtSpecExample();
  const discovery: DiscoveredSources = { cpu: [], gpu: [], warnings: [] };
  const state = m.getState(102 * 1000);
  // Configured 1000 ms but the loop actually runs at 250 ms (clamp).
  const diff = formatStatusReport(state, cfg, discovery, 102 * 1000, "/fake/config.json", 250);
  assert.ok(diff.includes("poll 1000 ms (live loop 250 ms)"));
  // Equal to config ⇒ no annotation (config IS the truth).
  const same = formatStatusReport(state, cfg, discovery, 102 * 1000, "/fake/config.json", cfg.pollIntervalMs);
  assert.ok(same.includes(`poll ${cfg.pollIntervalMs} ms,`));
  assert.ok(!same.includes("live loop"));
  // No loop yet (null) ⇒ plain configured value.
  const none = formatStatusReport(state, cfg, discovery, 102 * 1000, "/fake/config.json", null);
  assert.ok(!none.includes("live loop"));
});
