/**
 * One poll loop tick as a pure, testable function (architecture §6.1 / §12.3).
 *
 * The extension factory in index.ts calls this from its setInterval; tests
 * call it directly with FakeSources to assert the polling discipline:
 *  - only sources passed in are polled (disabled ones are never here);
 *  - poll() rejections (contract violation; unreachable in production
 *    sources — they catch their own I/O) never crash the loop;
 *  - per-source one-shot warnings are surfaced exactly once;
 *  - meter + footer get one consistent state per tick.
 */

import type { EnergyMeter } from "./meter.ts";
import type { PowerSource } from "./sensors/types.ts";
import { formatFooter } from "./display.ts";
import type { Config } from "./config.ts";

export interface TickDeps {
  /** Sources enabled at discovery time. Disabled sources are never in this list. */
  sources: PowerSource[];
  meter: EnergyMeter;
  config: Config;
  /** true ⇒ no sensor was discovered at all (footer `n/a`). */
  degraded: boolean;
  nowMs: number;
  /** One-shot warnings land here (surfaced by the factory via ctx.ui). */
  onWarning?: (msg: string) => void;
  /** Called once with the footer string for this tick. */
  onFooter: (text: string) => void;
}

export async function tickOnce(deps: TickDeps): Promise<void> {
  const { sources, meter, config, degraded, nowMs, onWarning, onFooter } = deps;
  try {
    // Sources disabled for the session (tool failure, teardown) are never
    // polled again (§12.3).
    const active = sources.filter((s) => !s.disabled);
    const results = await Promise.allSettled(active.map((s) => s.poll(nowMs)));

    const cpuW: number[] = [];
    const gpuW: number[] = [];
    active.forEach((s, i) => {
      const r = results[i];
      if (r.status === "rejected") {
        // Contract says poll() never throws (audit F5: every production
        // source catches its own I/O, so this is unreachable in practice).
        // Defensive degrade only: record and drop this source's tick.
        s.lastError = `poll() threw: ${(r.reason as Error).message}`;
        return;
      }
      // Surface a queued one-shot warning EVEN on a null reading: a
      // permanently failing source otherwise never gets its warning out
      // (consumeWarning was previously reached only on success; audit F2).
      const w = s.consumeWarning();
      if (w) onWarning?.(w);
      const reading = r.value;
      if (reading === null) return;
      if (s.sensorClass === "cpu") cpuW.push(reading.watts);
      else gpuW.push(reading.watts);
    });

    const sum = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) : null);
    const cpu = sum(cpuW);
    const gpu = sum(gpuW);
    meter.tick(
      cpu === null && gpu === null
        ? null
        : { total: (cpu ?? 0) + (gpu ?? 0), cpu, gpu },
      nowMs,
    );
    onFooter(formatFooter(meter.getState(nowMs), config, degraded));
  } catch (e) {
    // Loop-level fault isolation: count, drop the tick, stay alive.
    meter.recordTickError();
    onFooter(
      formatFooter(meter.getState(nowMs), config, degraded),
    );
    void e;
  }
}
