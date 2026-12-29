// Per-project workflow state paths and helpers. c: worrie
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function extensionDir(): string {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return dirname(process.argv[1] ?? process.cwd());
  }
}

export const EXT_DIR = extensionDir();
export const EMBED_DIR = join(EXT_DIR, "embed");
export const EMBED_PI = join(EMBED_DIR, ".pi");
export const EMBED_RULES = join(EMBED_PI, "rules", "instructions.md");
export const EMBED_WORKSPACE = join(EMBED_PI, "workspace.json");
export const PROJECTS_DIR = join(EMBED_DIR, "projects");

export interface ProjectState {
  root: string;
  key: string;
  name: string;
  dir: string;
  workspaceFile: string;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function canonicalCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

export function projectState(cwd: string): ProjectState {
  const start = canonicalCwd(cwd);
  let root = start;
  let current = start;
  while (true) {
    if (existsSync(join(current, ".git"))) {
      root = current;
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const name = basename(root) || "project";
  const slug = slugify(name) || "project";
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 8);
  const key = `${slug}-${hash}`;
  const dir = join(PROJECTS_DIR, key);
  return {
    root,
    key,
    name,
    dir,
    workspaceFile: join(dir, "workspace.json"),
  };
}

function parseWorkspace(raw: string): any | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function isWorkspaceInitialized(workspaceFile: string): boolean {
  try {
    const ws = parseWorkspace(readFileSync(workspaceFile, "utf8"));
    return Boolean(ws?.workspace_id) && ws.workspace_id !== "uninitialized";
  } catch {
    return false;
  }
}

function copyIfMissing(src: string, dest: string): boolean {
  try {
    if (!existsSync(src) || existsSync(dest)) return false;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    return true;
  } catch {
    return false;
  }
}

function listMarkdownFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".md"))
      .filter((name) => {
        try {
          return statSync(join(dir, name)).isFile();
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

export function seedProjectWorkspace(state: ProjectState): {
  created: number;
  dir: string;
} {
  let created = 0;
  try {
    for (const sub of ["rules", "memory", "archives"]) {
      mkdirSync(join(state.dir, sub), { recursive: true });
    }
  } catch {
    return { created, dir: state.dir };
  }
  if (copyIfMissing(EMBED_WORKSPACE, state.workspaceFile)) created++;
  const seeds = [
    ["rules/project.md", "rules/project.md"],
    ["rules/behavior.md", "rules/behavior.md"],
  ];
  for (const [srcRel, destRel] of seeds) {
    if (copyIfMissing(join(EMBED_PI, srcRel), join(state.dir, destRel)))
      created++;
  }
  for (const sub of ["memory", "archives"]) {
    for (const name of listMarkdownFiles(join(EMBED_PI, sub))) {
      if (copyIfMissing(join(EMBED_PI, sub, name), join(state.dir, sub, name)))
        created++;
    }
  }
  return { created, dir: state.dir };
}

export function buildEmbedOverride(
  state: ProjectState,
  initialized: boolean,
): string {
  const lines = [
    "## pi-worrie Embed Override",
    `- Shared read-only workflow template is absolute \`${EMBED_PI}\`; entry doc is absolute \`${EMBED_DIR}/AGENTS.md\`; read shared rules from \`${EMBED_PI}/rules/instructions.md\` and shared skills from \`${EMBED_PI}/skills/\`.`,
    `- Active project state root is absolute \`${state.dir}\` (project key \`${state.key}\`, default project name \`${state.name}\`).`,
    `- Mapping: \`.pi/workspace.json\` -> \`${state.dir}/workspace.json\`; \`.pi/rules/project.md\` -> \`${state.dir}/rules/project.md\`; \`.pi/rules/behavior.md\` -> \`${state.dir}/rules/behavior.md\`; \`.pi/memory/*\` -> \`${state.dir}/memory/*\`; \`.pi/archives/*\` -> \`${state.dir}/archives/*\`; \`.pi/rules/instructions.md\` and \`.pi/skills/*\` are read-only shared template files read from \`${EMBED_PI}\` only.`,
    `- Never write project state into the shared embed \`.pi\` (\`${EMBED_PI}\`), the active project \`.pi/\`, or project root \`AGENTS.md\`; leave the repo root \`.pi/\` untouched.`,
    "- Exceptions: persona/coder project source edits still modify active project source; `/obsidian` writes its configured vault backup.",
    "- Slash commands and dash flags are equivalent: `/init`, `/setup`, `/context`, `/error`, `/archive`, `/obsidian`, `/update`, `/clean`, and personas `/a /p /c /d /o /s /r /t`; `/normal` exits persona.",
    "- Delegation: workflow flags/utility tasks needing a subagent (e.g. `-setup` -> `-context`, `-init`, `-error`, `-archive`, `-obsidian`, `-update`, `-clean`, and generic non-persona tasks) delegate to the built-in `default` subagent (`worrie-default` alias); persona flags keep their dedicated `worrie-*` agents.",
    `- \`-init\`/\`/init\`: initialize \`${state.workspaceFile}\` with workspace_id \`${state.key}\` and project_name \`${state.name}\` (unless an explicit \`/init <custom name>\` argument is given); template_name \`.pi\`; preserve \`$schema\`, \`template_version\`, and the \`// c: worrie\` trailing comment; set initialized_at PST and initialized_by \`pi-worrie\`; if already initialized report and exit without changes.`,
    `- \`-update\`/\`/update\` (equivalent; delegate to the built-in \`default\` subagent):
  - Source EXCLUSIVELY \`https://github.com/worriee/uve\`; shallow clone (\`--depth 1\`) into a temp dir; any clone failure halts immediately with zero changes.
  - Use ONLY the upstream \`.pi/\` template; ignore all other upstream dirs/templates (\`.opencode\`, \`.claude\`, \`.roo\`, \`.kilo\`, \`.clinerules\`, \`.agents\`, etc.).
  - Step 1 — update the shared embed template first (upstream \`.pi/**\` -> \`${EMBED_PI}/**\`, i.e. \`extensions/embed/.pi/**\`; upstream \`.pi/AGENTS.md\` -> \`${EMBED_DIR}/AGENTS.md\`, i.e. \`extensions/embed/AGENTS.md\`):
    - Classify every file as added (upstream only), changed (both differ), same (identical), or obsolete (local-only). Added -> copy; changed -> back up old file first, then overwrite/merge; identical/same -> skip with NO backup; local-only/obsolete -> default keep + report (never silently delete; list + ask keep/delete every run, default keep).
    - Shared embed backups go to \`${EMBED_DIR}/backups/<old_version>/<relpath relative to extensions/embed>\` (e.g. \`.pi/rules/instructions.md\`, \`AGENTS.md\`); <old_version> is the old \`template_version\` from \`${EMBED_WORKSPACE}\`, fallback \`unknown\`; back up only files actually affected.
    - \`${EMBED_WORKSPACE}\`: preserve identity fields (\`workspace_id\`, \`project_name\`, \`template_name\`, initialized fields), \`$schema\`, and the trailing \`// c: worrie\` comment; update ONLY \`template_version\` if upstream is newer; back up only if changed.
    - Root \`${EMBED_DIR}/AGENTS.md\`: preserve/merge the UVE block if needed, back up before overwrite, skip when identical.
    - Shared memory/archive/behavior/project seeds: if template seeds with no real logs, update per added/changed/same rules above; if real logs exist, never overwrite blindly — follow the memory/log merge rules below.
  - Step 2 — only after the shared embed update succeeds, update every existing project folder under \`${PROJECTS_DIR}/*/\` (i.e. \`extensions/embed/projects/<key>/\`); if none exist, report 0 projects. If clone or the shared embed update fails, do not touch any project.
    - Follow template memory/log merge rules: never overwrite logs; compare headers; same headers/identical -> untouched, no write, no backup.
    - Header/structure mismatch or new upstream section -> back up affected old file to \`${PROJECTS_DIR}/<key>/backups/<old_version>/<relpath>\` first, then migrate to the upstream structure, carry old body/logs into matching-header sections, skip exact duplicates; unmatched local sections -> backup \`<file>.unmatched.md\` in that project's backups folder + ask once (default keep).
    - \`rules/behavior.md\`: preserve local content untouched; copy upstream seed only if missing.
    - New upstream memory/archive file -> copy; removed upstream memory/archive file -> ask keep/delete, default keep; local-only files -> list + ask keep/delete every run, default keep; never silently delete.
    - Each project's \`workspace.json\`: preserve identity fields; update ONLY \`template_version\` if upstream is newer; back up only if changed.
    - Per-project <old_version> comes from that project's \`workspace.json\` \`template_version\`, fallback \`unknown\`.
  - Report per target: added/changed/deleted/skipped/backed-up/migrated; clean the temp clone and verify cleanup.
  - Never write project state into the shared template \`${EMBED_PI}\`, the repo root \`.pi/\`, or the project root \`AGENTS.md\`.`,
  ];
  if (!initialized) {
    lines.push(
      "- Active project is not initialized yet: do not create or write workflow state until `/init` (or `/setup`).",
    );
  }
  return lines.join("\n");
}

function copyLegacyDynamicFiles(destDir: string): boolean {
  let ok = true;
  const copy = (src: string, dest: string) => {
    if (!existsSync(src)) return;
    try {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
    } catch {
      ok = false;
    }
  };
  copy(EMBED_WORKSPACE, join(destDir, "workspace.json"));
  copy(join(EMBED_PI, "rules", "project.md"), join(destDir, "rules", "project.md"));
  copy(
    join(EMBED_PI, "rules", "behavior.md"),
    join(destDir, "rules", "behavior.md"),
  );
  for (const sub of ["memory", "archives"]) {
    for (const name of listMarkdownFiles(join(EMBED_PI, sub))) {
      copy(join(EMBED_PI, sub, name), join(destDir, sub, name));
    }
  }
  if (!existsSync(join(destDir, "workspace.json"))) return false;
  return ok;
}

function legacyFallbackDir(
  legacyBase: string,
  primaryDir: string,
  legacyFingerprint: string,
): string {
  for (let i = 1; i <= 10; i++) {
    const label = i === 1 ? legacyBase : `${legacyBase}-${i}`;
    const dir = join(PROJECTS_DIR, label);
    if (resolve(dir) === resolve(primaryDir)) continue;
    if (!isWorkspaceInitialized(join(dir, "workspace.json"))) return dir;
  }
  const hash = createHash("sha256")
    .update(legacyFingerprint)
    .digest("hex")
    .slice(0, 6);
  return join(PROJECTS_DIR, `${legacyBase}-${hash}`);
}

function resetLegacyEmbedWorkspace(raw: string, ws: any): void {
  const commentMatch = raw.match(/(\/\/[^\n]*)\s*$/);
  const comment = commentMatch ? commentMatch[1].trim() : "";
  const reset = {
    $schema:
      typeof ws.$schema === "string"
        ? ws.$schema
        : "https://opencode.ai/config.json",
    workspace_id: "uninitialized",
    project_name: "uninitialized",
    template_name: "uninitialized",
    template_version:
      ws.template_version !== undefined
        ? ws.template_version
        : "uninitialized",
    initialized_at: null,
    initialized_by: null,
  };
  const body = JSON.stringify(reset, null, 2);
  writeFileSync(
    EMBED_WORKSPACE,
    comment ? `${body}\n${comment}\n` : `${body}\n`,
  );
}

export function migrateLegacySharedState(
  currentState?: ProjectState,
): string | null {
  try {
    if (!isWorkspaceInitialized(EMBED_WORKSPACE)) return null;
    const raw = readFileSync(EMBED_WORKSPACE, "utf8");
    const ws = parseWorkspace(raw);
    if (!ws) return null;
    const legacyName =
      typeof ws.project_name === "string" ? ws.project_name : "";
    const legacyId =
      typeof ws.workspace_id === "string" ? ws.workspace_id : "";
    const nameSlug = slugify(legacyName);
    const matchesCurrent = Boolean(
      currentState &&
        ((nameSlug && nameSlug === slugify(currentState.name)) ||
          (legacyId && legacyId === currentState.key)),
    );
    const legacyBase = `legacy-${nameSlug || slugify(legacyId) || "unknown"}`;
    const primaryDir =
      matchesCurrent && currentState
        ? currentState.dir
        : join(PROJECTS_DIR, legacyBase);
    let migrated: string | null = null;
    if (!isWorkspaceInitialized(join(primaryDir, "workspace.json"))) {
      // Primary destination is free: legacy state becomes the project state.
      if (copyLegacyDynamicFiles(primaryDir)) migrated = primaryDir;
    } else {
      // Primary destination already holds its own initialized state: preserve the
      // legacy data in a separate fallback dir instead of dropping it.
      const fallbackDir = legacyFallbackDir(
        legacyBase,
        primaryDir,
        `${legacyId}|${legacyName}`,
      );
      if (copyLegacyDynamicFiles(fallbackDir)) migrated = fallbackDir;
    }
    // Only reset the shared template once legacy data was saved somewhere.
    if (!migrated) return null;
    resetLegacyEmbedWorkspace(raw, ws);
    return migrated;
  } catch {
    return null;
  }
}
