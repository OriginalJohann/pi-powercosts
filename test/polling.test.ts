/**
 * Polling discipline tests (architecture §6.1 / §13):
 *  - disabled sources are never polled (zero file I/O per tick);
 *  - exactly one poll per enabled source per tick (no retries);
 *  - null-gap ticks accrue no energy but do not desynchronize;
 *  - a source-less meter renders ⚡ n/a;
 *  - one-shot warnings are surfaced exactly once;
 *  - poll() rejections (contract violation) never crash the loop.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { tickOnce } from "../src/tick.ts";
import { EnergyMeter } from "../src/meter.ts";
import type { Config } from "../src/config.ts";
import { FakeSource } from "./fixtures/fake-source.ts";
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

const meterOpts = {
  pricePerKwh: 0.32,
  includeIdlePower: true,
  trackActiveTurns: true,
  pollIntervalMs: 1000,
};

async function runTicks(n: number, tick: () => Promise<void>): Promise<void> {
  for (let i = 0; i < n; i++) await tick();
}

test("disabled sources are never polled (zero I/O per tick)", async () => {
  const cpu = new FakeSource({ sensorClass: "cpu", script: [100] });
  const disabledGpu = new FakeSource({ sensorClass: "gpu", script: [50] });
  const meter = new EnergyMeter(meterOpts, 0);
  // Simulate a long session: 100 ticks with ONLY the enabled cpu source.
  let t = 0;
  const tick = () =>
    tickOnce({
      sources: [cpu],
      meter,
      config: cfg,
      degraded: false,
      nowMs: t,
      onFooter: () => {},
    }).then(() => {
      t += 1000;
    });
  await runTicks(100, tick);
  assert.equal(cpu.pollCount, 100); // exactly one poll per tick, no retries
  assert.equal(disabledGpu.pollCount, 0); // never in the list ⇒ never polled
  assert.ok(meter.getState(t).energyWh > 0); // still working
});

test("one poll per enabled source per tick (no retries within a tick)", async () => {
  const cpu = new FakeSource({ sensorClass: "cpu", script: [100] });
  const gpu = new FakeSource({ sensorClass: "gpu", script: [200] });
  const meter = new EnergyMeter(meterOpts, 0);
  const footers: string[] = [];
  await runTicks(5, () =>
    tickOnce({
      sources: [cpu, gpu],
      meter,
      config: cfg,
      degraded: false,
      nowMs: 0,
      onFooter: (f) => footers.push(f),
    }),
  );
  assert.equal(cpu.pollCount, 5);
  assert.equal(gpu.pollCount, 5);
  assert.equal(footers.length, 5); // one footer per tick
});

test("null-gap ticks: no energy accrual, no crash, then normal resume", async () => {
  // Ticks 0..2: 100 W; ticks 3..5: null; tick 6: 100 W again.
  // t=0 tick anchors (0 Wh); t=1000: 100 W → 100/3600 Wh; t=2000: 100 W →
  // +100/3600; t=3000..5000: null (no accrual, clock frozen at 2000);
  // t=6000: 100 W, Δt from 2000 = 4000 ms → +400/3600 Wh (rectangle rule
  // attributes the gap to the NEW sample).
  const cpu = new FakeSource({
    sensorClass: "cpu",
    script: [100, 100, 100, null, null, null, 100],
  });
  const meter = new EnergyMeter(meterOpts, 0);
  let t = 0;
  const tick = () =>
    tickOnce({
      sources: [cpu],
      meter,
      config: cfg,
      degraded: false,
      nowMs: t,
      onFooter: () => {},
    }).then(() => {
      t += 1000;
    });
  await runTicks(7, tick);
  const s = meter.getState(t);
  const expected = 200 / 3600 + 400 / 3600; // = 600/3600 Wh
  assert.ok(Math.abs(s.energyWh - expected) < 1e-9);
  assert.equal(s.lastCpuWatts, 100);
});

test("no source at all: footer is ⚡ n/a, meter stays at zero", async () => {
  const meter = new EnergyMeter(meterOpts, 0);
  const footers: string[] = [];
  await runTicks(10, () =>
    tickOnce({
      sources: [],
      meter,
      config: cfg,
      degraded: true,
      nowMs: 0,
      onFooter: (f) => footers.push(f),
    }),
  );
  assert.deepEqual(footers, Array(10).fill("⚡ n/a"));
  const s = meter.getState(0);
  assert.equal(s.energyWh, 0);
  assert.equal(s.cost, 0);
});

test("one-shot warning is surfaced exactly once across ticks", async () => {
  const cpu = new FakeSource({
    sensorClass: "cpu",
    script: [100, 100, 100],
    warnings: ["simulated one-shot warning"],
  });
  const meter = new EnergyMeter(meterOpts, 0);
  const seen: string[] = [];
  await runTicks(5, () =>
    tickOnce({
      sources: [cpu],
      meter,
      config: cfg,
      degraded: false,
      nowMs: 0,
      onWarning: (w) => seen.push(w),
      onFooter: () => {},
    }),
  );
  assert.deepEqual(seen, ["simulated one-shot warning"]);
});

test("a source that always returns null still surfaces its warning once (audit F2)", async () => {
  // A permanently failing source (null every tick) must still get its
  // queued one-shot warning out — consumeWarning is reached on null
  // readings, not only on successful polls.
  const cpu = new FakeSource({
    sensorClass: "cpu",
    script: [null, null, null, null, null],
    warnings: ["simulated failure warning"],
  });
  const meter = new EnergyMeter(meterOpts, 0);
  const seen: string[] = [];
  await runTicks(5, () =>
    tickOnce({
      sources: [cpu],
      meter,
      config: cfg,
      degraded: false,
      nowMs: 0,
      onWarning: (w) => seen.push(w),
      onFooter: () => {},
    }),
  );
  assert.deepEqual(seen, ["simulated failure warning"]);
});

test("a session-disabled source is skipped by tickOnce", async () => {
  const cpu = new FakeSource({ sensorClass: "cpu", script: [100] });
  const gpu = new FakeSource({ sensorClass: "gpu", script: [200] });
  // `disabled` is part of the PowerSource contract (tool failure / teardown).
  gpu.disabled = true;
  const meter = new EnergyMeter(meterOpts, 0);
  await runTicks(4, () =>
    tickOnce({
      sources: [cpu, gpu],
      meter,
      config: cfg,
      degraded: false,
      nowMs: 0,
      onFooter: () => {},
    }),
  );
  assert.equal(cpu.pollCount, 4);
  assert.equal(gpu.pollCount, 0);
});

test("poll() rejection never crashes the loop (tickOnce contract defense)", async () => {
  class ThrowingSource implements PowerSource {
    id = "throwing";
    label = "throwing";
    kind = "hwmon" as const;
    sensorClass = "cpu" as const;
    provenance = "fake";
    lastError: string | null = null;
    lastWatts: number | null = null;
    pollCount = 0;
    async poll() {
      this.pollCount++;
      throw new Error("simulated crash");
    }
    consumeWarning(): string | null {
      return null;
    }
    close() {}
  }
  const bad = new ThrowingSource();
  const meter = new EnergyMeter(meterOpts, 0);
  await assert.doesNotReject(
    runTicks(3, () =>
      tickOnce({
        sources: [bad],
        meter,
        config: cfg,
        degraded: false,
        nowMs: 0,
        onFooter: () => {},
      }),
    ),
  );
  // Contract defense (audit F5: unreachable in production sources, kept so a
  // future source that does throw degrades exactly this way):
  assert.equal(bad.pollCount, 3); // polled every tick, never fatal
  assert.ok(bad.lastError?.includes("poll() threw")); // recorded for /power status
  assert.ok(meter.getState(0).cost === 0); // tick dropped, state untouched
});
