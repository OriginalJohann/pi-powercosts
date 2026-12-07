/**
 * RAPL source tests (architecture §13): delta→W, wrap-around discard +
 * re-anchor (exactly one warning), reset-to-small, huge Δt (suspend),
 * multi-zone sum, unreadable file ⇒ null.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { RaplSource } from "../src/sensors/rapl.ts";

function scriptedReader(
  seq: string[],
  opts: { failFirst?: boolean } = {},
): (p: string) => Promise<string> {
  let i = 0;
  return () =>
    Promise.resolve(seq[Math.min(i++, seq.length - 1)]).then((v) => {
      if (opts.failFirst && i === 1) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return v;
    });
}

const UJ = (v: number) => `${BigInt(Math.round(v))}`;

test("normal delta → Watts: 50 J over 1 s = 50 W; first poll anchors", async () => {
  const s = new RaplSource({
    paths: ["/fake/energy_uj"],
    read: scriptedReader([UJ(1_000_000_000), UJ(1_050_000_000)]),
  });
  assert.equal(await s.poll(0), null); // anchor
  const r = await s.poll(1000);
  assert.ok(r !== null);
  assert.ok(Math.abs(r.watts - 50) < 1e-9);
  assert.equal(s.lastError, null);
});

test("wrap-around (counter decreases): sample dropped, re-anchored, one warning", async () => {
  const s = new RaplSource({
    paths: ["/fake/energy_uj"],
    read: scriptedReader([UJ(10_000_000_000), UJ(5_000_000_000), UJ(5_010_000_000)]),
  });
  await s.poll(0); // anchor at 10e9
  assert.equal(await s.poll(1000), null); // 5e9 < 10e9 ⇒ wrap
  assert.ok(s.lastError?.includes("wrap/reset"));
  const w1 = s.consumeWarning();
  assert.ok(w1 !== null);
  assert.equal(s.consumeWarning(), null); // at most one
  // Re-anchored: next delta is from 5e9.
  const r = await s.poll(2000);
  assert.ok(r !== null);
  assert.ok(Math.abs(r.watts - 10) < 1e-9); // 10 J / 1 s
});

test("reset-to-small (ΔµJ outside plausibility): same discard path", async () => {
  const s = new RaplSource({
    paths: ["/fake/energy_uj"],
    read: scriptedReader([UJ(1_000_000_000), UJ(10_000_000_000)]),
    maxWattsCeiling: 2000,
  });
  await s.poll(0);
  // Δ = 9e9 µJ = 9000 J over 1 s ⇒ 9000 W > 2000 W ceiling ⇒ discarded.
  assert.equal(await s.poll(1000), null);
  assert.ok(s.lastError !== null);
  assert.equal(s.lastWatts, null);
});

test("huge Δt (suspend gap) with sane small delta: accepted, no absurd energy", async () => {
  const s = new RaplSource({
    paths: ["/fake/energy_uj"],
    read: scriptedReader([UJ(1_000_000_000), UJ(1_100_000_000)]),
  });
  await s.poll(0);
  const r = await s.poll(100_000); // 100 s later
  assert.ok(r !== null);
  assert.ok(Math.abs(r.watts - 1) < 1e-9); // 100 J / 100 s = 1 W
});

test("concurrent multi-zone sum: all zones' deltas are added", async () => {
  // Two zones; each poll reads both. A: 1e9 → 1.04e9 (Δ 40 J),
  // B: 1e9 → 1.01e9 (Δ 10 J) ⇒ total 50 J over 1 s = 50 W.
  const A = ["1000000000", "1040000000"];
  const B = ["1000000000", "1010000000"];
  const ia = { n: -1 };
  const ib = { n: -1 };
  const s = new RaplSource({
    paths: ["/fake/a/energy_uj", "/fake/b/energy_uj"],
    read: (p) =>
      Promise.resolve(p.endsWith("/a/energy_uj") ? A[++ia.n] : B[++ib.n]),
  });
  assert.equal(await s.poll(0), null); // anchor (sum 2e9)
  const r = await s.poll(1000);
  assert.ok(r !== null);
  assert.ok(Math.abs(r.watts - 50) < 1e-9);
});

test("F3: transient blank read ⇒ null without throwing, anchor untouched", async () => {
  // Reader script: anchor value, then a transient blank, then the same
  // value again. The blank sample must NOT move the anchor, so the third
  // poll measures the delta from the FIRST value (t=0), not a reset.
  const s = new RaplSource({
    paths: ["/fake/energy_uj"],
    read: scriptedReader([UJ(1_000_000_000), "", UJ(1_000_000_000)]),
  });
  assert.equal(await s.poll(0), null); // anchor at 1e9
  const p2 = s.poll(1000);
  await assert.doesNotReject(p2); // transient blank must not throw
  const r = await p2;
  assert.equal(r, null);
  assert.ok(s.lastError?.includes("not an integer"));
  // Recovery: no exception, still no sample (anchor unchanged ⇒ Δ = 0 over
  // 2 s ⇒ 0 W), and the stale error is cleared.
  const p3 = s.poll(2000);
  await assert.doesNotReject(p3);
  const r3 = await p3;
  assert.ok(r3 !== null);
  assert.equal(r3.watts, 0);
  assert.equal(s.lastError, null);
  assert.equal(s.lastWatts, 0);
});

test("F3: transient \"N/A\" rejected like a blank — no throw, no quarantine input", async () => {
  const s = new RaplSource({
    paths: ["/fake/energy_uj"],
    read: scriptedReader([UJ(1_000_000_000), "N/A"]),
  });
  assert.equal(await s.poll(0), null);
  const p = s.poll(1000);
  await assert.doesNotReject(p); // "N/A" must not throw
  const r = await p;
  assert.equal(r, null);
  assert.ok(s.lastError?.includes("not an integer"));
  // No wrap/reset warning: this is a read problem, not a counter problem.
  assert.equal(s.consumeWarning(), null);
});

test("unreadable file: poll returns null and records the error", async () => {
  const s = new RaplSource({
    paths: ["/fake/energy_uj"],
    read: scriptedReader([UJ(1_000_000_000)], { failFirst: true }),
  });
  const r = await s.poll(0);
  assert.equal(r, null);
  assert.ok((s.lastError ?? "").includes("EACCES") || s.lastError !== null);
});
