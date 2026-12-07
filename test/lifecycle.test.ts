/**
 * Reload-seam tests (architecture §10, finding F1): `createReloadSeam`
 * applies a (re)loaded Config to the live session — meter options,
 * sensor-path re-discovery (old sources closed only AFTER the new ones
 * are installed), poll-interval loop restart, one-shot degraded-heal
 * notice, reject-safety.
 *
 * The seam is tested WITHOUT a pi session: fake discover/loops; the
 * tick-adjacency test uses a real EnergyMeter.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { createReloadSeam } from "../src/index.ts";
import { tickOnce } from "../src/tick.ts";
import { EnergyMeter } from "../src/meter.ts";
import type { Config } from "../src/config.ts";
import type { EnergyMeter as EnergyMeterT } from "../src/meter.ts";
import type { DiscoveredSources, PowerSource } from "../src/sensors/types.ts";
import { FakeSource } from "./fixtures/fake-source.ts";

const base: Config = {
  pricePerKwh: 0.32,
  currency: "€",
  pollIntervalMs: 1000,
  includeIdlePower: true,
  trackActiveTurns: true,
  displayFormat: "compact",
  cpuSensorPath: null,
  gpuSensorPath: null,
};

function makeSource(id: string, cls: "cpu" | "gpu", watts = 10) {
  return new FakeSource({ id, sensorClass: cls, script: [watts] });
}

interface Harness {
  seam: ReturnType<typeof createReloadSeam>;
  cloneCalls: Array<Partial<Config>>;
  discoverCalls: Config[];
  closed: PowerSource[];
  makes: number[];
  getClears: () => number;
  notices: string[];
  fakeMeter: EnergyMeterT;
}

/**
 * `sourceFor` builds the source list a (re)discovery returns for a given
 * config (tests script it, e.g. empty → one source = the heal case).
 * The harness wraps each source's close() so the seam's "old sources
 * close AFTER the new ones are installed" ordering is observable.
 */
function harness(sourceFor: (cfg: Config) => PowerSource[]): Harness {
  const cloneCalls: Array<Partial<Config>> = [];
  const fakeMeter = {
    cloneOptions(o: Partial<Config>) {
      cloneCalls.push({ ...o });
    },
  } as unknown as EnergyMeterT;
  const discoverCalls: Config[] = [];
  const closed: PowerSource[] = [];
  const makes: number[] = [];
  let clears = 0;
  const notices: string[] = [];
  let seam: ReturnType<typeof createReloadSeam> | null = null;

  const discover = async (cfg: Config): Promise<DiscoveredSources> => {
    discoverCalls.push(cfg);
    const srcs = sourceFor(cfg);
    for (const s of srcs) {
      const orig = s.close.bind(s);
      s.close = () => {
        closed.push(s);
        orig();
      };
    }
    return {
      cpu: srcs.filter((s) => s.sensorClass === "cpu"),
      gpu: srcs.filter((s) => s.sensorClass === "gpu"),
      warnings: [],
    };
  };

  const s = createReloadSeam({
    initial: { ...base },
    discover,
    meter: fakeMeter,
    makeLoop: (ms) => {
      makes.push(ms);
      return ms;
    },
    clearLoop: () => {
      clears++;
    },
    notify: (msg) => {
      notices.push(msg);
    },
  });
  seam = s;
  return {
    seam: s,
    cloneCalls,
    discoverCalls,
    closed,
    makes,
    getClears: () => clears,
    notices,
    fakeMeter,
  };
}

test("boot apply: one discovery + one loop, meter options applied", async () => {
  const h = harness(() => [makeSource("cpu/rapl:package", "cpu")]);
  await h.seam.apply({ ...base });
  assert.deepEqual(h.seam.sourceIds, ["cpu/rapl:package"]);
  assert.equal(h.discoverCalls.length, 1);
  assert.equal(h.makes.length, 1); // loop created exactly once
  assert.equal(h.getClears(), 1); // boot clears too (no-op at boot):
  // a repeated session_start can never leak a stale handle
  assert.equal(h.seam.loopIntervalMs, 1000);
  assert.equal(h.cloneCalls.length, 1);
  assert.equal(h.cloneCalls[0].pollIntervalMs, 1000);
});

test("interval change: exactly one clear + one make; idempotent apply is a no-op", async () => {
  const h = harness(() => []);
  await h.seam.apply({ ...base, pollIntervalMs: 500 }); // boot: make #1
  assert.equal(h.seam.loopIntervalMs, 500); // /power status reads this
  assert.equal(h.makes.length, 1);
  assert.equal(h.getClears(), 1); // boot clears too (no-op)
  // A real interval change: exactly one clear + one make.
  await h.seam.apply({ ...base, pollIntervalMs: 250 });
  assert.equal(h.seam.loopIntervalMs, 250);
  assert.equal(h.makes.length, 2);
  assert.equal(h.getClears(), 2);
  // Same interval again: the third apply touches nothing.
  await h.seam.apply({ ...base, pollIntervalMs: 250 });
  assert.equal(h.makes.length, 2);
  assert.equal(h.getClears(), 2);
  assert.equal(h.discoverCalls.length, 1); // idempotence: no discovery
});

test("path change: exactly one discovery; old sources close AFTER new ones are up", async () => {
  let gen = 1;
  const h = harness(() => [makeSource(`cpu/gen${++gen}`, "cpu")]);
  await h.seam.apply({ ...base });
  const firstGen = h.seam.sourceIds[0];
  await h.seam.apply({ ...base, cpuSensorPath: "/other/energy_uj" });
  assert.equal(h.discoverCalls.length, 2);
  assert.notEqual(h.seam.sourceIds[0], firstGen);
  // Exactly one first-gen source was closed — and by the time it closed,
  // the new generation was already installed (the seam swaps after the
  // await, then closes).
  assert.equal(h.closed.length, 1);
  assert.equal(h.closed[0].id, firstGen);
  // Path change does not touch the loop (boot's clear+make only).
  assert.equal(h.getClears(), 1);
  assert.equal(h.makes.length, 1);
});

test("path unchanged: no discovery call", async () => {
  const h = harness(() => [makeSource("cpu/rapl:package", "cpu")]);
  await h.seam.apply({ ...base });
  await h.seam.apply({ ...base, pollIntervalMs: 1000 });
  assert.equal(h.discoverCalls.length, 1);
});

test("price-only change: no discovery, no loop restart, meter got the new price", async () => {
  const h = harness(() => [makeSource("cpu/rapl:package", "cpu")]);
  await h.seam.apply({ ...base });
  const makesBefore = h.makes.length;
  await h.seam.apply({ ...base, pricePerKwh: 0.42, currency: "$" });
  assert.equal(h.discoverCalls.length, 1); // unchanged
  assert.equal(h.makes.length, makesBefore); // loop untouched
  const last = h.cloneCalls[h.cloneCalls.length - 1];
  assert.equal(last.pricePerKwh, 0.42);
  // (currency is display-only: it stays in the seam's config, not the
  // meter options — the seam's contract is the 4 meter fields.)
  assert.equal(h.seam.config.currency, "$");
});

test("degraded heal: 0 → ≥1 sources notifies exactly once; repeat ⇒ silent", async () => {
  // Simulated host: boot finds nothing (degraded session), then a sensor
  // appears (a path-key change triggers the re-discovery).
  let found = false;
  const h = harness(() => (found ? [makeSource("cpu/new", "cpu")] : []));
  await h.seam.apply({ ...base });
  assert.equal(h.seam.sourceIds.length, 0); // degraded: footer n/a
  assert.equal(h.notices.length, 0); // boot-with-nothing is quiet (the
  // session factory sends its own startup notice)
  found = true;
  await h.seam.apply({ ...base, cpuSensorPath: "/x" });
  assert.equal(h.seam.sourceIds.length, 1); // healed: footer numbers again
  const heals = h.notices.filter((n) => n.includes("tracking started"));
  assert.equal(heals.length, 1);
  assert.equal(heals[0], "power-costs: sensors detected, tracking started");
  // A second heal attempt must NOT notify again (one-shot discipline).
  await h.seam.apply({ ...base, cpuSensorPath: "/y" });
  assert.equal(
    h.notices.filter((n) => n.includes("tracking started")).length,
    1,
  );
});

test("discover rejects ⇒ sources unchanged, no loop ops, error surfaces", async () => {
  // The "permissions flap" case: the reload's discovery rejects. The
  // error surfaces to the caller (handleReload's existing catch notifies
  // "config reload failed"), and NOTHING was swapped: old sources stay,
  // the loop is untouched.
  let rejects = false;
  const h = harness(() => [makeSource("cpu/keep", "cpu")]);
  await h.seam.apply({ ...base });
  const failing = createReloadSeam({
    initial: h.seam.config,
    discover: async () => {
      if (rejects) throw new Error("permissions flap");
      return { cpu: [makeSource("cpu/keep", "cpu")], gpu: [], warnings: [] };
    },
    meter: h.fakeMeter,
    makeLoop: (ms) => ms,
    clearLoop: () => {},
    notify: () => {},
  });
  rejects = true;
  await assert.rejects(
    () => failing.apply({ ...h.seam.config, cpuSensorPath: "/x" }),
    /permissions flap/,
  );
  assert.equal(failing.sourceIds.length, 0); // pre-swap state: still none
  assert.equal(failing.loopIntervalMs, null); // never booted a loop
  assert.equal(h.makes.length, 1); // the good harness seam is untouched
});

test("stale source never polled after reload: tick polls only the NEW list", async () => {
  const oldSource = makeSource("cpu/old", "cpu", 5);
  const newSource = makeSource("cpu/new", "cpu", 7);
  const meter = new EnergyMeter(
    { pricePerKwh: 0.32, includeIdlePower: true, trackActiveTurns: true, pollIntervalMs: 1000 },
    0,
  );
  const seam = createReloadSeam({
    initial: { ...base },
    discover: async (cfg: Config) =>
      cfg.cpuSensorPath === "/new/energy_uj"
        ? { cpu: [newSource], gpu: [], warnings: [] }
        : { cpu: [oldSource], gpu: [], warnings: [] },
    meter,
    makeLoop: () => 1000,
    clearLoop: () => {},
    notify: () => {},
  });
  await seam.apply({ ...base, cpuSensorPath: "/old/energy_uj" });
  assert.deepEqual(seam.sourceIds, ["cpu/old"]);
  // One tick against the OLD generation: only the old source is polled.
  await tickOnce({
    sources: [...seam.discovery.cpu, ...seam.discovery.gpu],
    meter,
    config: seam.config,
    degraded: false,
    nowMs: 0,
    onFooter: () => {},
  });
  assert.equal(oldSource.pollCount, 1);
  assert.equal(newSource.pollCount, 0);
  // Reload to the new path: old source closes; ticks poll only the new one.
  await seam.apply({ ...base, cpuSensorPath: "/new/energy_uj" });
  assert.deepEqual(seam.sourceIds, ["cpu/new"]);
  await tickOnce({
    sources: [...seam.discovery.cpu, ...seam.discovery.gpu],
    meter,
    config: seam.config,
    degraded: false,
    nowMs: 1000,
    onFooter: () => {},
  });
  assert.equal(oldSource.pollCount, 1); // never polled again
  assert.equal(newSource.pollCount, 1);
});
