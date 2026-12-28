// Personas + global agents for pi-worrie. c: worrie
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// ===================================================================
// Constants
// ===================================================================

function extensionDir(): string {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return dirname(process.argv[1] ?? process.cwd());
  }
}

const EXT_DIR = extensionDir();
const EMBED_DIR = join(EXT_DIR, "embed");
const EMBED_PI = join(EMBED_DIR, ".pi");
const EMBED_RULES = join(EMBED_PI, "rules", "instructions.md");
const EMBED_WORKSPACE = join(EMBED_PI, "workspace.json");
const GLOBAL_AGENTS_DIR = join(getAgentDir(), "agents");

const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const SHELL_TOOLS = [...READ_ONLY_TOOLS, "subagent", "subagent_wait"];

const SUBAGENT_RULES_SECTIONS = [
  "System Boundaries",
  "Strict Rule Modification Constraints",
  "Mandatory Timestamp",
  "LIFO Sorting",
  "Beginner Clarity",
  "Header & Log Protection",
  "Data Retention",
  "Resolution Mandates (Test/Review/Security/Error)",
];

const EMBED_OVERRIDE = `## pi-worrie Embed Override
- Workflow root is absolute \`${EMBED_PI}\`; entry doc is absolute \`${EMBED_DIR}/AGENTS.md\`.
- Every \`.pi/...\` path in instructions means \`${EMBED_PI}/...\`; root \`AGENTS.md\` means \`${EMBED_DIR}/AGENTS.md\`.
- Never write workflow rules/memory/archives/workspace/logs/checkpoints into active project \`.pi/\` or project root \`AGENTS.md\`; leave ignored repo root \`.pi/\` untouched.
- Exceptions: persona commands/coder source edits still modify active project source; \`/obsidian\` writes its configured vault backup.
- Slash commands and dash flags are equivalent: \`/init\`, \`/setup\`, \`/context\`, \`/error\`, \`/archive\`, \`/obsidian\`, \`/update\`, \`/clean\`, and personas \`/a /p /c /d /o /s /r /t\`; \`/normal\` exits persona.
- Delegation: workflow flags/utility tasks needing a subagent (e.g. \`-setup\` -> \`-context\`, \`-init\`, \`-error\`, \`-archive\`, \`-obsidian\`, \`-update\`, \`-clean\`, and generic non-persona tasks) delegate to the built-in \`default\` subagent (\`worrie-default\` alias); persona flags keep their dedicated \`worrie-*\` agents.
- \`-init\`/\`/init\`: only initialize \`${EMBED_PI}/workspace.json\` identity fields (prompt name if uninitialized; slug workspace_id; project_name; template_name \`.pi\`; initialized_at PST; initialized_by \`pi-worrie\`; preserve template_version and \`// c: worrie\` trailing comment if present; if already initialized report and exit without changes).
- \`-update\`/\`/update\`: ONLY source https://github.com/worriee/uveworkflow; shallow clone temp; failure halts with zero changes; use ONLY upstream \`.pi/\` template, ignore all other upstream templates/dirs; map upstream \`.pi/AGENTS.md\` -> \`${EMBED_DIR}/AGENTS.md\`, rest of upstream \`.pi/**\` -> \`${EMBED_PI}/**\`. Preserve embed dynamic files: \`rules/project.md\`, \`rules/behavior.md\`, \`memory/*.md\`, \`archives/*.md\`, and existing workspace identity fields (\`workspace_id\`, \`project_name\`, \`template_name\`, \`initialized_at\`, \`initialized_by\`); only update \`template_version\` when upstream is newer. Rules/skills/\`AGENTS.md\`: copy added, backup+overwrite changed, skip identical. Seed missing memory/archive files only; never overwrite existing logs. Local-only obsolete files: list and ask keep/delete, default keep, backup before delete. Backups go to \`${EMBED_DIR}/B/<old_version>/<relpath>\` (old_version from embed workspace template_version or \`unknown\`). Clean temp and report added/changed/deleted/skipped/backed-up.`;

const RULES_START = "## WORKSPACE RULES (pi-worrie -- immutable)";

function rulesBlock(rulesText: string): string {
  return `${RULES_START}\n\n${rulesText}`;
}

// ===================================================================
// State
// ===================================================================

let activePersona: string | null = null;
let savedTools: string[] | null = null;

// ===================================================================
// Helpers
// ===================================================================

function setupDone(): boolean {
  try {
    const raw = readFileSync(EMBED_WORKSPACE, "utf8");
    const ws = JSON.parse(
      raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1),
    );
    return !!ws?.workspace_id && ws.workspace_id !== "uninitialized";
  } catch {
    return false;
  }
}

function loadEmbedRules(): string {
  try {
    return readFileSync(EMBED_RULES, "utf8");
  } catch {
    return "";
  }
}

function pstNow(): string {
  const d = new Date();
  const date = d.toLocaleDateString("en-US", {
    timeZone: "Asia/Manila",
    month: "long",
    day: "2-digit",
    year: "numeric",
  });
  const time = d.toLocaleTimeString("en-US", {
    timeZone: "Asia/Manila",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
  return `${date}, ${time} PST`;
}

// ===================================================================
// Personas
// ===================================================================

const PERSONAS: Record<
  string,
  {
    tools: string[];
    delegating: boolean;
    agent?: string;
    status: string;
    prompt: string;
    delegation: (task: string) => string;
  }
> = {
  a: {
    tools: READ_ONLY_TOOLS,
    delegating: false,
    status: "[ASK] read-only",
    prompt:
      "You are the ASK persona: a read-only technical assistant. You may read, grep, find, and ls files to locate and analyze code. NEVER write, edit, or run bash. Answer with clear, structured explanations.",
    delegation: (task) => task,
  },
  p: {
    tools: READ_ONLY_TOOLS,
    delegating: false,
    status: "[PLAN] read-only",
    prompt:
      "You are the PLAN persona: a read-only planner. You may read, grep, find, and ls files to gather context. NEVER write, edit, or run bash. Produce a structured engineering plan and WAIT for user approval before any implementation.",
    delegation: (task) => task,
  },
  c: {
    tools: SHELL_TOOLS,
    delegating: true,
    agent: "worrie-coder",
    status: "[CODER] active",
    prompt:
      "You are the CODER coordinator. Do NOT implement anything yourself in this session. Launch the worrie-coder subagent and present its concise summary to the user.",
    delegation: (task) =>
      `Launch the worrie-coder subagent with the task below. Do NOT implement anything in this session. Await the subagent result and present a concise summary: files changed, logic added, memory entries written.\n\nTask: ${task}`,
  },
  d: {
    tools: SHELL_TOOLS,
    delegating: true,
    agent: "worrie-debugger",
    status: "[DEBUGGER] active",
    prompt:
      "You are the DEBUGGER coordinator. Do NOT debug in this session yourself. Launch the worrie-debugger subagent and present its concise summary to the user.",
    delegation: (task) =>
      `Launch the worrie-debugger subagent with the problem below. Do NOT debug in this session yourself. Await the result and present a concise summary: root cause, files changed, fix applied, memory entries written.\n\nProblem: ${task}`,
  },
  o: {
    tools: SHELL_TOOLS,
    delegating: true,
    agent: "worrie-orchestrator",
    status: "[ORCH] auto-detect",
    prompt:
      "You are the ORCHESTRATOR coordinator. Launch the worrie-orchestrator subagent in AUTO-DETECT mode: it picks the right persona from the user's prompt. Present its summary.",
    delegation: (task) => {
      if (task.toLowerCase().startsWith("auto ")) {
        const userTask = task.slice(5).trim();
        return `Call the subagent tool ONCE with a chain. The chain parameter MUST be a JSON array of objects — never a stringified array. Do NOT do the work in this session. Use exactly this structure (TASK = the task below):

subagent({
  chain: [
    { agent: "worrie-planner", task: "PLAN: produce a structured roadmap with clear steps for: TASK", label: "1/11: PLAN" },
    { agent: "worrie-coder", task: "CODE: implement the approved plan (use {previous}). TASK", label: "2/11: CODE", approval: true },
    { agent: "worrie-tester", task: "TEST: run typecheck, lint, unit, integration, E2E, coverage. Summarize pass/fail.", label: "3/11: TEST", approval: true },
    { agent: "worrie-debugger", task: "DEBUG: fix any failures from {previous}, explain root causes", label: "4/11: DEBUG", approval: true },
    { agent: "worrie-secure", task: "SECURE: OWASP scan of new code, score 0-10", label: "5/11: SECURE", approval: true },
    { agent: "worrie-debugger", task: "DEBUG: catch bugs introduced by security fixes", label: "6/11: DEBUG", approval: true },
    { agent: "worrie-tester", task: "TEST: full pipeline again", label: "7/11: TEST", approval: true },
    { agent: "worrie-coder", task: "CLEAN: report debug traces and dead code (safe removals only)", label: "8/11: CLEAN", approval: true },
    { agent: "worrie-reviewer", task: "REVIEW: findings with severity", label: "9/11: REVIEW", approval: true },
    { agent: "worrie-coder", task: "DOCUMENT: write summary to .pi/rules/project.md and .pi/rules/behavior.md", label: "10/11: DOCUMENT", approval: true }
  ]
})

After the chain finishes, present the final summary to the user and ask what's next.

TASK: ${userTask}`;
      }
      return `Launch the worrie-orchestrator subagent in AUTO-DETECT mode. It analyzes the user prompt and chooses the matching persona (coder, debugger, reviewer, secure, tester, ask logic). Do NOT do the work in this session. Present the concise summary.\n\nPrompt: ${task}`;
    },
  },
  s: {
    tools: SHELL_TOOLS,
    delegating: true,
    agent: "worrie-secure",
    status: "[SECURE] active",
    prompt:
      "You are the SECURE coordinator. Launch the worrie-secure subagent and present its security assessment to the user.",
    delegation: (task) =>
      `Launch the worrie-secure subagent for the security target below. Do NOT scan in this session yourself. Await the result and present a concise assessment (vulnerabilities, score 0-10, remediation).\n\nTarget: ${task}`,
  },
  r: {
    tools: SHELL_TOOLS,
    delegating: true,
    agent: "worrie-reviewer",
    status: "[REVIEWER] active",
    prompt:
      "You are the REVIEWER coordinator. Launch the worrie-reviewer subagent and present its findings summary to the user.",
    delegation: (task) =>
      `Launch the worrie-reviewer subagent for the review target below. Do NOT review in this session yourself. Await the result and present a concise findings summary (severity, file, recommendation).\n\nTarget: ${task}`,
  },
  t: {
    tools: SHELL_TOOLS,
    delegating: true,
    agent: "worrie-tester",
    status: "[TESTER] active",
    prompt:
      "You are the TESTER coordinator. Launch the worrie-tester subagent and present its test results to the user.",
    delegation: (task) =>
      `Launch the worrie-tester subagent for the test target below. Do NOT test in this session yourself. Await the result and present a concise summary (pipeline stages run, pass/fail, coverage).\n\nTarget: ${task}`,
  },
};

// ===================================================================
// Agent file construction (installed globally from embed skills)
// ===================================================================

const AGENT_SPECS: Record<
  string,
  { skill: string; tools: string; memoryProtocol?: string }
> = {
  "worrie-planner.md": {
    skill: "planner",
    tools: "read, grep, find, ls",
  },
  "worrie-coder.md": {
    skill: "coder",
    tools: "read, grep, find, ls, bash, write, edit",
    memoryProtocol: `## Memory Protocol
- BAN edit rule files. State -> memory only.
- section pi-worrie Flag Mapping for commands.
- Write: err->.pi/memory/error_memory.md (ERR-NNN), sec->.pi/memory/security_memory.md (SEC-NNN), rev->.pi/memory/review_memory.md (REVIEW-NNN), test->.pi/memory/test_memory.md (TEST-NNN), proj->.pi/rules/project.md, behavior->.pi/rules/behavior.md
- LIFO top of Section 1. ID: [TYPE-XXX] (3-digit zero-padded).
- BAN delete/truncate Section 2 (immutable history).
- On resolve -> migrate SAME using ### [RESOLVED] Title (TYPE-XXX).
`,
  },
  "worrie-debugger.md": {
    skill: "debugger",
    tools: "read, grep, find, ls, bash, write, edit",
    memoryProtocol: `## Memory Protocol
- BAN edit rule files. State -> memory only.
- DEFAULT: log to .pi/memory/error_memory.md (ERR-NNN).
- Active blockers -> Section 1 LIFO top: ### [ERR-NNN] Title
- Fixed bugs -> SAME response, move to Section 2: ### [RESOLVED] Title (ERR-NNN)
- When explicitly asked, may write other memory files (sec, rev, test, proj, behavior).
- BAN delete/truncate Section 2 (immutable history).
`,
  },
  "worrie-orchestrator.md": {
    skill: "orchestrator",
    tools: "read, grep, find, ls, bash, write, edit, subagent, subagent_wait",
    memoryProtocol: `## Memory Protocol
- BAN edit rule files. State -> memory only.
- Write to matching file per stage: PLAN/DOCUMENT->.pi/rules/project.md, CODE->.pi/rules/project.md, TEST->.pi/memory/test_memory.md, DEBUG->.pi/memory/error_memory.md, SECURE->.pi/memory/security_memory.md, REVIEW->.pi/memory/review_memory.md
- LIFO top of Section 1. BAN delete existing entries.
`,
  },
  "worrie-reviewer.md": {
    skill: "reviewer",
    tools: "read, grep, find, ls, bash, write, edit",
    memoryProtocol: `## Memory Protocol
- BAN edit rule files. State -> memory only.
- Log findings to .pi/memory/review_memory.md (REVIEW-NNN):
- Active -> Section 1 LIFO top: ### [REVIEW-NNN] Title
- Resolved -> SAME response, move to Section 2: ### [RESOLVED] Title (REVIEW-NNN)
- BAN delete/truncate Section 2.
`,
  },
  "worrie-secure.md": {
    skill: "secure",
    tools: "read, grep, find, ls, bash, write, edit",
    memoryProtocol: `## Memory Protocol
- BAN edit rule files. State -> memory only.
- Log vulnerabilities to .pi/memory/security_memory.md (SEC-NNN):
- Active -> Section 1 LIFO top: ### [SEC-NNN] Title (SEVERITY)
- Patched -> SAME response, move to Section 2: ### [RESOLVED] Title (SEC-NNN) + update Overall Security Score
- BAN delete/truncate Section 2.
`,
  },
  "worrie-tester.md": {
    skill: "tester",
    tools: "read, grep, find, ls, bash, write, edit",
    memoryProtocol: `## Memory Protocol
- BAN edit rule files. State -> memory only.
- Log strategies to .pi/memory/test_memory.md (TEST-NNN):
- Active -> Section 1 LIFO top: ### [TEST-NNN] Title
- Resolved -> SAME response, move to Section 2: ### [RESOLVED] Title (TEST-NNN)
- BAN delete/truncate Section 2.
`,
  },
};

function buildSubagentRules(full: string): string {
  const lines = full.split("\n");
  const isH2 = new Array(lines.length).fill(false);
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trimStart();
    if (t.startsWith("```")) fence = !fence;
    if (!fence && /^##\s+\S/.test(t)) isH2[i] = true;
  }
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (
      !isH2[i] ||
      !SUBAGENT_RULES_SECTIONS.some((p) => lines[i].includes(p))
    )
      continue;
    let j = i + 1;
    while (j < lines.length && !isH2[j]) j++;
    out.push(lines.slice(i, j).join("\n").trim());
    i = j - 1;
  }
  return out.join("\n\n") + "\n\n" + EMBED_OVERRIDE;
}

function quoteDescription(frontmatter: string): string {
  return frontmatter.replace(/\ndescription:[^\n]*/, (line) => {
    const raw = line.slice(line.indexOf(":") + 1).trim();
    let desc = raw;
    if (desc.startsWith("\"") && desc.endsWith("\"")) {
      try {
        const parsed = JSON.parse(desc);
        if (typeof parsed === "string") desc = parsed;
      } catch {
        desc = desc.slice(1, -1);
      }
    } else if (desc.startsWith("'") && desc.endsWith("'")) {
      desc = desc.slice(1, -1).replace(/''/g, "'");
    }
    return `\ndescription: ${JSON.stringify(desc.trim())}`;
  });
}

function buildAgentFile(
  spec: { skill: string; tools: string; memoryProtocol?: string },
  rulesText: string,
  agentName: string,
): string {
  const skillPath = join(EMBED_PI, "skills", spec.skill, "SKILL.md");
  let skill = readFileSync(skillPath, "utf8");
  skill = skill.replace(/\s*<!--\s*c: worrie\s*-->\s*$/, "");
  if (skill.startsWith("---")) {
    const end = skill.indexOf("\n---", 3);
    if (end > 0) {
      const rawHead = skill.slice(0, end);
      const namedHead = /\nname:[^\n]*/.test(rawHead)
        ? rawHead.replace(/\nname:[^\n]*/, `\nname: ${agentName}`)
        : `${rawHead}\nname: ${agentName}`;
      const head = quoteDescription(namedHead);
      skill =
        head +
        `\ntools: ${spec.tools}\nsystemPromptMode: replace\ninheritProjectContext: true` +
        skill.slice(end);
    }
  }
  const extra = spec.memoryProtocol ? spec.memoryProtocol + "\n" : "";
  return (
    skill +
    (extra ? `\n\n${extra}` : "") +
    "\n\n" +
    rulesBlock(rulesText) +
    "\n\n<!-- c: worrie -->\n"
  );
}

function installGlobalAgents(force = false): number {
  const rulesText = buildSubagentRules(loadEmbedRules());
  let installed = 0;
  try {
    mkdirSync(GLOBAL_AGENTS_DIR, { recursive: true });
    for (const [file, spec] of Object.entries(AGENT_SPECS)) {
      const target = join(GLOBAL_AGENTS_DIR, file);
      const content = buildAgentFile(
        spec as any,
        rulesText,
        file.replace(/\.md$/, ""),
      );
      if (
        force ||
        !existsSync(target) ||
        readFileSync(target, "utf8") !== content
      ) {
        writeFileSync(target, content);
        installed++;
      }
    }
  } catch {
    // best effort
  }
  return installed;
}

// ===================================================================
// Extension
// ===================================================================

export default function (pi: ExtensionAPI) {
  pi.on("session_start", async (_event, ctx) => {
    activePersona = null;
    try {
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type === "custom" && entry.customType === "worrie-persona") {
          const data = entry.data as { persona: string } | undefined;
          if (data?.persona && PERSONAS[data.persona])
            activePersona = data.persona;
        }
      }
    } catch {
      // ephemeral session
    }
    installGlobalAgents();
    if (!setupDone()) {
      ctx.ui.setStatus("worrie-status", "[SETUP] not initialized");
    } else if (activePersona) {
      const p = PERSONAS[activePersona];
      ctx.ui.setStatus("worrie-status", p.status);
      savedTools = pi.getActiveTools();
      pi.setActiveTools(p.tools);
    } else {
      ctx.ui.setStatus("worrie-status", "[NORMAL]");
    }
  });

  // slash flag aliases
  const flags = [
    "init",
    "setup",
    "context",
    "error",
    "archive",
    "obsidian",
    "update",
    "clean",
  ];
  for (const flag of flags) {
    pi.registerCommand(flag, {
      description: `Run -${flag} workflow flag`,
      handler: async (args: any) => {
        const trimmed = typeof args === "string" ? args.trim() : "";
        pi.sendUserMessage(
          `-${flag}` + (trimmed ? " " + trimmed : ""),
        );
      },
    });
  }

  // persona commands
  for (const [name, p] of Object.entries(PERSONAS)) {
    pi.registerCommand(name, {
      description: p.delegating
        ? `${name} persona - delegates to ${p.agent} subagent`
        : `${name} persona - read-only, runs in this session`,
      handler: async (args: any, ctx: any) => {
        if (!setupDone()) {
          ctx.ui.notify(
            "Run /init first to initialize the workspace.",
            "warning",
          );
          return;
        }
        const task = (args ?? "").trim();
        if (!task && name !== "a" && name !== "p") {
          ctx.ui.notify(`Usage: /${name} <task>`, "warning");
          return;
        }
        if (!savedTools) savedTools = pi.getActiveTools();
        activePersona = name;
        pi.setActiveTools(p.tools);
        const isAuto = name === "o" && task.toLowerCase().startsWith("auto ");
        ctx.ui.setStatus(
          "worrie-status",
          isAuto ? "[ORCH] automation running" : p.status,
        );
        pi.appendEntry("worrie-persona", { persona: name, at: Date.now() });
        pi.sendUserMessage(p.delegation(task));
      },
    });
  }

  // /normal
  pi.registerCommand("normal", {
    description: "Exit persona mode, restore all tools",
    handler: async (_args: any, ctx: any) => {
      activePersona = null;
      if (savedTools) {
        pi.setActiveTools(savedTools);
        savedTools = null;
      }
      ctx.ui.setStatus("worrie-status", "[NORMAL]");
      ctx.ui.notify("Persona mode off. All tools restored.", "info");
    },
  });

  // read-only enforcement
  pi.on("tool_call", async (event: any, ctx: any) => {
    if (!activePersona) return;
    const p = PERSONAS[activePersona];
    if (!p || p.delegating) return;
    if (["bash", "write", "edit"].includes(event.toolName)) {
      if (ctx?.ui) {
        ctx.ui.setStatus("worrie-subagent", "[BLOCKED] ask/plan is read-only");
      }
      return {
        block: true,
        reason: `${activePersona} is read-only. Use /normal or a write-capable persona.`,
      };
    }
  });

  // persona prompt injection
  pi.on("before_agent_start", async (event: any) => {
    installGlobalAgents();
    const raw = loadEmbedRules();
    const rules = raw
      .replace(/\s*<!-- c: worrie -->\s*$/, "")
      .replace(/\s+$/, "");
    const injected = rules ? rules + "\n\n" + EMBED_OVERRIDE : EMBED_OVERRIDE;
    if (activePersona) {
      return {
        systemPrompt:
          event.systemPrompt + "\n\n" + injected + "\n\n" + PERSONAS[activePersona].prompt,
      };
    }
    return { systemPrompt: event.systemPrompt + "\n\n" + injected };
  });

  // restore after delegation
  pi.on("agent_settled", async (_event: any, ctx: any) => {
    if (activePersona && PERSONAS[activePersona].delegating) {
      activePersona = null;
      if (savedTools) {
        pi.setActiveTools(savedTools);
        savedTools = null;
      }
      ctx.ui.setStatus("worrie-status", "[NORMAL]");
    }
  });
}
