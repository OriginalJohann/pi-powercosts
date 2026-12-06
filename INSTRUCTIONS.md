# Instructions for Pi-Agent Local LLM Power & Energy Cost Tracker Extension

## 1. Role & Objective

* **Goal:** Develop a `pi` coding agent extension (`TypeScript`) that measures real-time CPU and GPU power consumption on Linux, calculates the cumulative electricity usage (Wh / kWh) and financial cost for the active local LLM session based on a user-defined electricity tariff, and displays the live metrics cleanly inside the `pi` TUI footer.

* **Target Features:**

  * **Hardware Power Telemetry (CPU & GPU):**

    * Periodically poll instantaneous power draw (in Watts) from native Linux hardware telemetry interfaces without requiring root privileges at runtime:
      * **GPU:** Read board/socket power via `sysfs` (`hwmon` `power1_average` / `power1_input`, e.g., AMD `amdgpu` ROCm/DRM interfaces) with fallback support (e.g., `rocm-smi` or `nvidia-smi` if applicable).
      * **CPU:** Read package power via Intel/AMD RAPL energy counters (`/sys/class/powercap/intel-rapl/.../energy_uj`, computing delta microjoules over elapsed time while safely handling counter wrap-around) or `hwmon` CPU power sensors (`k10temp` / `zenpower` / `coretemp`).

    * Gracefully handle unavailable or unreadable sensors (e.g., permission issues on RAPL `energy_uj` or missing discrete GPU) by falling back to available sensors, logging a non-intrusive warning, and avoiding crashes.

  * **Energy & Cost Calculation Engine:**

    * Integrate power readings over accurate monotonic timestamps (`performance.now()`) to compute cumulative energy consumption in Watt-hours ($\text{Wh}$) and Kilowatt-hours ($\text{kWh}$):
      $$\text{Energy (kWh)} = \sum \frac{P_{\text{total}}(t) \cdot \Delta t}{3\,600\,000}$$

    * Calculate cumulative session cost using the configured price per $\text{kWh}$ and currency symbol (e.g., `0.32` EUR/kWh $\rightarrow$ `0.014 €` or `1.4 ct`).

    * Support tracking modes for **Total Session Cost** (since `session_start` / `/new`) and optional **Last Turn / Active Inference Cost** (tracking energy consumed during active LLM generation turns vs. idle time).

  * **User Configuration File:**

    * Load tariff and polling settings from a dedicated user configuration file (e.g., `~/.pi/power-cost/config.json` or `~/.config/pi/power-cost.json`), automatically generating a well-documented default configuration file on first run if none exists.

    * Configurable parameters:
      * `pricePerKwh` (float, e.g., `0.32`)
      * `currency` (string, e.g., `"€"` or `"EUR"`)
      * `pollIntervalMs` (integer, e.g., `1000`)
      * `includeIdlePower` (boolean — whether to count power continuously throughout the session or only during active agent/LLM turns)
      * `displayFormat` (compact vs. detailed footer readout)
      * Optional sensor path overrides (`cpuSensorPath`, `gpuSensorPath`) for custom hardware setups.

  * **Pi-Agent Footer Integration & Slash Commands:**

    * Render live telemetry in the `pi` TUI footer area alongside existing footer widgets/status items without breaking or overwriting other extensions' footer elements.

    * Example footer display formats:
      * Compact: `⚡ 245W | 0.042 kWh | 0.013 €`
      * Detailed: `⚡ CPU 45W + GPU 200W | 42.0 Wh | 0.013 €`

    * **Slash Command Control (`/power ...` or `/cost ...`):**
      * `/power config`: Open the configuration file (`~/.pi/power-cost/config.json`) in the system's default editor (`$EDITOR`) directly from `pi` and reload settings upon return.
      * `/power reload`: Reload the configuration file immediately without restarting `pi`.
      * `/power reset`: Reset the current session's energy and cost counters to zero.
      * `/power status`: Display a detailed breakdown of detected CPU/GPU sensor paths, current wattage, idle vs. active energy consumption, tariff rate, and session duration.

  * **Session Lifecycle Synchronization:**

    * Properly initialize, reset, and clean up polling timers across `pi` lifecycle events (`session_start`, `session_switch`, `session_shutdown`, `/new`, `/resume`, `/reload`) so no orphaned `setInterval` handles or memory leaks remain.

## 2. Communication & Documentation Standards

* **User Communication:** Primary language for chat interface communication is **English** (or match the user's prompt language when interacting directly).

* **Code & Documentation:** Write ALL documentation, commit messages, code comments, system notes, and planning files in **English**.

* **User Notifications:** Promptly inform the user whenever manual verification on local hardware (e.g., checking `sysfs` / `hwmon` / `powercap` sensor permissions or observing the live `pi` footer during local LLM inference) is required.

## 3. Core Functional Requirements

* **Zero-Blocker Non-Blocking Telemetry:**

  * All `sysfs` file reads and calculations must be lightweight and asynchronous (`fs/promises`) so polling never blocks the Node.js/Bun event loop or degrades TUI responsiveness during streaming responses.

  * Avoid spawning heavy subprocesses (`rocm-smi` / `nvidia-smi`) on every tick if direct `sysfs` `hwmon` reads are available; prefer direct kernel `sysfs` reads for minimal CPU overhead.

* **Full Compatibility Guarantee:**

  * Register footer components cooperatively using `pi`'s native footer/status extension API so multiple footer-based extensions coexist cleanly in the bottom status bar.

  * Ensure the extension works seamlessly regardless of which LLM backend is active (local Ollama, LM Studio, llama.cpp, or cloud APIs).

* **Analysis & Resource Handling:**

  * Write all architecture notes, hardware sensor discovery notes, and analysis results as Markdown files in the `./resources` folder.

  * Utilize existing files in `./resources` as reference and context sources.

* **Environment Integration (if applicable):**

  * Keep dependencies minimal and self-contained (prefer built-in Node.js/TypeScript APIs without native C++ addons) so the extension runs cleanly across Linux distributions, including declarative setups like NixOS.

## 4. Execution Guidelines & AI Constraints

* **Adherence to AGENTS.md:** Respect all workspace limits, planning steps (`./plans/`), execution logging (`./scratchpad/`), security rules, and stop conditions defined in `AGENTS.md` (if present in the workspace).

* **No Unverified Assumptions:** Ask the user before proceeding if `pi` extension API specifics (such as the exact footer widget/status registration hook or slash command API), preferred config file location (`~/.pi/...` vs. `~/.config/...`), or specific `sysfs` sensor permissions (e.g., RAPL `energy_uj` readability) need clarification.

* **Isolated Testing:**

  * Unit-test energy integration math, RAPL counter wrap-around handling, tariff cost calculations, and config parsing using mocked sensor fixtures (`./tests/` or `./scratchpad/`) so automated tests do not depend on live hardware states or disrupt active `pi` sessions.