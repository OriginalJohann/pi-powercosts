# Agent Instructions & Workflow Guidelines

CRITICAL: Read and adhere to `AGENTS.md` at the start of every task before running commands!

## Rules

- Communicate with the user and write documentation in English.
- Write code comments in English.
- Never read or write files outside the workspace root.
- If a requirement is incomplete, a fact is missing, or you must make an assumption: ask the user before implementing.
- The "workspace root" means the directory in which this AGENTS.md file resides (i.e. the top-level folder of the current project).
- All relative paths mentioned in AGENTS.md, STRUCTURE.md, plan files or documentation are resolved against the workspace root — **never** against the shell's current working directory. If a script needs to address these paths, compute them from the workspace root, not from the script's own location.
- Do not start analysis or implementation without explicit user instructions; drafting implementation plans is allowed without.

## 1. Workspace & File Access

- **never** write anything outside of the workspace root directory, especially **never** write into `tmp`
- `scratchpad/`, `plans/` and any other directory referenced in this document are subdirectories of the workspace root. When creating or reading them, resolve them explicitly against the workspace root (e.g. via `git rev-parse --show-toplevel` or an equivalent), not via `./` from an arbitrary working directory.
- Use `<workspace-root>/scratchpad/` for all temporary files, caches, and scripts. Never create any other temp location.
- Process large files in chunks; save intermediate summaries in `scratchpad/` (relative to the workspace root).
- Write files in small parts to stay within context limits.
- Store large database operations and complex commands in script files; run them only after the script is complete.

## 2. Facts & Verification

- Base every action on verified facts from the codebase or documentation. Never speculate.
- Before changing a function or shared helper: grep all its callers and fix the root cause once in the shared code.
- If you change logic that is covered by tests: run the tests before declaring the task done.
- Add new tests that are likely to be reused in later iterations to the unit test suite.

## 3. `STRUCTURE.md`

- Read `STRUCTURE.md` in the root before starting any task.
- Update it in the same step where you add, remove, or significantly modify a file, function, or module.

## 4. Planning & Task Management

- Decompose every task into subtasks before implementing.
- During plan mode, if no plan exists: create one in `./plans/` named `snake_case_YYYY-MM-DD_HH-MM.md` (current date and time).
- During implementation, update the plan file as subtasks are completed or remain pending.
- At ~80% context usage: write a compact status (progress, decisions, next steps) into the active plan file, then compact the conversation.

## 5. Code Quality

- Preserve existing core functionality; change existing logic only if explicitly instructed.
- Ship complete code: no placeholders and no TODOs in core logic.
- Comment *why* and *how* for all changes and new functions.
- Make every new function immediately reachable from the application; no orphaned entry points.
- Remove all debugging code and commented-out dead code before finishing.

## 6. Security & Error Handling

- Use parameterized queries or prepared statements only; never build queries or shell commands by string concatenation.
- Catch exceptions, log the technical detail, and show users friendly messages — never raw stack traces or technical error text.

## 7. Commits & Cleanup

- Ask the user for confirmation before committing; then commit with a precise, descriptive message.
- After a confirmed, successful commit: delete all files in `./scratchpad/` and other temporary artifacts.
- Close any terminal you opened before opening a new one.

## 8. Stop Conditions

- Stop and explain the blocker if the exact same test fails twice with the same root cause.
- Report an unexpected tool error before trying a substantially different approach.
- Stop and ask for direction if 3 or more tool calls made no progress on the same subproblem.

## 9. Project Specifics

- References for extension structures: `https://github.com/OriginalJohann/pi-web-terminal`, `npm:@dietrichgebert/ponytail`, `npm:pi-keep-head-compaction`, `https://docs.pi.dev/latest/extensions`