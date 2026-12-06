# Plan: Architecture Document for pi-powercosts

Date: 2026-12-06 07:08
Status: done (pending user commit confirmation)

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

- None blocking. Sensor availability (RAPL `energy_uj` readability, GPU hwmon presence) is handled at runtime by design; live verification on user hardware is a later manual step (INSTRUCTIONS.md §2 requires informing the user).
