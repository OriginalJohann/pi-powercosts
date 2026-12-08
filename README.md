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

## Usage

```
pi -e ./src/index.ts            # run pi with the extension
/power                          # one-line summary + usage
/power status                   # full diagnostic report (paths, errors)
/power config                   # open tariff config in the system default editor (auto-reload on save)
/power reload                   # re-read config
/power reset                    # zero session counters
```

Config lives at `config.json` **inside the extension install directory**
(`~/.pi/agent/extensions/pi-powercosts/config.json` when installed there;
created on first run):
`pricePerKwh`, `currency`, `pollIntervalMs`, `includeIdlePower`,
`trackActiveTurns`, `displayFormat` (`compact` | `detailed`), plus optional
`cpuSensorPath` / `gpuSensorPath` overrides.

Footer example: `⚡ 245W | 0.042 kWh | 0.013 €`

## Notes

- No root required; unreadable sensors (e.g. root-only RAPL) degrade to `?`
  with one warning — see `resources/sensor-discovery-notes.md`.
- Tests: `npm test` (`node --test test/`, native Node type-stripping, no build).
- Full design: `resources/architecture.md`.
