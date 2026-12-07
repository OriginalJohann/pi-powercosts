/**
 * /power command tests: editor resolution ($VISUAL → $EDITOR → XDG → vi)
 * and the /power config flow (auto-reload when the editor exits after
 * saving; "unchanged" report; manual-open notice in non-TUI modes).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createPowerCommand, resolveEditor } from "../src/commands.ts";
import { EnergyMeter } from "../src/meter.ts";
import { ConfigStore, DEFAULT_CONFIG, type Config } from "../src/config.ts";
import type { DiscoveredSources } from "../src/sensors/types.ts";

// Per AGENTS.md, temp files for tests live under scratchpad/ in the
// workspace root (not /tmp).
const here = path.dirname(fileURLToPath(import.meta.url));
const SCRATCHPAD = path.resolve(here, "../scratchpad");

async function withStore(
  fn: (store: ConfigStore) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(path.join(SCRATCHPAD, "commands-test-"));
  try {
    await fn(new ConfigStore(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Deps factory: records notifications and every editor invocation. */
function makeDeps(store: ConfigStore, over: Record<string, unknown> = {}) {
  const notes: string[] = [];
  const opened: string[][] = [];
  const fileManagers: string[] = [];
  const reloaded: Config[] = [];
  const deps = {
    meter: new EnergyMeter(
      {
        pricePerKwh: 0.32,
        includeIdlePower: true,
        trackActiveTurns: true,
        pollIntervalMs: 1000,
      },
      0,
    ),
    configStore: store,
    config: { ...DEFAULT_CONFIG } as Config,
    discovery: { cpu: [], gpu: [], warnings: [] } as DiscoveredSources,
    ui: {
      notify: (m: string) => {
        notes.push(m);
      },
      setStatus: () => {},
    },
    mode: "tui",
    loopIntervalMs: null,
    onConfigLoaded: async (cfg: Config) => {
      reloaded.push(cfg);
    },
    onReset: () => {},
    openEditor: async (editor: string, args: string[]) => {
      opened.push([editor, ...args]);
      return 0;
    },
    openFileManager: async (dir: string) => {
      fileManagers.push(dir);
      return 0;
    },
    ...over,
  };
  return { deps, notes, opened, fileManagers, reloaded };
}

// --- editor resolution ----------------------------------------------------

test("resolveEditor: XDG default wins over env", async () => {
  const e = await resolveEditor(
    { VISUAL: "vim", EDITOR: "nano" },
    async () => "geany",
  );
  assert.equal(e, "geany");
});

test("resolveEditor: $VISUAL when no XDG default", async () => {
  const e = await resolveEditor(
    { VISUAL: "vim", EDITOR: "nano" },
    async () => null,
  );
  assert.equal(e, "vim");
});

test("resolveEditor: $EDITOR when no XDG and no $VISUAL", async () => {
  const e = await resolveEditor({ EDITOR: "nano" }, async () => null);
  assert.equal(e, "nano");
});

test("resolveEditor: vi fallback", async () => {
  const e = await resolveEditor({}, async () => null);
  assert.equal(e, "vi");
});

test("resolveEditor: whitespace-only env values are ignored", async () => {
  const e = await resolveEditor({ VISUAL: "  ", EDITOR: "" }, async () => null);
  assert.equal(e, "vi");
});

// --- /power config flow ----------------------------------------------------

test("config: editor exits after saving → auto reload", async () => {
  await withStore(async (store) => {
    await store.save(DEFAULT_CONFIG);
    const { deps, notes, opened, reloaded } = makeDeps(store, {
      openEditor: async (editor: string, args: string[]) => {
        opened.push([editor, ...args]);
        // Simulate the user saving a price change in the editor.
        const cfg = await store.load();
        await store.save({ ...cfg, pricePerKwh: 0.5 });
        return 0;
      },
    });
    await createPowerCommand(deps)("config");
    assert.equal(opened.length, 1);
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0]!.pricePerKwh, 0.5);
    assert.ok(opened[0]![0]!.length > 0); // some editor resolved
    assert.equal(opened[0]![1], store.path);
    assert.ok(
      notes.some((n) => /config saved/.test(n)),
      `expected "config saved" note, got: ${notes.join(" | ")}`,
    );
  });
});

test("config: file invalid on disk → editor STILL opens (fix-broken path)", async () => {
  await withStore(async (store) => {
    const { writeFile } = await import("node:fs/promises");
    await store.save(DEFAULT_CONFIG);
    // The user's file is broken (relative path fails "must be an absolute
    // path"). /power config must still open it — the editor is the tool
    // that fixes a broken config. (Regression: the pre-read used to
    // re-throw every non-missing ConfigError ⇒ catch-all, editor never
    // opened.)
    const broken = JSON.stringify(
      { ...DEFAULT_CONFIG, cpuSensorPath: "relative/path" },
      null,
      2,
    );
    const { deps, notes, opened, reloaded } = makeDeps(store, {
      openEditor: async (editor: string, args: string[]) => {
        opened.push([editor, ...args]);
        // "save" (still invalid) with a guaranteed-new mtime.
        await writeFile(store.path, broken);
        const now = new Date(Date.now() + 5000);
        await import("node:fs/promises").then((m) =>
          m.utimes(store.path, now, now),
        );
        return 0;
      },
    });
    await createPowerCommand(deps)("config"); // must not throw
    assert.equal(opened.length, 1);
    assert.equal(opened[0]![1], store.path);
    assert.equal(reloaded.length, 0); // invalid ⇒ nothing applied
    assert.ok(
      notes.some((n) =>
        /config reload failed/i.test(n) && /absolute path/.test(n),
      ),
      `expected reload-failed warning, got: ${notes.join(" | ")}`,
    );
    assert.ok(
      !notes.some((n) => n.startsWith("power command failed")),
      `no catch-all expected, got: ${notes.join(" | ")}`,
    );
  });
});

test("config: editor exits without changes → unchanged notice", async () => {
  await withStore(async (store) => {
    await store.save(DEFAULT_CONFIG);
    const { deps, notes, opened } = makeDeps(store);
    await createPowerCommand(deps)("config");
    assert.equal(opened.length, 1);
    assert.ok(
      notes.some((n) => /unchanged/.test(n)),
      `expected "config unchanged", got: ${notes.join(" | ")}`,
    );
  });
});

test("config: editor non-zero exit still reports, reloads on change", async () => {
  await withStore(async (store) => {
    await store.save(DEFAULT_CONFIG);
    const { deps, notes, reloaded } = makeDeps(store, {
      openEditor: async () => {
        const cfg = await store.load();
        await store.save({ ...cfg, pricePerKwh: 0.4 });
        return 1;
      },
    });
    await createPowerCommand(deps)("config");
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0]!.pricePerKwh, 0.4);
    assert.ok(
      notes.some((n) => /exited with code 1/.test(n)),
      `expected exit-code warning, got: ${notes.join(" | ")}`,
    );
    assert.ok(
      notes.some((n) => /config saved/.test(n)),
      `expected reload note, got: ${notes.join(" | ")}`,
    );
  });
});

test("config: non-TUI mode → file manager opens the config directory", async () => {
  await withStore(async (store) => {
    await store.save(DEFAULT_CONFIG);
    const { deps, opened, fileManagers } = makeDeps(store, { mode: "print" });
    await createPowerCommand(deps)("config");
    assert.equal(opened.length, 0);
    assert.equal(fileManagers.length, 1);
    assert.equal(fileManagers[0], dirname(store.path));
  });
});

test("config: non-TUI + no file manager → manual-open notice", async () => {
  await withStore(async (store) => {
    await store.save(DEFAULT_CONFIG);
    const { deps, notes, opened } = makeDeps(store, {
      mode: "print",
      openFileManager: async () => 1,
    });
    await createPowerCommand(deps)("config");
    assert.equal(opened.length, 0);
    // Audit F6: the notice no longer names a resolved editor — in
    // non-TUI modes the editor is never resolved (it would block on
    // xdg tool spawns for no use).
    assert.ok(
      notes.some((n) => /in your editor manually/.test(n)),
      `expected manual-open notice, got: ${notes.join(" | ")}`,
    );
  });
});

test("config: editor unlaunchable → file manager fallback", async () => {
  await withStore(async (store) => {
    await store.save(DEFAULT_CONFIG);
    const { deps, notes, opened, fileManagers } = makeDeps(store, {
      openEditor: async (editor: string, args: string[]) => {
        opened.push([editor, ...args]);
        const err = new Error("spawn geany ENOENT");
        err.code = "ENOENT";
        throw err;
      },
    });
    await createPowerCommand(deps)("config");
    assert.equal(opened.length, 1);
    assert.equal(fileManagers.length, 1);
    assert.equal(fileManagers[0], dirname(store.path));
    assert.ok(
      notes.some((n) => /file manager/.test(n)),
      `expected file-manager note, got: ${notes.join(" | ")}`,
    );
  });
});

test("config: missing file is generated before the editor opens", async () => {
  await withStore(async (store) => {
    const { deps, opened } = makeDeps(store);
    await createPowerCommand(deps)("config");
    assert.equal(opened.length, 1);
    const st = await stat(store.path);
    assert.ok(st.size > 0);
    const onDisk = JSON.parse(await readFile(store.path, "utf8"));
    assert.deepEqual(onDisk, { ...DEFAULT_CONFIG });
  });
});

test("unknown subcommand warns with usage", async () => {
  await withStore(async (store) => {
    const { deps, notes } = makeDeps(store);
    await createPowerCommand(deps)("bogus");
    assert.ok(
      notes.some((n) => /unknown subcommand/.test(n)),
      `expected unknown-subcommand note, got: ${notes.join(" | ")}`,
    );
  });
});

test("no-arg: prints short summary + usage", async () => {
  await withStore(async (store) => {
    const { deps, notes } = makeDeps(store);
    await createPowerCommand(deps)("");
    assert.ok(
      notes.some((n) => /⚡ .*W/.test(n) && /usage|—/.test(n)),
      `expected summary+usage, got: ${notes.join(" | ")}`,
    );
  });
});
