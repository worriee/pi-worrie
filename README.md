## pi-worrie

Normal SKILLS.md are boring. So I made pi-worrie. A better _slop_ version of my [uve](https://github.com/worriee/uve).

Install [here.](#installation)

> mostly slop. yeah I said it earlier :>

---

# Extensions

### Pi - Updater

Run updates inside pi directly without needing the terminal. Updates extensions and pi itself.

**Commands:**

- **`/updater`** — Runs `pi update --all`. Notifies when done.

---

### Pi - Subagents

> Self-contained subagent tool. Spawns isolated child `pi` processes. My own flow of subagents but concept is inspired by [pi-subagents](https://github.com/nicobailon/pi-subagents).

**Modes:**

| Mode       | What it does                                                                    |
| ---------- | ------------------------------------------------------------------------------- |
| Single     | One agent, one task                                                             |
| Parallel   | Several agents at once (max 8, 4 concurrent)                                    |
| Chain      | Sequential steps, each gets `{previous}` output; optional approval per step     |
| Background | Runs in background, widget shows progress, collect with `subagent_wait`         |

**Agents:**

- `default` — built-in, all tools, carries the embed rules; handles workflow flags and non-persona tasks (alias `worrie-default`).
- Persona agents — `worrie-planner`, `worrie-coder`, `worrie-debugger`, `worrie-orchestrator`, `worrie-reviewer`, `worrie-secure`, `worrie-tester`, plus short aliases (`planner`, `coder`, `debugger`, `orchestrator`, `reviewer`, `secure`, `tester`).
- Project agents in `.pi/agents/` and user agents in `~/.pi/agent/agents/`. Exact names win over aliases; malformed agent files are skipped with a warning.

**Commands:**

- **`/subagents`** — Lists running subagents. Pick one to see its latest output (maximize).

**Guardrails:**

- Depth cap 3 (no infinite subagent loops)
- Trust dialog on first project-agent use: "Trust once" or "Trust always" (stored in `.pi/subagents-trust.json`)
- Output caps: 50KB per agent, `{previous}` capped at 8KB
- Chain approval dialogs: Continue / Re-run (max 5) / Abort

---

### Pi - Persona Skills

> uve flags starts with - (eg. -p for planner) here in Pi it's /p. same uve flow.

**Template:** the workflow lives inside the extension at `extensions/embed/` — `.pi/` (rules, skills, memory, archives, workspace) and `AGENTS.md`. `agents.ts` injects the embedded rules into every session and manages personas and flag aliases; workflow state and logs stay inside `extensions/embed/` only.

**First run:** `/init` initializes the embed workspace identity only. `/setup` is an alias.

**Personas:**

| Command          | What it does                                   | Runs as                      |
| ---------------- | ---------------------------------------------- | ---------------------------- |
| `/a <question>`  | Ask — read-only analysis                       | main session                 |
| `/p <task>`      | Plan — read-only, waits for approval           | main session                 |
| `/c <task>`      | Code                                           | `worrie-coder` subagent      |
| `/d <problem>`   | Debug                                          | `worrie-debugger` subagent   |
| `/o <prompt>`    | Orchestrator — picks the right persona         | `worrie-orchestrator` subagent |
| `/o auto <task>` | Full 11-stage pipeline, approval per stage     | `worrie-orchestrator` subagent |
| `/r <target>`    | Review                                         | `worrie-reviewer` subagent   |
| `/s <target>`    | Security scan                                  | `worrie-secure` subagent     |
| `/t <target>`    | Tests                                          | `worrie-tester` subagent     |
| `/normal`        | Exit persona mode, restore all tools           | main session                 |

Delegating personas run as global `worrie-*` agents in `~/.pi/agent/agents/`.

**Flag aliases:** `/init`, `/setup`, `/context`, `/error`, `/archive`, `/obsidian`, `/update`, `/clean` mirror the `-flag` workflow prompts.

**Notes:**

- `/a` and `/p` are read-only: `read`, `grep`, `find`, `ls` only. Write, edit, and bash are blocked at the tool level.
- Memory is AI-managed and lives inside `extensions/embed/` — findings are logged first, resolved on fix, history never deleted.
- `/init` only initializes the embed workspace identity. No rules or agent files are written into your project.
- `/update` fetches only the upstream `.pi` template from [uveworkflow](https://github.com/worriee/uveworkflow) into `extensions/embed/` (`AGENTS.md` included), preserves local state, and backs up changed files.
- Persona status shows in `worrie-status` and persists until `/normal`.
- Per-project runtime state lives at `extensions/embed/projects/<folder-name-hash>/`; shared rules and skills stay in `extensions/embed/.pi/`.

---

### Pi - Worrie Themed

> Custom status bar footer. Replaces pi's default footer with your own project line and hides other extensions' footer statuses while active.

- **`/worrie-themed`** — Opens an On/Off dropdown. Swaps the default footer for a worrie status bar: `folder/project : git branch | 0.0%/200k | (provider) model` plus your worrie persona statuses.
- **`/worrie-themed on|off`** — Toggle directly without the dropdown.

Enabled by default on every session; `/worrie-themed on|off` toggles it for the current session only (no config file is written).

---

## Installation

```bash
pi install git:github.com/worriee/pi-worrie
```

After installing: run `/setup`.

## Requirements

- Pi >= 1.2.0 (extension support)

## Credit

By [**Worrie**](https://github.com/worriee)
