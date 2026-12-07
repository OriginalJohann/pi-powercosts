/**
 * EnergyMeter tests (architecture §13): integration math, µWh precision,
 * idle/active split, last-turn freeze, reset re-anchoring, null-tick
 * invariants, cost-basis switching.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { EnergyMeter } from "../src/meter.ts";

const base = {
  pricePerKwh: 0.32,
  includeIdlePower: true,
  trackActiveTurns: true,
  pollIntervalMs: 1000,
};

test("integration math: 300 W constant for 300 s = 25 Wh, cost at 0.32/kWh", () => {
  const m = new EnergyMeter(base, 0);
  m.tick({ total: 300, cpu: null, gpu: 300 }, 0); // anchor
  for (let t = 1; t <= 300; t++) {
    m.tick({ total: 300, cpu: null, gpu: 300 }, t * 1000);
  }
  const s = m.getState(301 * 1000);
  // µWh double precision: drift is ~1e-15 relative; assert to 1e-9.
  assert.ok(Math.abs(s.energyWh - 25) < 1e-9); // 300 W × 300 s / 3600
  assert.ok(Math.abs(s.energyKwh - 0.025) < 1e-12);
  assert.ok(Math.abs(s.cost - 0.008) < 1e-12); // 25 Wh = 0.025 kWh × 0.32
});

test("µWh precision: 1 W for 1 s is exactly 1/3600 Wh (no float drift)", () => {
  const m = new EnergyMeter(base, 0);
  m.tick({ total: 1, cpu: 1, gpu: null }, 0);
  m.tick({ total: 1, cpu: 1, gpu: null }, 1000);
  const s = m.getState(2000);
  assert.ok(Math.abs(s.energyWh - 1 / 3600) < 1e-15);
});

test("first tick after reset only anchors (contributes 0 Wh)", () => {
  const m = new EnergyMeter(base, 0);
  m.tick({ total: 500, cpu: 500, gpu: null }, 0);
  assert.equal(m.getState(0).energyWh, 0);
  m.reset(0);
  m.tick({ total: 500, cpu: 500, gpu: null }, 0);
  assert.equal(m.getState(0).energyWh, 0);
});

test("null ticks accrue no energy and do not advance the clock", () => {
  const m = new EnergyMeter(base, 0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 1000); // 100/3600 Wh
  m.tick(null, 2000);
  m.tick(null, 3000);
  // Gap: 1000→4000 = 3 s attributed to the NEW sample's watts (200 W).
  m.tick({ total: 200, cpu: 200, gpu: null }, 4000);
  const s = m.getState(4500);
  const expected = 100 / 3600 + (200 * 3) / 3600; // = 700/3600 Wh
  assert.ok(Math.abs(s.energyWh - expected) < 1e-15);
  assert.ok(Math.abs(s.energyWh - 700 / 3600) < 1e-15);
  assert.equal(s.sampleCount, 3); // nulls not counted as samples
});

test("permanently source-less meter: 0 energy, 0 cost, null watts, never NaN", () => {
  const m = new EnergyMeter(base, 0);
  for (let t = 0; t < 10; t++) m.tick(null, t * 1000);
  const s = m.getState(10_000);
  assert.equal(s.energyWh, 0);
  assert.equal(s.cost, 0);
  assert.equal(s.lastTotalWatts, null);
  assert.ok(!Number.isNaN(s.energyWh));
  assert.ok(Number.isFinite(s.energyKwh));
});

test("idle/active split: run boundary attributes energy correctly", () => {
  const m = new EnergyMeter(base, 0);
  m.startRun(0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 0); // anchor (active)
  m.tick({ total: 100, cpu: 100, gpu: null }, 1000);
  m.endRun(1000);
  m.tick({ total: 50, cpu: 50, gpu: null }, 2000); // idle: 50/3600 Wh
  m.startRun(2000);
  m.tick({ total: 100, cpu: 100, gpu: null }, 3000); // active: 100/3600 Wh
  const s = m.getState(3500);
  const activeWh = 200 / 3600; // two 100 W seconds inside runs
  assert.ok(Math.abs(s.idle.activeEnergyWh - activeWh) < 1e-15);
  assert.ok(Math.abs(s.idle.idleEnergyWh - 50 / 3600) < 1e-15);
});

test("endRun/startRun are idempotency-guarded (double end/start no-ops)", () => {
  const m = new EnergyMeter(base, 0);
  m.startRun(0);
  m.startRun(100); // no-op
  m.tick({ total: 100, cpu: 100, gpu: null }, 1000);
  m.endRun(1000);
  m.endRun(1100); // no-op
  assert.equal(m.isActive(), false);
});

test("last turn: turn_end freezes energy; next turn shifts the previous out", () => {
  const m = new EnergyMeter(base, 0);
  m.startRun(0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 0); // anchor
  m.turnStart(0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 1000); // turn1: 100/3600
  m.turnEnd(1000);
  assert.ok(Math.abs(m.getState(1000).lastTurnEnergyWh - 100 / 3600) < 1e-15);
  m.turnStart(1000);
  m.tick({ total: 200, cpu: 200, gpu: null }, 2000); // turn2: 200/3600
  m.turnEnd(2000);
  const s = m.getState(2000);
  assert.ok(Math.abs(s.lastTurnEnergyWh - 200 / 3600) < 1e-15); // shifted out
  assert.equal(s.currentTurnEnergyWh, 0);
});

test("turn spanning agent_settled still finalizes at settle", () => {
  const m = new EnergyMeter(base, 0);
  m.startRun(0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 0); // anchor
  m.turnStart(0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 1000);
  m.endRun(1000); // settled before turn_end (abort edge)
  m.turnEnd(1000);
  assert.ok(Math.abs(m.getState(1000).lastTurnEnergyWh - 100 / 3600) < 1e-15);
});

test("reset() zeroes everything and re-anchors timestamps", () => {
  const m = new EnergyMeter(base, 0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 5000);
  m.reset(1000);
  const s = m.getState(1000);
  assert.equal(s.energyWh, 0);
  assert.equal(s.cost, 0);
  assert.equal(s.sampleCount, 0);
  assert.equal(s.lastTotalWatts, null);
  assert.equal(s.sessionDurationMs, 0);
  // Post-reset tick only anchors (no energy from pre-reset data).
  m.tick({ total: 100, cpu: 100, gpu: null }, 1000);
  assert.equal(m.getState(1000).energyWh, 0);
});

test("cost basis: includeIdlePower=false prices active energy only", () => {
  const m = new EnergyMeter(
    { ...base, includeIdlePower: false },
    0,
  );
  m.tick({ total: 100, cpu: 100, gpu: null }, 0); // idle (no run)
  m.tick({ total: 100, cpu: 100, gpu: null }, 1000); // 100/3600 idle
  m.startRun(1000);
  m.tick({ total: 100, cpu: 100, gpu: null }, 2000); // 100/3600 active
  const s = m.getState(2500);
  // Total = 200/3600 Wh; active = 100/3600 Wh.
  const activeKwh = 100 / 3600 / 1000;
  assert.ok(Math.abs(s.cost - activeKwh * 0.32) < 1e-15);
  assert.ok(Math.abs(s.costOtherBasis - (200 / 3600 / 1000) * 0.32) < 1e-15);
});

test("cloneOptions switches the cost basis on reload", () => {
  const m = new EnergyMeter(base, 0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 1000); // 100/3600 idle
  m.startRun(1000);
  m.tick({ total: 100, cpu: 100, gpu: null }, 2000); // +100/3600 active
  const before = m.getState(2500).cost; // basis = total
  m.cloneOptions({ ...base, includeIdlePower: false, pricePerKwh: 0.5 });
  const after = m.getState(2500);
  const activeKwh = 100 / 3600 / 1000;
  assert.ok(Math.abs(after.cost - activeKwh * 0.5) < 1e-15);
  assert.ok(Math.abs(before - (200 / 3600 / 1000) * 0.32) < 1e-15);
});

test("gap tick (Δt > 5× interval) is counted, not discarded", () => {
  const m = new EnergyMeter(base, 0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 0);
  m.tick({ total: 100, cpu: 100, gpu: null }, 10_000); // 10 s gap
  const s = m.getState(10_500);
  assert.equal(s.gapCount, 1);
  assert.ok(Math.abs(s.energyWh - 1000 / 3600) < 1e-15);
});

test("state can never hold NaN/Infinity (hygiene guard)", () => {
  const m = new EnergyMeter(base, 0);
  m.tick({ total: Number.POSITIVE_INFINITY, cpu: Number.POSITIVE_INFINITY, gpu: null }, 0);
  m.tick({ total: NaN, cpu: NaN, gpu: null }, 1000);
  m.tick({ total: -5, cpu: -5, gpu: null }, 2000);
  const s = m.getState(2500);
  assert.ok(Number.isFinite(s.energyWh));
  assert.ok(Number.isFinite(s.cost));
});
