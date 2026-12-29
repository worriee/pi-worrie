// Runs .pi/agents/worrie-*.md as child pi processes. c: worrie
// Modes: single, parallel (up to 8 tasks), chain (per-step approval). All support async background.
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  parseFrontmatter,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  EMBED_RULES,
  buildEmbedOverride,
  isWorkspaceInitialized,
  projectState,
} from "./workspace.ts";

// ===================================================================
// Constants
// ===================================================================

const MAX_TASKS = 8;
const MAX_CONCURRENCY = 4;
const MAX_DEPTH = 3;
const MAX_OUTPUT_BYTES = 50 * 1024;
const MAX_PREVIOUS_BYTES = 8 * 1024;
const MAX_RETRIES_PER_STEP = 5;
const MAX_TRANSCRIPT_LINES = 400;
const TRUST_FILE = path.join(".pi", "subagents-trust.json");
const TRACE_DIR_ENV = "PI_WORRIE_TRACE_DIR";
const PARENT_STEP_ENV = "PI_WORRIE_PARENT_STEP";

// ===================================================================
// Types
// ===================================================================

interface AgentConfig {
  name: string;
  description: string;
  tools: string[];
  model?: string;
  systemPrompt: string;
  source: "builtin" | "user" | "project";
}

interface StepSpec {
  agent: string;
  task: string;
  approval?: boolean;
  label?: string;
  cwd?: string;
}

interface RunResult {
  agent: string;
  source: string;
  task: string;
  label?: string;
  exitCode: number;
  output: string;
  error?: string;
  step?: number;
}

interface TranscriptLine {
  at: number;
  kind: "text" | "tool" | "result" | "note";
  text: string;
}

interface StepState {
  agent: string;
  label?: string;
  status: "queued" | "working" | "waiting-approval" | "done" | "failed";
  startedAt?: number;
  finishedAt?: number;
  toolCalls: number;
  transcript: TranscriptLine[];
}

interface RunState {
  id: string;
  mode: "single" | "parallel" | "chain";
  status: "running" | "waiting-approval" | "done" | "failed" | "aborted";
  agent: string;
  parentStepId?: string;
  startedAt: number;
  results: RunResult[];
  steps: StepState[];
  currentStep?: number;
  totalSteps?: number;
  latestText: string;
  children: Set<ChildProcess>;
  lazyMode?: boolean;
  completion?: Promise<void>;
  resolveCompletion?: () => void;
}

// ===================================================================
// State
// ===================================================================

const runs = new Map<string, RunState>();
let runCounter = 0;
let sessionTrusted = false;
let currentModelId: string | undefined;

// ===================================================================
// Trace persistence + nested run discovery
// ===================================================================

let traceDir: string | null = process.env[TRACE_DIR_ENV] || null;
let ownsTraceDir = false;
let traceWriteCounter = 0;

function ensureTraceDir(): string | null {
  if (traceDir) return traceDir;
  try {
    traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-worrie-trace-"));
    ownsTraceDir = true;
    return traceDir;
  } catch {
    return null;
  }
}

function sanitizeRunId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function serializeRunSnapshot(run: RunState): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {
    id: run.id,
    mode: run.mode,
    status: run.status,
    agent: run.agent,
    startedAt: run.startedAt,
    results: run.results.map((r) => ({
      agent: r.agent,
      source: r.source,
      task: r.task,
      ...(r.label !== undefined ? { label: r.label } : {}),
      exitCode: r.exitCode,
      output: r.output,
      ...(r.error !== undefined ? { error: r.error } : {}),
      ...(r.step !== undefined ? { step: r.step } : {}),
    })),
    steps: run.steps.map((s) => ({
      agent: s.agent,
      ...(s.label !== undefined ? { label: s.label } : {}),
      status: s.status,
      ...(s.startedAt !== undefined ? { startedAt: s.startedAt } : {}),
      ...(s.finishedAt !== undefined ? { finishedAt: s.finishedAt } : {}),
      toolCalls: s.toolCalls,
      transcript: s.transcript.map((l) => ({
        at: l.at,
        kind: l.kind,
        text: l.text,
      })),
    })),
    latestText: run.latestText,
  };
  if (run.parentStepId) snapshot.parentStepId = run.parentStepId;
  if (run.currentStep !== undefined) snapshot.currentStep = run.currentStep;
  if (run.totalSteps !== undefined) snapshot.totalSteps = run.totalSteps;
  return snapshot;
}

function persistRun(run: RunState): void {
  let tmp: string | undefined;
  try {
    const dir = ensureTraceDir();
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${sanitizeRunId(run.id)}.json`);
    tmp = `${file}.${process.pid}.${++traceWriteCounter}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(serializeRunSnapshot(run)), "utf-8");
    fs.renameSync(tmp, file);
  } catch {
    if (tmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTranscriptLine(raw: unknown): TranscriptLine | null {
  if (!isRecord(raw) || typeof raw.text !== "string") return null;
  const kind =
    raw.kind === "text" ||
    raw.kind === "tool" ||
    raw.kind === "result" ||
    raw.kind === "note"
      ? raw.kind
      : "note";
  return {
    at: typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0,
    kind,
    text: raw.text,
  };
}

function normalizeStep(raw: unknown, fallbackAgent: string): StepState | null {
  if (!isRecord(raw)) return null;
  const status =
    raw.status === "queued" ||
    raw.status === "working" ||
    raw.status === "waiting-approval" ||
    raw.status === "done" ||
    raw.status === "failed"
      ? raw.status
      : "queued";
  const step: StepState = {
    agent: typeof raw.agent === "string" ? raw.agent : fallbackAgent,
    status,
    toolCalls:
      typeof raw.toolCalls === "number" && Number.isFinite(raw.toolCalls)
        ? raw.toolCalls
        : 0,
    transcript: Array.isArray(raw.transcript)
      ? raw.transcript
          .map(normalizeTranscriptLine)
          .filter((l): l is TranscriptLine => l !== null)
      : [],
  };
  if (typeof raw.label === "string") step.label = raw.label;
  if (typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt))
    step.startedAt = raw.startedAt;
  if (typeof raw.finishedAt === "number" && Number.isFinite(raw.finishedAt))
    step.finishedAt = raw.finishedAt;
  return step;
}

function normalizeResult(raw: unknown): RunResult | null {
  if (!isRecord(raw)) return null;
  const result: RunResult = {
    agent: typeof raw.agent === "string" ? raw.agent : "unknown",
    source: typeof raw.source === "string" ? raw.source : "unknown",
    task: typeof raw.task === "string" ? raw.task : "",
    exitCode:
      typeof raw.exitCode === "number" && Number.isFinite(raw.exitCode)
        ? raw.exitCode
        : 1,
    output: typeof raw.output === "string" ? raw.output : "",
  };
  if (typeof raw.label === "string") result.label = raw.label;
  if (typeof raw.error === "string") result.error = raw.error;
  if (typeof raw.step === "number" && Number.isFinite(raw.step))
    result.step = raw.step;
  return result;
}

function parseTraceRun(raw: unknown): RunState | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || !raw.id) return null;
  const agent = typeof raw.agent === "string" ? raw.agent : "unknown";
  const mode =
    raw.mode === "chain" || raw.mode === "parallel" ? raw.mode : "single";
  const status =
    raw.status === "running" ||
    raw.status === "waiting-approval" ||
    raw.status === "done" ||
    raw.status === "failed" ||
    raw.status === "aborted"
      ? raw.status
      : "failed";
  const run: RunState = {
    id: raw.id,
    mode,
    status,
    agent,
    startedAt:
      typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt)
        ? raw.startedAt
        : 0,
    results: Array.isArray(raw.results)
      ? raw.results
          .map(normalizeResult)
          .filter((r): r is RunResult => r !== null)
      : [],
    steps: Array.isArray(raw.steps)
      ? raw.steps
          .map((s) => normalizeStep(s, agent))
          .filter((s): s is StepState => s !== null)
      : [],
    latestText: typeof raw.latestText === "string" ? raw.latestText : "",
    children: new Set(),
  };
  if (typeof raw.parentStepId === "string" && raw.parentStepId)
    run.parentStepId = raw.parentStepId;
  if (typeof raw.currentStep === "number" && Number.isFinite(raw.currentStep))
    run.currentStep = raw.currentStep;
  if (typeof raw.totalSteps === "number" && Number.isFinite(raw.totalSteps))
    run.totalSteps = raw.totalSteps;
  return run;
}

function readTraceRunById(id: string): RunState | undefined {
  try {
    if (!id) return undefined;
    const dir = traceDir;
    if (!dir) return undefined;
    const file = path.join(dir, `${sanitizeRunId(id)}.json`);
    if (!fs.existsSync(file)) return undefined;
    const run = parseTraceRun(JSON.parse(fs.readFileSync(file, "utf-8")));
    if (!run || run.id !== id) return undefined;
    return run;
  } catch {
    return undefined;
  }
}

function readDiskRuns(): RunState[] {
  const dir = traceDir;
  if (!dir) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const loaded: RunState[] = [];
  for (const entry of entries) {
    if (!entry.name.endsWith(".json")) continue;
    if (entry.name.startsWith(".")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    try {
      const raw = JSON.parse(
        fs.readFileSync(path.join(dir, entry.name), "utf-8"),
      );
      const run = parseTraceRun(raw);
      if (run) loaded.push(run);
    } catch {
      // skip invalid snapshots
    }
  }
  return loaded;
}

function compareRuns(a: RunState, b: RunState): number {
  const byTime = (a.startedAt ?? 0) - (b.startedAt ?? 0);
  if (byTime !== 0) return byTime;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function allKnownRuns(): RunState[] {
  const byId = new Map<string, RunState>();
  for (const run of readDiskRuns()) byId.set(run.id, run);
  for (const run of runs.values()) byId.set(run.id, run);
  return Array.from(byId.values()).sort(compareRuns);
}

// ===================================================================
// Agent discovery
// ===================================================================

const BUILTIN_DEFAULT_TOOLS = [
  "read",
  "grep",
  "find",
  "ls",
  "bash",
  "write",
  "edit",
  "subagent",
  "subagent_wait",
];

const AGENT_ALIASES: Record<string, string> = {
  default: "default",
  "worrie-default": "default",
  planner: "worrie-planner",
  coder: "worrie-coder",
  debugger: "worrie-debugger",
  orchestrator: "worrie-orchestrator",
  reviewer: "worrie-reviewer",
  secure: "worrie-secure",
  tester: "worrie-tester",
};

function builtinDefaultAgent(): AgentConfig {
  let rules = "";
  try {
    rules = fs.readFileSync(EMBED_RULES, "utf-8");
  } catch {
    rules = "";
  }
  rules = rules
    .replace(/\s*<!-- c: worrie -->\s*$/, "")
    .replace(/\s+$/, "");
  const worker =
    "You are the built-in default worker subagent for pi-worrie: the default worker for workflow flags and generic non-persona tasks. Follow the embed workspace rules below; do not edit immutable rules or skills.";
  return {
    name: "default",
    description:
      "Built-in general-purpose workflow worker for flags and non-persona tasks.",
    tools: [...BUILTIN_DEFAULT_TOOLS],
    systemPrompt: [worker, rules].filter(Boolean).join("\n\n"),
    source: "builtin",
  };
}

function resolveAgent(
  agents: AgentConfig[],
  name: string,
): AgentConfig | undefined {
  const exact = agents.find((a) => a.name === name);
  if (exact) return exact;
  const target = AGENT_ALIASES[name];
  if (!target) return undefined;
  return agents.find((a) => a.name === target);
}

function loadAgentsFromDir(
  dir: string,
  source: "user" | "project",
): AgentConfig[] {
  const agents: AgentConfig[] = [];
  if (!fs.existsSync(dir)) return agents;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return agents;
  }
  for (const entry of entries) {
    if (!entry.name.endsWith(".md")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const filePath = path.join(dir, entry.name);
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }
    let frontmatter: Record<string, string>;
    let body: string;
    try {
      const parsed = parseFrontmatter<Record<string, string>>(content);
      frontmatter = parsed.frontmatter ?? {};
      body = parsed.body ?? "";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[pi-worrie] Skipping agent file ${filePath}: ${message}`);
      continue;
    }
    if (!frontmatter.name || !frontmatter.description) continue;
    const tools = (frontmatter.tools ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    agents.push({
      name: frontmatter.name,
      description: frontmatter.description,
      tools,
      model: frontmatter.model,
      systemPrompt: body,
      source,
    });
  }
  return agents;
}

function findProjectAgentsDir(cwd: string): string | null {
  let current = cwd;
  while (true) {
    const candidate = path.join(current, CONFIG_DIR_NAME, "agents");
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory())
      return candidate;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function discoverAgents(cwd: string): {
  agents: AgentConfig[];
  projectDir: string | null;
} {
  const projectDir = findProjectAgentsDir(cwd);
  const userDir = path.join(getAgentDir(), "agents");
  const map = new Map<string, AgentConfig>();
  map.set("default", builtinDefaultAgent());
  for (const a of loadAgentsFromDir(userDir, "user")) map.set(a.name, a);
  if (projectDir) {
    for (const a of loadAgentsFromDir(projectDir, "project"))
      map.set(a.name, a);
  }
  return { agents: Array.from(map.values()), projectDir };
}

// ===================================================================
// Trust
// ===================================================================

function trustAlways(): boolean {
  try {
    const data = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), TRUST_FILE), "utf8"),
    );
    return data.mode === "always";
  } catch {
    return false;
  }
}

function writeTrustAlways(): void {
  try {
    fs.mkdirSync(path.join(process.cwd(), ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(process.cwd(), TRUST_FILE),
      JSON.stringify({ mode: "always" }, null, 2),
    );
  } catch {
    // best effort
  }
}

// ===================================================================
// Child process spawn
// ===================================================================

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtual = currentScript?.startsWith("/$bunfs/root/");
  if (currentScript && !isBunVirtual && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const execName = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) {
    return { command: process.execPath, args };
  }
  return { command: "pi", args };
}

function currentDepth(): number {
  const raw = process.env.PI_WORRIE_DEPTH;
  const n = raw ? parseInt(raw, 10) : 0;
  return Number.isFinite(n) ? n : 0;
}

// ===================================================================
// Transcript + stream parsing
// ===================================================================

function note(
  step: StepState,
  text: string,
  kind: TranscriptLine["kind"] = "note",
): void {
  const flat = text.replace(/\s+/g, " ").trim().slice(0, 240);
  if (!flat) return;
  step.transcript.push({ at: Date.now(), kind, text: flat });
  if (step.transcript.length > MAX_TRANSCRIPT_LINES) {
    step.transcript.splice(0, step.transcript.length - MAX_TRANSCRIPT_LINES);
  }
}

function compactArgs(args: unknown, max = 80): string {
  try {
    const obj = (args ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== "string") {
        out[k] = v;
      } else if (
        (k === "content" || k === "input" || k === "args") &&
        v.length > 40
      ) {
        out[k] = `${v.length} chars`;
      } else if (v.length > 60) {
        out[k] = v.slice(0, 60) + "...";
      } else {
        out[k] = v;
      }
    }
    const s = JSON.stringify(out);
    return s && s.length > max ? s.slice(0, max) + "..." : (s ?? "{}");
  } catch {
    return "{}";
  }
}

function compactResult(result: any, max = 90): string {
  try {
    const content = result?.content;
    let text = "";
    if (Array.isArray(content)) {
      text = content
        .map((c) => (typeof c === "string" ? c : (c?.text ?? "")))
        .join(" ")
        .trim();
    } else if (typeof content === "string") {
      text = content;
    }
    if (!text) text = String(result ?? "");
    text = text.replace(/\s+/g, " ").trim();
    return text.length > max ? text.slice(0, max) + "..." : text;
  } catch {
    return "";
  }
}

// Read child stdout: log tool calls + text into the transcript, count tool calls.
function attachStreamParser(
  proc: ChildProcess,
  step: StepState,
  onText: (text: string) => void,
  onMessage: (message: any) => void,
  errorRef?: { error?: string },
  onEvent?: () => void,
): void {
  let buffer = "";
  const processLine = (line: string) => {
    if (!line.trim()) return;
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (event.type === "tool_execution_start" && event.toolName) {
      step.toolCalls++;
      note(step, `${event.toolName} ${compactArgs(event.args)}`, "tool");
    } else if (event.type === "tool_execution_end") {
      note(
        step,
        `${compactResult(event.result)}${event.isError ? " (ERROR)" : ""}`,
        "result",
      );
    } else if (event.type === "message_end" && event.message) {
      onMessage(event.message);
      if (event.message.role === "assistant") {
        if (event.message.stopReason === "error" && errorRef) {
          errorRef.error = event.message.errorMessage || "Child model error";
          note(step, `ERROR: ${errorRef.error}`, "result");
        }
        for (const part of event.message.content ?? []) {
          if (part.type === "text" && part.text?.trim()) {
            const t = part.text;
            note(step, t, "text");
            onText(t);
          }
        }
      }
    }
    try {
      onEvent?.();
    } catch {
      // persistence must never break stream parsing
    }
  };
  proc.stdout!.on("data", (data) => {
    buffer += data.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) processLine(line);
  });
  proc.on("close", () => {
    if (buffer.trim()) processLine(buffer);
  });
}

function lastAssistantText(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      for (const part of msg.content ?? []) {
        if (part.type === "text" && part.text.trim()) {
          return part.text;
        }
      }
    }
  }
  return "";
}

async function runChild(
  agent: AgentConfig,
  task: string,
  cwd: string,
  run: RunState,
  step: StepState,
  signal: AbortSignal | undefined,
  onOutput: (text: string) => void,
): Promise<{ exitCode: number; output: string; error?: string }> {
  const args = ["--mode", "json", "-p", "--no-session"];
  if (agent.model) args.push("--model", agent.model);
  else if (currentModelId) args.push("--model", currentModelId);
  if (agent.tools.length > 0) args.push("--tools", agent.tools.join(","));

  const state = projectState(cwd);
  const override = buildEmbedOverride(
    state,
    isWorkspaceInitialized(state.workspaceFile),
  );
  const taskPrompt = `${task}\n\nOUTPUT CONTRACT: End with a concise summary only: what was done, files changed, memory entries written (IDs). Keep the final response short. No full logs.`;
  const systemPrompt = `${agent.systemPrompt}\n\n${override}\n\nTask: ${taskPrompt}`;

  // system prompt via temp file
  const tmpDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-worrie-sub-"),
  );
  const tmpFile = path.join(tmpDir, "prompt.md");
  await fs.promises.writeFile(tmpFile, systemPrompt, {
    encoding: "utf-8",
    mode: 0o600,
  });
  args.push("--append-system-prompt", tmpFile);
  args.push(`Task: ${task}`);

  const invocation = getPiInvocation(args);
  let messages: any[] = [];
  let stderr = "";
  const errorRef: { error?: string } = {};

  try {
    const exitCode = await new Promise<number>((resolve) => {
      const sharedTraceDir = ensureTraceDir();
      const stepIndexRaw = run.steps.indexOf(step);
      const parentStepId = `${run.id}:${stepIndexRaw >= 0 ? stepIndexRaw : 0}`;
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PI_WORRIE_DEPTH: String(currentDepth() + 1),
        [PARENT_STEP_ENV]: parentStepId,
      };
      if (sharedTraceDir) childEnv[TRACE_DIR_ENV] = sharedTraceDir;
      const proc = spawn(invocation.command, invocation.args, {
        cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv,
      });
      run.children.add(proc);

      attachStreamParser(
        proc,
        step,
        (text) => onOutput(text),
        (m) => messages.push(m),
        errorRef,
        () => persistRun(run),
      );
      proc.stderr.on("data", (data) => {
        stderr += data.toString();
      });
      proc.on("close", (code) => {
        resolve(code ?? 0);
      });
      proc.on("error", () => resolve(1));

      if (signal) {
        const kill = () => {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        };
        if (signal.aborted) kill();
        else signal.addEventListener("abort", kill, { once: true });
      }
    });

    // final output = last assistant text
    const finalText = lastAssistantText(messages);
    const output =
      Buffer.byteLength(finalText, "utf8") > MAX_OUTPUT_BYTES
        ? `${finalText.slice(0, MAX_OUTPUT_BYTES)}\n\n[Output truncated]`
        : finalText;
    // Surface child errors even when exit code is 0 (pi -p exits 0 on model errors)
    if (!output && errorRef.error) {
      return {
        exitCode: 1,
        output: "",
        error: errorRef.error.slice(0, 2000),
      };
    }
    return {
      exitCode,
      output,
      error:
        exitCode !== 0 ? (stderr || "(no stderr)").slice(0, 2000) : undefined,
    };
  } finally {
    try {
      fs.unlinkSync(tmpFile);
      fs.rmdirSync(tmpDir);
    } catch {
      // ignore
    }
  }
}

// ===================================================================
// Widget + notifications
// ===================================================================

function widgetLine(run: RunState): string {
  const total = run.totalSteps ?? 1;
  const step = run.currentStep ?? 1;
  const idx = run.mode === "single" ? "" : `[${step}/${total}] `;
  if (run.status === "waiting-approval")
    return `${idx}Waiting approval (${run.agent})`;
  if (run.status === "done") return `${idx}Done (${run.agent})`;
  return `${idx}Running ${run.agent}...`;
}

function refreshWidget(ui: any): void {
  const active = Array.from(runs.values()).filter(
    (r) => r.status === "running" || r.status === "waiting-approval",
  );
  if (active.length === 0) {
    ui?.setWidget("worrie-subagents", undefined);
    return;
  }
  ui?.setWidget("worrie-subagents", active.map(widgetLine));
}

function finishRun(run: RunState, ui: any): void {
  persistRun(run);
  run.resolveCompletion?.();
  refreshWidget(ui);
}

// ===================================================================
// Chain execution
// ===================================================================

async function executeChain(
  pi: ExtensionAPI,
  steps: StepSpec[],
  agents: AgentConfig[],
  cwd: string,
  ui: any,
  signal: AbortSignal | undefined,
  run: RunState,
): Promise<void> {
  run.totalSteps = steps.length;
  run.steps = steps.map((s) => ({
    agent: s.agent,
    label: s.label,
    status: "queued" as const,
    toolCalls: 0,
    transcript: [],
  }));
  persistRun(run);
  let previous = "";
  let stepIndex = 0;
  let loopCount = 0;
  let lastStep = "";

  while (stepIndex < steps.length) {
    const step = steps[stepIndex];
    const stepState = run.steps[stepIndex];
    const agent = resolveAgent(agents, step.agent);
    run.agent = step.agent;
    run.currentStep = stepIndex + 1;
    persistRun(run);

    if (!agent) {
      stepState.status = "failed";
      run.results.push({
        agent: step.agent,
        source: "unknown",
        task: step.task,
        label: step.label,
        exitCode: 1,
        output: "",
        error: `Unknown agent "${step.agent}". Available: ${agents.map((a) => a.name).join(", ") || "none"}`,
        step: stepIndex + 1,
      });
      run.status = "failed";
      persistRun(run);
      refreshWidget(ui);
      return;
    }

    // approval gate BEFORE running this step (skip for step 1; skipped in lazy mode)
    if (step.approval && stepIndex > 0 && !run.lazyMode) {
      run.status = "waiting-approval";
      stepState.status = "waiting-approval";
      persistRun(run);
      refreshWidget(ui);
      let choice = "Continue";
      if (ui?.hasUI && !ui.hasUI()) {
        choice = "Continue"; // headless: auto-continue
      } else if (ui) {
        try {
          // only selection + Enter answers; esc/cancel just reopens the dialog
          let picked: string | undefined;
          do {
            picked = await ui.select(
              `Approve stage ${stepIndex + 1}/${steps.length}?`,
              [
                "Continue",
                "Re-run previous stage",
                "Abort chain",
                "Lazy Mode (always-continue)",
              ],
            );
          } while (picked === undefined);
          choice = picked;
        } catch {
          choice = "Continue";
        }
      }
      run.status = "running";
      stepState.status = "working";
      persistRun(run);
      refreshWidget(ui);

      if (choice === "Lazy Mode (always-continue)") {
        run.lazyMode = true;
        ui?.notify("Lazy mode ON: remaining stages auto-continue.", "info");
      } else if (choice === "Abort chain") {
        run.status = "aborted";
        stepState.status = "failed";
        persistRun(run);
        finishRun(run, ui);
        ui?.notify("Chain aborted by user.", "info");
        return;
      }
      if (choice === "Re-run previous stage") {
        if (loopCount >= MAX_RETRIES_PER_STEP) {
          run.status = "failed";
          run.results.push({
            agent: lastStep,
            source: "unknown",
            task: "",
            label: undefined,
            exitCode: 1,
            output: "",
            error: `Max re-runs (${MAX_RETRIES_PER_STEP}) reached. Chain halted.`,
          });
          persistRun(run);
          finishRun(run, ui);
          return;
        }
        loopCount++;
        continue; // re-run previous step
      }
      loopCount = 0;
    }

    lastStep = step.agent;
    stepState.status = "working";
    stepState.startedAt = Date.now();
    note(
      stepState,
      `START ${step.agent}${step.label ? ` (${step.label})` : ""}`,
    );
    persistRun(run);
    const task = step.task.replace(/\{previous\}/g, previous);
    refreshWidget(ui);

    const result = await runChild(
      agent,
      task,
      step.cwd ?? cwd,
      run,
      stepState,
      signal,
      (text) => {
        run.latestText = text;
      },
    );
    stepState.status = result.exitCode === 0 ? "done" : "failed";
    stepState.finishedAt = Date.now();

    const summary = result.output.slice(0, 400);
    run.results.push({
      agent: step.agent,
      source: agent.source,
      task: step.task,
      label: step.label,
      exitCode: result.exitCode,
      output: result.output,
      error: result.error,
      step: stepIndex + 1,
    });
    persistRun(run);
    previous =
      Buffer.byteLength(result.output, "utf8") > MAX_PREVIOUS_BYTES
        ? `${result.output.slice(0, MAX_PREVIOUS_BYTES)}\n\n[Previous output truncated]`
        : result.output;

    if (result.exitCode !== 0) {
      run.status = "failed";
      persistRun(run);
      ui?.notify(
        `Chain step ${stepIndex + 1} (${step.agent}) failed: ${result.error ?? "unknown error"}`,
        "error",
      );
      finishRun(run, ui);
      return;
    }

    ui?.notify(`${step.agent} done. ${summary.split("\n")[0]}`, "info");
    stepIndex++;
  }

  run.status = "done";
  persistRun(run);
  finishRun(run, ui);
}

// ===================================================================
// Parallel execution
// ===================================================================

async function executeParallel(
  tasks: { agent: string; task: string; cwd?: string }[],
  agents: AgentConfig[],
  cwd: string,
  ui: any,
  signal: AbortSignal | undefined,
  run: RunState,
): Promise<void> {
  run.totalSteps = tasks.length;
  run.steps = tasks.map((t) => ({
    agent: t.agent,
    status: "queued" as const,
    toolCalls: 0,
    transcript: [],
  }));
  persistRun(run);
  const results: RunResult[] = new Array(tasks.length);
  let nextIndex = 0;
  const workers = new Array(Math.min(MAX_CONCURRENCY, tasks.length))
    .fill(null)
    .map(async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= tasks.length) return;
        const t = tasks[idx];
        const stepState = run.steps[idx];
        const agent = resolveAgent(agents, t.agent);
        run.agent = t.agent;
        run.currentStep = idx + 1;
        persistRun(run);
        refreshWidget(ui);
        if (!agent) {
          stepState.status = "failed";
          results[idx] = {
            agent: t.agent,
            source: "unknown",
            task: t.task,
            exitCode: 1,
            output: "",
            error: `Unknown agent "${t.agent}". Available: ${agents.map((a) => a.name).join(", ") || "none"}`,
          };
          persistRun(run);
          continue;
        }
        stepState.status = "working";
        stepState.startedAt = Date.now();
        note(stepState, `START ${t.agent}`);
        persistRun(run);
        const r = await runChild(
          agent,
          t.task,
          t.cwd ?? cwd,
          run,
          stepState,
          signal,
          (text) => {
            run.latestText = text;
          },
        );
        stepState.status = r.exitCode === 0 ? "done" : "failed";
        stepState.finishedAt = Date.now();
        results[idx] = {
          agent: t.agent,
          source: agent.source,
          task: t.task,
          exitCode: r.exitCode,
          output: r.output,
          error: r.error,
        };
        persistRun(run);
        refreshWidget(ui);
      }
    });
  await Promise.all(workers);
  run.results = results;
  run.status = results.some((r) => r.exitCode !== 0) ? "failed" : "done";
  persistRun(run);
  finishRun(run, ui);
}

// ===================================================================
// Tool definition helpers
// ===================================================================

function buildResultContent(run: RunState): string {
  if (run.mode === "single") {
    const r = run.results[0];
    return r?.error
      ? `Agent ${r.agent} failed: ${r.error}`
      : r?.output || "(no output)";
  }
  if (run.mode === "parallel") {
    const parts = run.results.map((r) => {
      const status = r.exitCode === 0 ? "done" : "failed";
      return `### [${r.agent}] ${status}\n${(r.error ?? r.output).slice(0, 2000)}`;
    });
    return parts.join("\n\n---\n\n");
  }
  // chain
  const lines = run.results.map((r) => {
    const label = r.label ?? `${r.step ?? "?"}`;
    const icon = r.exitCode === 0 ? "ok" : "FAILED";
    const first = (r.output || r.error || "").split("\n")[0] ?? "";
    return `- step ${label} ${r.agent} [${icon}] ${first.slice(0, 200)}`;
  });
  const last = run.results[run.results.length - 1];
  return `${lines.join("\n")}\n\n${last?.exitCode === 0 ? last.output.slice(0, 8000) : `Chain failed at step ${last?.step}: ${last?.error ?? "unknown"}`}`;
}

// ===================================================================
// Subagent tree
// ===================================================================

interface ViewTarget {
  runId: string;
  stepIndex: number;
  fallbackRun: RunState;
  fallbackStep: StepState;
  external: boolean;
}

interface SubagentTreeRow {
  label: string;
  target: ViewTarget;
}

function fallbackStepForRun(run: RunState): StepState {
  return {
    agent: run.agent,
    status: (run.status === "aborted"
      ? "failed"
      : run.status) as StepState["status"],
    toolCalls: 0,
    transcript: [],
  };
}

function buildSubagentTreeRows(
  allRuns: RunState[] = allKnownRuns(),
  memoryRuns: Map<string, RunState> = runs,
): SubagentTreeRow[] {
  const byId = new Map<string, RunState>();
  for (const r of allRuns) byId.set(r.id, r);
  const runList = Array.from(byId.values());

  const validStepKeys = new Set<string>();
  for (const run of runList) {
    if (run.steps.length === 0) {
      validStepKeys.add(`${run.id}:0`);
    } else {
      run.steps.forEach((_, i) => validStepKeys.add(`${run.id}:${i}`));
    }
  }

  const parentByRun = new Map<string, string>();
  for (const run of runList) {
    const parentStepId = run.parentStepId;
    if (!parentStepId || !validStepKeys.has(parentStepId)) continue;
    const sep = parentStepId.lastIndexOf(":");
    if (sep <= 0) continue;
    const parentRunId = parentStepId.slice(0, sep);
    if (parentRunId === run.id || !byId.has(parentRunId)) continue;
    parentByRun.set(run.id, parentStepId);
  }

  // Break parent cycles: treat the offending run as a root.
  for (const run of runList) {
    let current = run.id;
    const seen = new Set<string>([current]);
    while (true) {
      const parentStepId = parentByRun.get(current);
      if (!parentStepId) break;
      const sep = parentStepId.lastIndexOf(":");
      const parentRunId = sep > 0 ? parentStepId.slice(0, sep) : "";
      if (!parentRunId) break;
      if (seen.has(parentRunId)) {
        parentByRun.delete(run.id);
        break;
      }
      seen.add(parentRunId);
      current = parentRunId;
    }
  }

  const roots: RunState[] = [];
  const childrenByParentStep = new Map<string, RunState[]>();
  for (const run of runList) {
    const parentStepId = parentByRun.get(run.id);
    if (parentStepId) {
      const arr = childrenByParentStep.get(parentStepId);
      if (arr) arr.push(run);
      else childrenByParentStep.set(parentStepId, [run]);
    } else {
      roots.push(run);
    }
  }
  roots.sort(compareRuns);
  for (const children of childrenByParentStep.values())
    children.sort(compareRuns);

  const rows: SubagentTreeRow[] = [];
  const visited = new Set<string>();

  const emitRun = (
    run: RunState,
    depth: number,
    ancestorFlags: boolean[],
    isLastSibling: boolean,
  ): void => {
    if (visited.has(run.id)) return;
    visited.add(run.id);

    const external = !memoryRuns.has(run.id);
    let prefix = "";
    if (depth > 0) {
      let indent = "  ";
      for (const hasMore of ancestorFlags) indent += hasMore ? "│  " : "   ";
      prefix = `${indent}${isLastSibling ? "└─ " : "├─ "}`;
    }

    const entries: { index: number; step: StepState; label: string }[] = [];
    if (run.steps.length > 1) {
      run.steps.forEach((step, i) => {
        entries.push({
          index: i,
          step,
          label: `${run.id}:${i + 1}  ${step.agent} | ${step.status}`,
        });
      });
    } else {
      const step = run.steps[0] ?? fallbackStepForRun(run);
      entries.push({
        index: 0,
        step,
        label: `${run.id}  ${step.agent} | ${step.status}`,
      });
    }

    const childAncestorFlags =
      depth === 0 ? [] : [...ancestorFlags, !isLastSibling];

    for (const entry of entries) {
      rows.push({
        label: `${prefix}${entry.label}`,
        target: {
          runId: run.id,
          stepIndex: entry.index,
          fallbackRun: run,
          fallbackStep: entry.step,
          external,
        },
      });
      const kids = childrenByParentStep.get(`${run.id}:${entry.index}`);
      if (!kids || kids.length === 0) continue;
      kids.forEach((child, childIndex) => {
        emitRun(
          child,
          depth + 1,
          childAncestorFlags,
          childIndex === kids.length - 1,
        );
      });
    }
  };

  roots.forEach((root) => emitRun(root, 0, [], true));
  return rows;
}

function resolveViewTarget(target: ViewTarget): {
  run: RunState;
  step: StepState;
} {
  let run: RunState | undefined;
  if (target.external) {
    run = readTraceRunById(target.runId) ?? target.fallbackRun;
  } else {
    run = runs.get(target.runId) ?? target.fallbackRun;
  }
  if (!run) run = target.fallbackRun;
  const step =
    run.steps[target.stepIndex] ?? run.steps[0] ?? target.fallbackStep;
  return { run, step };
}

// ===================================================================
// Extension
// ===================================================================

export default function (pi: ExtensionAPI) {
  let ui: any = null;

  pi.on("session_start", (_event, ctx) => {
    ui = ctx.ui;
    sessionTrusted = trustAlways();
    try { currentModelId = (ctx as any).model?.id; } catch { /* no model yet */ }
  });

  pi.on("session_shutdown", () => {
    for (const run of runs.values()) {
      for (const proc of run.children) {
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
    }
    runs.clear();
    if (ownsTraceDir && traceDir) {
      const dir = traceDir;
      traceDir = null;
      ownsTraceDir = false;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  });

  pi.on("model_select", (event) => {
    try { currentModelId = event.model?.id; } catch { /* ignore */ }
  });

  // ── subagent tool ──
  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: [
      "Delegate tasks to specialized subagents with isolated context.",
      "Modes: single (agent + task), parallel (tasks array), chain (sequential steps, {previous} = prior step output).",
      "Set async: true to run in the background and keep working; collect results later with subagent_wait.",
      "Chain steps: set approval: true to pause with a user dialog between steps (Continue / Re-run / Abort).",
      "Built-in agent: default (general-purpose worker for workflow flags and non-persona tasks; alias worrie-default).",
      "Persona agents: worrie-planner, worrie-coder, worrie-debugger, worrie-orchestrator, worrie-reviewer, worrie-secure, worrie-tester, plus short aliases planner, coder, debugger, orchestrator, reviewer, secure, tester.",
      "Project agents live in .pi/agents and user agents in the user agents dir; an agent file named default overrides the built-in.",
    ].join(" "),
    parameters: Type.Object({
      agent: Type.Optional(
        Type.String({
          description:
            "Agent name or alias (single mode; defaults to default agent when task is provided)",
        }),
      ),
      task: Type.Optional(
        Type.String({ description: "Task for the agent (single mode)" }),
      ),
      tasks: Type.Optional(
        Type.Array(
          Type.Object({
            agent: Type.String(),
            task: Type.String(),
            cwd: Type.Optional(Type.String()),
          }),
          { description: "Parallel tasks" },
        ),
      ),
      chain: Type.Optional(
        Type.Array(
          Type.Object({
            agent: Type.String(),
            task: Type.String(),
            approval: Type.Optional(
              Type.Boolean({
                description: "Pause for user approval before this step",
              }),
            ),
            label: Type.Optional(
              Type.String({ description: "Step label, e.g. '3/11: TEST'" }),
            ),
            cwd: Type.Optional(Type.String()),
          }),
          { description: "Sequential chain steps" },
        ),
      ),
      async: Type.Optional(
        Type.Boolean({ description: "Run in background, return immediately" }),
      ),
      cwd: Type.Optional(Type.String()),
    }),

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      ui = ctx.ui;
      const discovery = discoverAgents(ctx.cwd);
      const agents = discovery.agents;
      const cwd = params.cwd ?? ctx.cwd;

      const hasChain = (params.chain?.length ?? 0) > 0;
      const hasTasks = (params.tasks?.length ?? 0) > 0;
      const hasSingle = Boolean(params.task);
      const requestedSingleAgent = params.agent ?? "default";
      const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

      if (modeCount !== 1) {
        return {
          content: [
            {
              type: "text",
              text: `Provide exactly one mode. Available agents: ${agents.map((a) => a.name).join(", ") || "none"}`,
            },
          ],
          details: {},
        };
      }

      // depth guard
      if (currentDepth() >= MAX_DEPTH) {
        return {
          content: [
            {
              type: "text",
              text: `Max subagent depth (${MAX_DEPTH}) reached. Refusing to spawn deeper.`,
            },
          ],
          details: {},
        };
      }

      // trust gate for project agents
      const requestedNames = new Set<string>();
      if (params.chain)
        for (const s of params.chain) requestedNames.add(s.agent);
      if (params.tasks)
        for (const t of params.tasks) requestedNames.add(t.agent);
      if (params.agent) requestedNames.add(params.agent);
      if (hasSingle && !params.agent)
        requestedNames.add(requestedSingleAgent);
      const usesProjectAgents = Array.from(requestedNames).some(
        (n) => resolveAgent(agents, n)?.source === "project",
      );
      if (usesProjectAgents && discovery.projectDir && !sessionTrusted) {
        let choice = "Cancel";
        if (ctx.hasUI) {
          choice =
            (await ctx.ui.select("Run project agents?", [
              "Trust once (this session)",
              "Trust always (this project)",
              "Cancel",
            ])) ?? "Cancel";
        }
        if (choice === "Cancel") {
          return {
            content: [
              { type: "text", text: "Canceled: project agents not approved." },
            ],
            details: {},
          };
        }
        if (choice === "Trust always (this project)") {
          writeTrustAlways();
        }
        sessionTrusted = true;
      }

      const mode = hasChain ? "chain" : hasTasks ? "parallel" : "single";
      runCounter++;
      const id = `run-${Date.now().toString(36)}-${process.pid.toString(36)}-${runCounter}`;
      const run: RunState = {
        id,
        mode,
        status: "running",
        agent: hasChain
          ? (params.chain![0]?.agent ?? "chain")
          : hasTasks
            ? "parallel"
            : requestedSingleAgent,
        parentStepId: process.env[PARENT_STEP_ENV] || undefined,
        startedAt: Date.now(),
        results: [],
        steps: [],
        latestText: "",
        children: new Set(),
      };
      run.completion = new Promise<void>((resolve) => {
        run.resolveCompletion = resolve;
      });
      runs.set(id, run);
      persistRun(run);
      refreshWidget(ui);

      const start = async () => {
        if (hasChain) {
          await executeChain(pi, params.chain!, agents, cwd, ui, signal, run);
        } else if (hasTasks) {
          await executeParallel(params.tasks!, agents, cwd, ui, signal, run);
        } else {
          const requestedAgent = params.agent ?? "default";
          const agent = resolveAgent(agents, requestedAgent);
          if (!agent) {
            run.status = "failed";
            run.results.push({
              agent: requestedAgent,
              source: "unknown",
              task: params.task!,
              exitCode: 1,
              output: "",
              error: `Unknown agent "${requestedAgent}". Available: ${agents.map((a) => a.name).join(", ") || "none"}`,
            });
            persistRun(run);
            finishRun(run, ui);
            return;
          }
          run.steps = [
            {
              agent: agent.name,
              status: "working" as const,
              startedAt: Date.now(),
              toolCalls: 0,
              transcript: [],
            },
          ];
          const stepState = run.steps[0];
          note(stepState, `START ${agent.name}`);
          persistRun(run);
          const r = await runChild(
            agent,
            params.task!,
            cwd,
            run,
            stepState,
            signal,
            (text) => {
              run.latestText = text;
            },
          );
          stepState.status = r.exitCode === 0 ? "done" : "failed";
          stepState.finishedAt = Date.now();
          run.results.push({
            agent: agent.name,
            source: agent.source,
            task: params.task!,
            exitCode: r.exitCode,
            output: r.output,
            error: r.error,
          });
          run.status = r.exitCode === 0 ? "done" : "failed";
          persistRun(run);
          finishRun(run, ui);
          if (r.exitCode !== 0) {
            ui?.notify(
              `Subagent ${agent.name} failed: ${r.error ?? "unknown error"}`,
              "error",
            );
          }
        }
        if (run.status === "done") {
          const summary =
            run.mode === "single"
              ? (run.results[0]?.output.split("\n")[0] ?? "")
              : `chain/parallel done (${run.results.filter((r) => r.exitCode === 0).length}/${run.results.length} ok)`;
          ui?.notify(`Subagent done: ${summary.slice(0, 120)}`, "info");
        }
      };

      if (params.async) {
        // background: fire and forget, return run id
        void start().catch((err) => {
          run.status = "failed";
          run.results.push({
            agent: run.agent,
            source: "unknown",
            task: "",
            exitCode: 1,
            output: "",
            error: String(err),
          });
          persistRun(run);
          finishRun(run, ui);
        });
        return {
          content: [
            {
              type: "text",
              text: `Started background subagent run ${id}. Use subagent_wait with id "${id}" to collect the result.`,
            },
          ],
          details: { id, mode },
        };
      }

      // foreground: wait for completion
      await start();
      const content = buildResultContent(run);
      return {
        content: [{ type: "text", text: content }],
        details: {
          id,
          mode,
          status: run.status,
          results: run.results.map((r) => ({
            agent: r.agent,
            exitCode: r.exitCode,
            error: r.error,
            output: r.output,
          })),
        },
      };
    },
  });

  // ── subagent_wait tool ──
  pi.registerTool({
    name: "subagent_wait",
    label: "Subagent Wait",
    description:
      "Wait for a background subagent run to finish. Omit id to wait for all active runs. Use timeoutMs to cap the wait.",
    parameters: Type.Object({
      id: Type.Optional(
        Type.String({ description: "Run id from a subagent async call" }),
      ),
      timeoutMs: Type.Optional(
        Type.Integer({ description: "Max wait time in ms (default 300000)" }),
      ),
    }),
    async execute(_toolCallId, params) {
      const timeoutMs = params.timeoutMs ?? 300_000;
      if (runs.size === 0) {
        return {
          content: [{ type: "text", text: "No subagent runs active." }],
          details: {},
        };
      }
      const targets = params.id
        ? runs.get(params.id)
          ? [runs.get(params.id)!]
          : []
        : Array.from(runs.values()).filter(
            (r) => r.status === "running" || r.status === "waiting-approval",
          );
      if (targets.length === 0) {
        const r = params.id ? runs.get(params.id) : undefined;
        if (r) {
          return {
            content: [
              {
                type: "text",
                text: `Run ${params.id} already finished (${r.status}).`,
              },
            ],
            details: {},
          };
        }
        return {
          content: [
            { type: "text", text: `Run ${params.id ?? "(none)"} not found.` },
          ],
          details: {},
        };
      }
      const wait = Promise.all(
        targets.map((t) => t.completion ?? Promise.resolve()),
      );
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      await Promise.race([wait, timeout]);
      if (timer) clearTimeout(timer);
      const results = targets.map((t) => `${t.id} ${t.agent} ${t.status}`);
      return {
        content: [{ type: "text", text: results.join("\n") }],
        details: {},
      };
    },
  });

  // ── /subagents monitor ──
  pi.registerCommand("subagents", {
    description: "Open a list of subagents and see subagents realtime.",
    getArgumentCompletions: (prefix: string) => {
      const text = (prefix ?? "").trim();
      const items = allKnownRuns().map((r) => ({
        value: r.id,
        label: r.id,
        description: `${r.mode} ${r.agent} ${r.status}${r.totalSteps ? ` ${r.currentStep ?? 1}/${r.totalSteps}` : ""}`,
      }));
      const filtered = items.filter((i) => i.value.startsWith(text));
      return filtered.length > 0 ? filtered : null;
    },
    handler: async (_args, ctx) => {
      const rows = buildSubagentTreeRows();
      if (rows.length === 0) {
        ctx.ui.notify("No subagent runs.", "info");
        return;
      }
      const labels = rows.map((row) => row.label);
      const choice = await ctx.ui.select("Subagents:", labels);
      if (!choice) return;
      const selectedIndex = labels.indexOf(choice as string);
      if (selectedIndex < 0) return;
      const targets = rows.map((row) => row.target);

      // view only: read the raw log, left/right switches subagent, q back to main chat
      await openSubagentView(ctx.ui, targets, selectedIndex);
    },
  });
}

// ===================================================================
// Live raw view (ui.custom overlay)
// ===================================================================

const VIEW_WINDOW = 24;
const POPUP_BG = "\x1b[48;2;30;58;138m";
const POPUP_BG_RESET = "\x1b[49m";

function withPopupBackground(line: string): string {
  // Re-apply the popup background after any reset emitted by theme.fg styling.
  const restored = line.replace(/\x1b\[0*m/g, (seq) => `${seq}${POPUP_BG}`);
  return `${POPUP_BG}${restored}${POPUP_BG_RESET}`;
}

function transcriptLine(line: TranscriptLine): string {
  const time = new Date(line.at).toLocaleTimeString("en-US", { hour12: false });
  return `[${time}] ${line.text}`;
}

// Full-screen live view of a subagent. Arrows scroll/switch, q closes.
async function openSubagentView(
  ui: any,
  targets: ViewTarget[],
  startIndex: number,
): Promise<string | undefined> {
  if (!targets || targets.length === 0) return undefined;
  if (typeof ui?.custom !== "function") {
    // headless: fall back to a notify with the latest text
    const t =
      targets[Math.max(0, Math.min(startIndex, targets.length - 1))] ??
      targets[0];
    if (!t) return undefined;
    const live = resolveViewTarget(t);
    const latest =
      (live.step.transcript ?? []).map((l) => l.text).join("\n") ||
      "(no output yet)";
    ui?.notify(
      `[${live.run.id}] ${live.step.agent} ${live.step.status} | toolcalls ${live.step.toolCalls}\n${latest.slice(-1500)}`,
      "info",
    );
    return undefined;
  }
  let scroll = 0;
  let current = Math.max(0, Math.min(startIndex, targets.length - 1));
  return ui.custom(
    (tui: any, theme: any, keybindings: any, done: () => void) => {
      let disposed = false;
      const timer = setInterval(() => {
        if (!disposed) tui.requestRender();
      }, 400);
      const close = () => {
        disposed = true;
        clearInterval(timer);
        done();
      };
      const paint = (text: string, color: string): string =>
        theme && typeof theme.fg === "function" ? theme.fg(color, text) : text;
      // lines = light blue, texts = yellow
      const blue = (t: string): string => paint(t, "borderAccent");
      const yellow = (t: string): string => paint(t, "warning");
      const pad = (text: string, content: number): string =>
        `${blue("\u2502")} ${yellow(text.slice(0, content).padEnd(content))} ${blue("\u2502")}`;
      const edge = (
        label: string,
        content: number,
        bottom: boolean,
      ): string => {
        const text = label.slice(0, content - 2);
        const fill = "\u2500".repeat(Math.max(1, content - text.length));
        return `${blue(bottom ? "\u2514 " : "\u250c ")}${yellow(text)}${blue(` ${fill}${bottom ? "\u2518" : "\u2510"}`)}`;
      };
      return {
        render(width: number): string[] {
          const w = Math.max(30, width);
          const content = w - 4;
          const { run, step } = resolveViewTarget(targets[current]);
          const stepNum = run.steps.indexOf(step) + 1;
          const stepInfo =
            run.steps.length > 1
              ? ` | step ${stepNum}/${run.steps.length}`
              : "";
          const position =
            targets.length > 1 ? ` | ${current + 1}/${targets.length}` : "";
          const title = `SUBAGENT: ${step.agent} | ${step.status}${stepInfo} | toolcalls ${step.toolCalls}${position}`;
          const body = (step.transcript ?? []).map((l) => transcriptLine(l));
          const maxScroll = Math.max(0, body.length - VIEW_WINDOW);
          if (scroll > maxScroll) scroll = maxScroll;
          const start = Math.max(0, body.length - VIEW_WINDOW - scroll);
          const out: string[] = [];
          out.push(edge(title, content, false));
          for (const line of body.slice(start, start + VIEW_WINDOW)) {
            out.push(pad(line, content));
          }
          const controls = `[${body.length - start}/${body.length}]   up/down = scroll   left/right = switch agent   q/esc = back to main chat`;
          out.push(edge(controls, content, true));
          return out.map((line) => withPopupBackground(line));
        },
        handleInput(data: string): void {
          let direction: "up" | "down" | "left" | "right" | null = null;

          const matches = (action: string): boolean => {
            try {
              return (
                typeof keybindings?.matches === "function" &&
                keybindings.matches(data, action) === true
              );
            } catch {
              return false;
            }
          };

          if (matches("tui.select.up")) direction = "up";
          else if (matches("tui.select.down")) direction = "down";
          else if (matches("tui.editor.cursorLeft")) direction = "left";
          else if (matches("tui.editor.cursorRight")) direction = "right";

          if (!direction) {
            // Raw CSI/SS3 arrow sequences, plus Kitty protocol arrow codes as fallback.
            const arrow = data.match(
              /^\x1b(?:\[[0-9;]*([ABCD])|O([ABCD]))$/,
            );
            if (arrow) {
              const key = arrow[1] ?? arrow[2];
              if (key === "A") direction = "up";
              else if (key === "B") direction = "down";
              else if (key === "C") direction = "right";
              else if (key === "D") direction = "left";
            } else {
              const kitty = data.match(/^\x1b\[(57417|57418|57419|57420)u$/);
              if (kitty) {
                const code = kitty[1];
                if (code === "57419") direction = "up";
                else if (code === "57420") direction = "down";
                else if (code === "57417") direction = "left";
                else if (code === "57418") direction = "right";
              }
            }
          }

          if (direction) {
            if (direction === "up") scroll = Math.max(0, scroll - 1);
            else if (direction === "down") scroll += 1;
            else if (direction === "left") {
              current = (current - 1 + targets.length) % targets.length;
              scroll = 0;
            } else if (direction === "right") {
              current = (current + 1) % targets.length;
              scroll = 0;
            }
            tui.requestRender();
            return;
          }

          if (
            data === "q" ||
            data === "Q" ||
            data === "\x1b" ||
            data === "\x1b[27u"
          ) {
            close();
          }
        },
        invalidate(): void {
          // no cached state
        },
        dispose(): void {
          disposed = true;
          clearInterval(timer);
        },
      };
    },
    {
      overlay: true,
      overlayOptions: {
        width: "95%",
        maxHeight: "90%",
        anchor: "center",
        margin: 1,
      },
    },
  );
}
