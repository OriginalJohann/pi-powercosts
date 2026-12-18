---
type: note
updated: 2026-12-07
tags: [agent, typescript]
---

# pi-powercosts

Part of the **flosDevBox** hub repo: [github.com/OriginalJohann/flosDevBox](https://github.com/OriginalJohann/flosDevBox)

`pi` coding agent extension: measures real-time CPU & GPU power (Linux
sysfs, no root), integrates energy (Wh / kWh), prices it at your tariff,
and shows the live cost in the pi TUI footer.

## Notes

- No root required; unreadable sensors (e.g. root-only RAPL) degrade to `?`
  with one warning — see `resources/sensor-discovery-notes.md`.
- Full design: `resources/architecture.md`.
- Usage, config and test instructions moved to the User Handbook:
  `HANDBOOK.html` in the repo root.
