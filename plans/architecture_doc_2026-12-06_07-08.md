---
type: plan
updated: 2026-12-07
---

# Plan: Architecture Document for pi-powercosts

Date: 2026-12-06 07:08
Status: done; follow-up task (hardware checklist) in progress — see below

## Subtasks

- [x] Read INSTRUCTIONS.md and AGENTS.md requirements
- [x] Verify pi extension API from local pi docs (extensions.md, status-line.ts, custom-footer.ts examples)
- [x] Ask user for open decisions (config location, command name, defaults, tracking mode, doc location)
- [x] Create plan file
- [x] Write `resources/architecture.md` (§1–§17: pipeline, model, config, UI, commands, lifecycle, errors, tests, perf, security, assumptions)
- [x] Create/update `STRUCTURE.md` listing new files
- [ ] Ask user for commit confirmation (next user action)

## Decisions (confirmed by user)

1. Config file: `~/.pi/power-cost/config.json` (option a).
2. Slash command prefix: `/power`.
3. `includeIdlePower` default: `true`.
4. `displayFormat` default: `compact`.
5. Tracking: both session total and active-turn metrics, controlled by config flag (default `true`), i.e. active-turn tracking on by default alongside the always-on session total.
6. Architecture doc goes to `resources/architecture.md`.

## Open items

- None blocking from the doc task. Live verification on user hardware was done as a follow-up task (2026-12-06).

## Follow-up: §17 hardware verification checklist (2026-12-06)

- [x] RAPL readability → ❌ `0400 root:root` (root-only; `sudo` needs password)
- [x] hwmon chip identification → `amdgpu` hwmon2 (GPU), `coretemp` hwmon4 (temp-only, its `power` entry is a directory)
- [x] Counter movement under load → ✔ GPU `power1_average` tracked a 12-thread `stress` load (10 W ↔ 241 W; PPT cap 245 W). RAPL itself not testable without root.
- [x] Tooling check → no `rocm-smi`/`nvidia-smi` on host (hwmon suffices); user in `render`/`video` groups
- [x] Wrote `resources/sensor-discovery-notes.md`; updated `architecture.md` §6.4 + §17 with verified facts
- [x] User decision (2026-12-06): **Option A — keep CPU displayed as `?`**, no system changes. Consequence codified in `architecture.md` §6.1: unavailable sources are *disabled* at discovery and **never polled** (zero file I/O per tick, no retry, single warning); `meter.tick(null)` accrues no energy and can never corrupt state (§5.3 invariants); new test file `test/polling.test.ts` asserts exactly this behavior.
- [ ] Remaining checklist items (footer + `/power` smoke pass, lifecycle cleanup) → after implementation
- [x] Commit + push (2026-12-06)
