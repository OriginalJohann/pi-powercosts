/**
 * ConfigStore tests (architecture §13): defaults generation (atomic, 0600),
 * validation of every invalid shape with a named reason, overrides,
 * boundary values.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ConfigStore,
  ConfigError,
  DEFAULT_CONFIG,
  validateConfig,
  type Config,
} from "../src/config.ts";

// Per AGENTS.md, temp files for tests live under scratchpad/ in the
// workspace root (not /tmp).
const here = path.dirname(fileURLToPath(import.meta.url));
const SCRATCHPAD = path.resolve(here, "../scratchpad");

async function withStore(fn: (store: ConfigStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(SCRATCHPAD, "config-test-"));
  try {
    await fn(new ConfigStore(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const valid: Config = { ...DEFAULT_CONFIG };

test("missing file: loadAndGenerateIfMissing writes documented defaults, mode 0600", async () => {
  await withStore(async (store) => {
    const cfg = await store.loadAndGenerateIfMissing();
    assert.deepEqual(cfg, { ...DEFAULT_CONFIG });
    const st = await stat(store.path);
    assert.equal(st.mode & 0o777, 0o600);
    const onDisk = JSON.parse(await readFile(store.path, "utf8"));
    assert.deepEqual(onDisk, { ...DEFAULT_CONFIG });
  });
});

test("missing file: load() throws ConfigError naming the file", async () => {
  await withStore(async (store) => {
    await assert.rejects(store.load(), (e: Error) => {
      assert.ok(e instanceof ConfigError);
      assert.ok(e.message.includes("does not exist"));
      return true;
    });
  });
});

test("save + load round-trips overrides", async () => {
  const cfg: Config = {
    ...valid,
    pricePerKwh: 0.42,
    currency: "€",
    pollIntervalMs: 250,
    includeIdlePower: false,
    trackActiveTurns: false,
    displayFormat: "detailed",
    cpuSensorPath: "/sys/class/powercap/intel-rapl:0:0/energy_uj",
    gpuSensorPath: "/sys/class/hwmon/hwmon2/power1_average",
  };
  await withStore(async (store) => {
    await store.save(cfg);
    const back = await store.load();
    assert.deepEqual(back, cfg);
  });
});

test("pricePerKwh boundary: 0 is valid, -0.01 rejected", async () => {
  const ok = validateConfig({ ...valid, pricePerKwh: 0 });
  assert.ok(ok.ok);
  const bad = validateConfig({ ...valid, pricePerKwh: -0.01 });
  assert.ok(!bad.ok);
  assert.ok(bad.reason.includes("pricePerKwh"));
});

test("every invalid shape is rejected with a named reason", async () => {
  const cases: Array<[Partial<Config> & Record<string, unknown>, string]> = [
    [{ ...valid, pricePerKwh: "0.32" }, "pricePerKwh"],
    [{ ...valid, pricePerKwh: Number.NaN }, "pricePerKwh"],
    [{ ...valid, pricePerKwh: -1 }, "pricePerKwh"],
    [{ ...valid, currency: "" }, "currency"],
    [{ ...valid, currency: "€€€€€€€€€" }, "currency"],
    [{ ...valid, pollIntervalMs: 249 }, "pollIntervalMs"],
    [{ ...valid, pollIntervalMs: 3_600_001 }, "pollIntervalMs"],
    [{ ...valid, pollIntervalMs: 1000.5 }, "pollIntervalMs"],
    [{ ...valid, displayFormat: "compact " }, "displayFormat"],
    [{ ...valid, includeIdlePower: "true" }, "includeIdlePower"],
    [{ ...valid, trackActiveTurns: 1 }, "trackActiveTurns"],
    [{ ...valid, cpuSensorPath: "relative/path" }, "cpuSensorPath"],
    [{ ...valid, gpuSensorPath: 42 }, "gpuSensorPath"],
  ];
  for (const [cfg, needle] of cases) {
    const v = validateConfig(cfg);
    assert.ok(!v.ok, `expected rejection for ${JSON.stringify(cfg)}`);
    assert.ok(
      v.reason.includes(needle),
      `reason ${v.reason} should name ${needle}`,
    );
  }
  // Non-object roots.
  assert.ok(!validateConfig("nope").ok);
  assert.ok(!validateConfig(null).ok);
  assert.ok(!validateConfig([1, 2]).ok);
  assert.ok(!validateConfig(undefined).ok);
});

test("invalid file on disk: load() throws ConfigError (caller falls back)", async () => {
  const { writeFile, mkdir } = await import("node:fs/promises");
  await withStore(async (store) => {
    await mkdir(path.dirname(store.path), { recursive: true });
    await writeFile(store.path, "{ not json", "utf8");
    await assert.rejects(store.load(), (e: Error) => {
      assert.ok(e instanceof ConfigError);
      assert.ok(e.reason.includes("JSON"));
      return true;
    });
  });
});

test("invalid file on disk: loadAndGenerateIfMissing does NOT clobber it with defaults", async () => {
  // Data-preservation branch: only a MISSING file gets defaults written;
  // an invalid file must survive untouched on disk so the user can fix
  // their own broken config (the caller falls back to defaults in memory).
  const { writeFile, mkdir } = await import("node:fs/promises");
  const broken = '{"pricePerKwh": "free", "currency": "€"}\n';
  await withStore(async (store) => {
    await mkdir(path.dirname(store.path), { recursive: true });
    await writeFile(store.path, broken, "utf8");
    await assert.rejects(store.loadAndGenerateIfMissing(), (e: Error) => {
      assert.ok(e instanceof ConfigError);
      assert.ok(e.message.includes("invalid"));
      return true;
    });
    assert.equal(await readFile(store.path, "utf8"), broken);
  });
});

test("save of an invalid config throws ConfigError (never writes)", async () => {
  await withStore(async (store) => {
    await assert.rejects(
      store.save({ ...valid, pollIntervalMs: 1 } as Config),
      ConfigError,
    );
  });
});
