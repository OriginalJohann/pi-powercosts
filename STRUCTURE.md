# STRUCTURE.md

Workspace overview. Workspace root = this repository (`/Data/ai/pi-powercosts`).

## Root

| Path | Purpose |
|---|---|
| `AGENTS.md` | Agent workflow rules (governs all work in this repo) |
| `INSTRUCTIONS.md` | Product requirements for the `pi-powercosts` extension |
| `STRUCTURE.md` | This file — keep updated when files are added/removed/changed |
| `README.md` | Remote-provided project readme (from GitHub) |

## Directories

| Path | Purpose |
|---|---|
| `plans/` | Plan files, one per task (`snake_case_YYYY-MM-DD_HH-MM.md`) |
| `resources/` | Architecture notes, sensor discovery notes, analysis docs (required location for these per `INSTRUCTIONS.md` §3) |
| `scratchpad/` | Temporary working files (git-ignored; deleted after confirmed commits) |
| `shells/` | Reserved for shell snippets (currently empty) |
| `test/` | Unit tests for the extension (mocked sensor fixtures; no live hardware) |

## Documents (created 2026-12-06)

| Path | Purpose |
|---|---|
| `resources/architecture.md` | Detailed architecture for `INSTRUCTIONS.md` requirements: sensor pipeline (RAPL/hwmon/tools), energy/cost model, config schema, footer & `/power` command design, lifecycle state machine, error handling, testing strategy. §6/§17 updated with 2026-12-06 live hardware verification |
| `resources/sensor-discovery-notes.md` | Live hardware sensor discovery results for host `flixos` (RAPL perms, hwmon chips, GPU load response) + open RAPL-permission decision |
| `plans/architecture_doc_2026-12-06_07-08.md` | Plan + decisions log for the architecture document task |

## Future (planned, not yet created)

The extension source itself (per `resources/architecture.md` §4.1) will land
as `src/` at the workspace root or an extension subdirectory once implementation
is instructed; `test/` will then contain the unit tests listed in the
architecture doc §13.
