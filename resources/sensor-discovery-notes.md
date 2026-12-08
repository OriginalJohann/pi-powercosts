---
type: note
updated: 2026-12-07
---

# Hardware Sensor Discovery Notes — host `flixos`

Date: 2026-12-06. Method: read-only sysfs inspection + one `stress` load test
(12 CPU workers, ~15 s, via temp nix packages). All findings are from live
probes, not assumptions.

## 1. Hardware

| Component | Detail |
|---|---|
| OS | CachyOS/NixOS hybrid, kernel `7.3.7-cachyos`, x86_64 |
| CPU | Intel Core i5-12600 (Alder Lake, 6P+8E, 12 logical CPUs) |
| GPU | AMD discrete (`amdgpu` driver), PCI `00:02.0/01:00.0` — hwmon `hwmon2` |
| GPU PPT cap | `power1_cap` 245 W (min 171 W) — 245 W class GPU |

## 2. CPU power: RAPL — **exists, root-only**

- Chip: `/sys/class/powercap/intel-rapl:0` (symlink to
  `/devices/virtual/powercap/intel-rapl`), zones:
  - `intel-rapl:0` — system (package + DRAM)
  - `intel-rapl:0:0` — package (core)
  - `intel-rapl:0:1` — DRAM
- **Permissions: `energy_uj` is `0400 root:root`** — readable by root only.
  No `powercap` group exists on this host; user `fne` is **not** in any
  power-related group (groups: users, wheel, audio, lp, video, networkmanager,
  scanner, render, data).
- `sudo` exists but **requires a password** (`sudo -n` fails) ⇒ the extension's
  "no root at runtime" requirement means **RAPL CPU power is unavailable**
  unless the user grants a passwordless sudo rule or changes file permissions.

Implication: primary CPU source fails its first poll with `EACCES`. The
degradation path (architecture doc §12.2 "CPU source unreadable") is the
actual runtime state on this host until permissions are changed.

## 3. CPU power: hwmon fallback — **not available**

- `coretemp` (hwmon4) exposes **temperature only**; its `power` entry is a
  **directory** (I/O write register interface), not a value ⇒ coretemp cannot
  serve as a CPU power source on this host.
- No `k10temp`/`zenpower` chips exist (Intel CPU).

Implication: with RAPL unreadable, this host currently has **no CPU power
source at all** ⇒ footer would show GPU-only watts + the `(gpu)` degradation
marker. Design fix: architecture doc §6.4.2 fallback chain updated accordingly.

## 4. GPU power: `amdgpu` hwmon — **works, user-readable** ✔

- Chip: `/sys/class/hwmon/hwmon2` (`name` = `amdgpu`), files:
  - `power1_average` — instantaneous/avg board (PPT domain) power, **units: µW** (value / 1e6 = W)
  - `power1_label` = `PPT`
  - `power1_cap` = 245 W, `power1_cap_default` = 245 W, `power1_cap_min` = 171 W
  - `power1_cap_max` = 245 W, `power1_cap` (current limit) = 245 W
  - (no `powerN_input` file; `power1_average` is the sensor to use)
- **Readability: world-readable for `fne`** — verified by direct reads.
- Load response verified: readings tracked a ~15 s 12-thread `stress -c` CPU
  load and ambient GPU activity; observed range 10 W ↔ 241 W, including
  oscillation consistent with an active GPU workload on the box during the test
  (likely a local LLM run). Counter is live and responsive.
- No `rocm-smi`/`nvidia-smi`/ROCm tooling installed on this host ⇒ the tool
  fallback chain is moot here; the hwmon read is the (and only) GPU source.
- User is in `render`/`video` groups — DRM/render access is fine (not needed
  for this hwmon path, but relevant if a future source ever needs GPU device
  access).

## 5. Checklist status (architecture doc §17)

| # | Check | Result |
|---|---|---|
| 1 | RAPL `energy_uj` readability | ❌ **root-only** (`0400 root:root`) — needs user decision |
| 2 | hwmon chip identification | ✔ `amdgpu` (hwmon2) GPU, `coretemp` (hwmon4) temp-only |
| 3 | Counter moves under load | ✔ GPU verified (10 W ↔ 241 W); CPU RAPL not verifiable without root |
| 4 | Footer during local LLM inference | ⏳ later (needs implemented extension; GPU is demonstrably active on this host) |
| 5 | `/power` commands smoke pass | ⏳ later (needs implemented extension) |
| 6 | `/new` `/resume` `/reload` cleanup | ⏳ later (needs implemented extension) |

## 6. Open decision (blocking for full CPU coverage)

RAPL is the only viable CPU power source on this host. Options:

- **A. Accept degradation** — extension runs GPU-only here; CPU shows `?`.
  Zero system changes, honors "no root".
- **B. Make RAPL readable without root** — e.g. a `powercap` group with
  `fne` as member + file permission change, or a `sudo` rule limited to the
  three `energy_uj` files (still needs a one-time password now to install).

(Decided by user; see plan file for the task.)
