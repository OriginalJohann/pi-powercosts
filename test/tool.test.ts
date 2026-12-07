/**
 * Tool-fallback tests (architecture §6.4.4): cadence, one-shot disable on
 * failure, warning consumption, close() stops spawning, and the two
 * stdout parsers.
 *
 * The spawn is fully injected: `makeChild` scripts stdout/close/error on
 * EventEmitters and resolves on the next microtask — no real process is
 * ever launched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import {
  ToolPowerSource,
  parseNvidiaSmiPower,
  parseRocmSmiPower,
} from "../src/sensors/tool.ts";
import type { SpawnFn } from "../src/sensors/tool.ts";
import type { PowerSource } from "../src/sensors/types.ts";

type Script = { stdout?: string; code?: number | null; error?: Error };

/** A fake ChildProcess whose close fires on the next microtask. */
function makeChild(script: Script) {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter };
  child.stdout = new EventEmitter();
  queueMicrotask(() => {
    if (script.error) {
      child.emit("error", script.error);
    } else {
      if (script.stdout !== undefined) {
        child.stdout.emit("data", Buffer.from(script.stdout));
      }
      child.emit("close", script.code ?? 0);
    }
  });
  return child;
}

function makeSource(opts: {
  cadenceTicks?: number;
  script?: (n: number) => Script;
  parseWatts?: (stdout: string) => number | null;
} = {}): {
  src: PowerSource;
  spawns: string[][];
} {
  const spawns: string[][] = [];
  const spawn: SpawnFn = (file, args) => {
    spawns.push([file, ...args]);
    return makeChild(opts.script?.(spawns.length) ?? { stdout: "34.5" });
  };
  const src = new ToolPowerSource({
    argv: ["rocm-smi", "--showpower"],
    provenance: "rocm-smi --showpower",
    sensorClass: "gpu",
    cadenceTicks: opts.cadenceTicks ?? 3,
    parseWatts: opts.parseWatts ?? ((s) => (s === "" ? null : Number(s) || null)),
    spawn,
  });
  return { src, spawns };
}

test("cadence: spawn every Nth tick; between spawns the cached watts are re-emitted", async () => {
  const { src, spawns } = makeSource({ cadenceTicks: 3 });
  // Ticks 1-2 below the cadence: no spawn, no value yet.
  assert.equal(await src.poll(1000), null);
  assert.equal(await src.poll(2000), null);
  assert.equal(spawns.length, 0);
  // Tick 3 hits the cadence: exactly one spawn.
  const r3 = await src.poll(3000);
  assert.equal(spawns.length, 1);
  assert.ok(r3 !== null);
  assert.equal(r3.watts, 34.5);
  assert.equal(r3.atMs, 3000);
  // Ticks 4-5: cached value re-emitted, no second spawn.
  for (const t of [4000, 5000]) {
    const r = await src.poll(t);
    assert.equal(r.watts, 34.5);
    assert.equal(r.atMs, t); // re-emitted stamps, not the spawn's
  }
  assert.equal(spawns.length, 1);
  // Tick 6: the cadence hits again.
  await src.poll(6000);
  assert.equal(spawns.length, 2);
});

test("exit ≠ 0: one-shot disable + exactly one warning, no further spawns", async () => {
  const { src, spawns } = makeSource({ script: () => ({ stdout: "", code: 2 }) });
  assert.equal(await src.poll(1000), null);
  assert.equal(await src.poll(2000), null);
  assert.equal(await src.poll(3000), null);
  assert.ok(src.lastError !== null && src.lastError.includes("exited 2"));
  assert.equal((src as ToolPowerSource).disabled, true);
  // Warning consumed exactly once, then null.
  const w = (src as ToolPowerSource).consumeWarning();
  assert.ok(w !== null && w.includes("disabled for this session"));
  assert.equal((src as ToolPowerSource).consumeWarning(), null);
  // And it never spawns again.
  assert.equal(await src.poll(4000), null);
  assert.equal(await src.poll(6000), null);
  assert.equal(spawns.length, 1);
});

test("unparseable stdout: disable + \"could not be parsed\" warning", async () => {
  const { src, spawns } = makeSource({
    parseWatts: () => null,
    script: () => ({ stdout: "garbage", code: 0 }),
  });
  await src.poll(1000);
  await src.poll(2000);
  assert.equal(await src.poll(3000), null);
  assert.ok(
    src.lastError !== null && src.lastError.includes("could not be parsed"),
  );
  assert.ok((src as ToolPowerSource).consumeWarning() !== null);
  assert.equal(spawns.length, 1);
  assert.equal(await src.poll(6000), null);
  assert.equal(spawns.length, 1);
});

test("close(): no further spawns (session teardown contract)", async () => {
  const { src, spawns } = makeSource({ cadenceTicks: 1 });
  await src.poll(1000);
  assert.equal(spawns.length, 1);
  src.close();
  assert.equal(await src.poll(2000), null);
  assert.equal(spawns.length, 1);
});

// --- parsers ------------------------------------------------------------

test("parseNvidiaSmiPower: multi-GPU CSV is summed; [N/A] and junk are not", () => {
  // 2-GPU host: 34.5 + 72.1 = 106.6 W.
  assert.equal(parseNvidiaSmiPower("34.50\n72.10"), 106.6);
  // Header noise + quotes are tolerated.
  assert.equal(parseNvidiaSmiPower('"power_readings_watts"\n"34.50"\n"72.10"'), 106.6);
  // A unit suffix on a value line is tolerated.
  assert.equal(parseNvidiaSmiPower("34.5 watts\n72.1 watts"), 106.6);
  // A missing GPU line ([N/A]) is skipped, not zero.
  assert.equal(parseNvidiaSmiPower("34.50\n[N/A]"), 34.5);
  // Out-of-range lines are excluded (defensive: a driver printing µW).
  assert.equal(parseNvidiaSmiPower("999\n34.5"), 34.5);
  // Nothing parseable ⇒ null (disable path).
  assert.equal(parseNvidiaSmiPower(""), null);
  assert.equal(parseNvidiaSmiPower("[N/A]\n[N/A]"), null);
});

test("parseRocmSmiPower: REAL sample (ROCm-SMI 4.0.0, host flixos) ⇒ 13.0 W", () => {
  const real = [
    "",
    "",
    "============================ ROCm System Management Interface ============================",
    "=================================== Power Consumption ====================================",
    "GPU[0]        : Average Graphics Package Power (W): 13.0",
    "==========================================================================================",
    "================================== End of ROCm SMI Log ===================================",
    "",
  ].join("\n");
  assert.equal(parseRocmSmiPower(real), 13.0);
});

test("parseRocmSmiPower: multi-GPU ⇒ one row per GPU, rows summed", () => {
  const two = [
    "=================================== Power Consumption ====================================",
    "GPU[0]        : Average Graphics Package Power (W): 13.0",
    "GPU[1]        : Average Graphics Package Power (W): 72.1",
    "==========================================================================================",
  ].join("\n");
  assert.equal(parseRocmSmiPower(two), 85.1);
});

test("parseRocmSmiPower: banners only / version output / empty ⇒ null", () => {
  // `--showpower` with no GPUs (banner only) and `--version` output must NOT
  // parse as power: both must take the disable path, not a 0 W reading.
  assert.equal(
    parseRocmSmiPower(
      [
        "============================ ROCm System Management Interface ============================",
        "================================== End of ROCm SMI Log ===================================",
      ].join("\n"),
    ),
    null,
  );
  assert.equal(
    parseRocmSmiPower(
      "ROCM-SMI version: 4.0.0+unknown\nROCM-SMI-LIB version: 7.8.0",
    ),
    null,
  );
  assert.equal(parseRocmSmiPower(""), null);
});
