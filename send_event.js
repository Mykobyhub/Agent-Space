#!/usr/bin/env node
// Claude Code hook entrypoint for AI Agent Office.
// Reads a Claude Code hook's JSON payload from stdin, maps it to our event
// schema, and POSTs it to the relay. Never forwards prompt/tool-argument text -
// only ids/role/status/timestamps leave this machine.

const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const crypto = require("crypto");

// --- Channel detection (public-release-plan.md §10.6, AC-MP4) ------------
// This script is invoked two ways:
//  - "channel zip": install.ps1 writes a plain hook command into the target
//    project's .claude/settings.json. Claude Code runs it as a bare command,
//    not as a loaded plugin, so none of the CLAUDE_PLUGIN_* vars exist.
//  - "marketplace/plugin channel": Claude Code loads this folder as a plugin
//    (.claude-plugin/plugin.json) and runs hooks/hooks.json itself. Every
//    such invocation gets CLAUDE_PLUGIN_ROOT (the plugin's current version
//    directory - changes on every update) and, from Claude Code versions
//    that support it, CLAUDE_PLUGIN_DATA (a per-user directory that survives
//    updates/rotation - see AC-MP5).
// AC-MP4 is a hard rule for the plugin channel only: no state may ever be
// written relative to __dirname/CLAUDE_PLUGIN_ROOT (a spike proved this
// leaks into a marketplace repo's git history - see §10.5 point 6). The
// channel-zip path is unaffected and keeps writing next to the script, as it
// always has (AC-MP11 requires the old tests/assertions to keep passing).
const CLAUDE_PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || "";
const CLAUDE_PLUGIN_DATA = process.env.CLAUDE_PLUGIN_DATA || "";
const IS_PLUGIN_CHANNEL = Boolean(CLAUDE_PLUGIN_ROOT || CLAUDE_PLUGIN_DATA);
// Where this run may persist state:
//  - channel zip: __dirname, unchanged from before this feature existed.
//  - plugin channel with CLAUDE_PLUGIN_DATA: that directory, exclusively.
//  - plugin channel without CLAUDE_PLUGIN_DATA (older Claude Code version):
//    null - fail closed. Every read/write helper below treats null as "skip
//    the disk entirely, behave as if this run is the first and only one."
const STATE_DIR = IS_PLUGIN_CHANNEL ? CLAUDE_PLUGIN_DATA || null : __dirname;
function statePath(filename) {
  return STATE_DIR ? path.join(STATE_DIR, filename) : null;
}
// Channel-zip only: install.ps1 writes write-key/relay URL here next to the
// script. The plugin channel never reads this file - it has no file of its
// own to find (its config arrives as CLAUDE_PLUGIN_OPTION_* env vars, AC-MP1),
// so referencing a __dirname-based path for it would be meaningless there.
const CONFIG_PATH = path.join(__dirname, "config.json");
// Random per-install value mixed into project_id so the project path cannot be
// recovered (or guessed) from what the relay receives. Never leaves this machine.
const SALT_PATH = statePath(".project-salt");
// The whole hook must be over well inside 2s, whatever the relay is doing.
const HARD_DEADLINE_MS = 1500;
// AC-MP13: relay used by the plugin channel when userConfig's relay_url is
// empty. Must match the "default" of relay_url in .claude-plugin/plugin.json
// (tests/plugin-marketplace.test.js checks they agree). A single constant on
// purpose: supporting several relay instances is backlog, not v1.
// The channel-zip path never uses this - install.ps1 still requires an
// explicit -RelayUrl (AC-PL1).
const DEFAULT_RELAY_URL = "https://space.hipprosys.com";
// AC-MP16: shown to the user (via SessionStart's JSON systemMessage) when the
// plugin channel has no write-key yet. Copy from the designer (D-MP2): one
// string, English line then Thai line. Must never contain a key, a local
// path, or any project data: it is a fixed string, nothing is interpolated.
const NOT_CONFIGURED_MESSAGE =
  "HipproOffice: no write-key set yet, so this session won't show up in your office. " +
  "Run /plugin configure hippro-office@hippro-office and paste a write-key from " +
  "https://space.hipprosys.com/manage into the dialog.\n" +
  "HipproOffice: ยังไม่ได้ใส่ write-key — session นี้จะไม่ขึ้นในออฟฟิศ " +
  "พิมพ์ /plugin configure hippro-office@hippro-office แล้ววาง write-key จาก " +
  "https://space.hipprosys.com/manage ลงในหน้าต่างที่ขึ้นมา";
// Serializes the systemMessage as ASCII-only JSON (non-ASCII as \uXXXX), so
// the Thai line survives whatever code page the console/pipe is using.
function systemMessageJson(message) {
  return JSON.stringify({ systemMessage: message }).replace(/[\u007f-\uffff]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}
// Sentinel loadConfig() returns for "plugin channel, no write-key" (AC-MP2).
const NOT_CONFIGURED = Object.freeze({ notConfigured: true });
// AC-MS1/AC-GB13: this adapter's vendor tag. /events has always relied on the
// relay's own "no source sent -> claude-code" default (AC-MS1) rather than
// sending this explicitly, but /roster's per-agent entries do NOT get that
// default applied for a missing field (the relay only cleans a `source` that
// IS present there - see relay/server.js's /roster handler) - so each agent
// returned by parseAgentFile() below is tagged with this explicitly.
const SOURCE = "claude-code";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Tracks, per Claude Code session, which subagent is currently running -
// just ids/roles (no prompt/tool content), never sent to the relay itself.
// Needed because every hook invocation is a fresh one-shot `node` process
// with no memory of its own, so without this file PreToolUse/PostToolUse
// fired *during* a subagent's run had no way to know a subagent was active
// and always fell back to attributing the tool activity to the manager.
const ACTIVE_SUBAGENTS_PATH = statePath(".active-subagents.json");
// Plugin-channel only (AC-MP2/AC-MP3): a tiny, non-secret breadcrumb of the
// last relay response this install saw. commands/status.md reads it so a
// user has a real way to discover a bad/revoked key without opening raw
// logs. Never holds the write-key itself. The channel-zip path doesn't use
// this - install.ps1 already has its own install-time key check (AC-PL2).
const STATUS_PATH = IS_PLUGIN_CHANNEL ? statePath("status.json") : null;

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// AC-MP2/AC-MP3: records the outcome of the last relay call this install
// saw (never the key itself) so commands/status.md has something real to
// read. A no-op outside the plugin channel or when STATUS_PATH is null
// (CLAUDE_PLUGIN_DATA missing - AC-MP4 fail-closed).
function writeStatus(result) {
  if (!STATUS_PATH) return;
  try {
    fs.mkdirSync(path.dirname(STATUS_PATH), { recursive: true });
    fs.writeFileSync(STATUS_PATH, JSON.stringify({ lastResult: result, checkedAt: new Date().toISOString() }), "utf8");
  } catch (e) {
    // Best-effort only: a write failure here must never affect the hook itself.
  }
}

// AC-MP12: write-key/relay source precedence. CLAUDE_PLUGIN_OPTION_WRITE_KEY
// (Claude Code's own env var, filled from this plugin's userConfig - AC-MP1)
// always wins over config.json (the channel-zip/install.ps1 file) when both
// are present. The plugin channel never reads config.json at all - AC-MP4
// treats that as another __dirname-relative path to avoid, and a
// marketplace install has no such file to find in the first place.
function loadConfig() {
  const envApiKey = typeof process.env.CLAUDE_PLUGIN_OPTION_WRITE_KEY === "string"
    ? process.env.CLAUDE_PLUGIN_OPTION_WRITE_KEY.trim()
    : "";
  if (envApiKey) {
    const envRelayUrl = typeof process.env.CLAUDE_PLUGIN_OPTION_RELAY_URL === "string"
      ? process.env.CLAUDE_PLUGIN_OPTION_RELAY_URL.trim()
      : "";
    // AC-MP13: a user-set relay_url always wins; an empty one falls back to
    // the same default plugin.json declares, so `--config write_key=<key>`
    // alone is a complete install.
    return { relayUrl: envRelayUrl || DEFAULT_RELAY_URL, apiKey: envApiKey };
  }
  if (IS_PLUGIN_CHANNEL) {
    // AC-MP2: userConfig has no write-key yet. Never fall back to a stdin/TTY
    // prompt here - there is none in a hook's execution context (confirmed by
    // SPK1), and Claude Code's own enable-time dialog is the only prompt this
    // channel gets. Log locally (if possible) and stay quiet - except that
    // main() tells the user how to finish setup on SessionStart (AC-MP16).
    writeStatus("not-configured");
    return NOT_CONFIGURED;
  }
  try {
    return JSON.parse(stripBom(fs.readFileSync(CONFIG_PATH, "utf8")));
  } catch (e) {
    // Never block the user's Claude Code session just because the plugin isn't configured yet.
    process.exit(0);
  }
}

// Best-effort, local-only state: which subagent(s) are currently active per
// session, as a stack so nested/parallel Task calls degrade gracefully
// (last-started wins). Privacy (plan section 12): entries hold ONLY
// { agentId, role, correlatorHash, byAgentId } plus a per-session counter `n` - never
// the task description, any tool_input text, or a raw opaque id.
// Shape: { [sessionId]: { n: <int>, stack: [{ agentId, role, correlatorHash }] } }
function readActiveSubagents() {
  // AC-MP4 fail-closed: no path (plugin channel, no CLAUDE_PLUGIN_DATA) means
  // every invocation behaves as if the stack is always empty - there is
  // nowhere safe to have persisted it.
  if (!ACTIVE_SUBAGENTS_PATH) return {};
  try {
    const all = JSON.parse(stripBom(fs.readFileSync(ACTIVE_SUBAGENTS_PATH, "utf8")));
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch (e) {
    return {};
  }
}

// Returns true on success so callers can degrade (sa-r<random>) on failure.
function writeActiveSubagents(all) {
  if (!ACTIVE_SUBAGENTS_PATH) return false;
  try {
    fs.writeFileSync(ACTIVE_SUBAGENTS_PATH, JSON.stringify(all), "utf8");
    return true;
  } catch (e) {
    return false;
  }
}

// Normalizes a session's record; older versions of this file stored a bare
// array whose entries could include raw correlators (task text) - those are
// dropped rather than carried forward.
function sessionRecord(all, sessionId) {
  const rec = all[sessionId];
  if (rec && typeof rec === "object" && !Array.isArray(rec) && Array.isArray(rec.stack)) {
    return {
      n: Number.isInteger(rec.n) && rec.n >= 0 ? rec.n : 0,
      stack: rec.stack
        .filter((e) => e && typeof e.agentId === "string")
        .map((e) => ({
          agentId: e.agentId,
          role: e.role,
          correlatorHash: typeof e.correlatorHash === "string" ? e.correlatorHash : null,
          byAgentId: e.byAgentId === true,
        })),
    };
  }
  return { n: 0, stack: [] };
}

// Fallback attribution for clients whose tool hooks carry no agent_id. Entries
// started with an agent_id are skipped: that client tags its subagents' tool
// calls, so an untagged call belongs to the main session (e.g. while a
// background subagent is still running).
function peekActiveSubagent(sessionId) {
  const rec = sessionRecord(readActiveSubagents(), sessionId);
  const untagged = rec.stack.filter((e) => !e.byAgentId);
  return untagged.length ? untagged[untagged.length - 1] : null;
}

function hasStarted(sessionId, opaqueId) {
  const hash = sha256Hex(`${sessionId}:${opaqueId}`).slice(0, 12);
  return sessionRecord(readActiveSubagents(), sessionId).stack.some((e) => e.correlatorHash === hash);
}

function subagentAgentId(sessionId, opaqueId) {
  return `${sessionId}:sa-${sha256Hex(`${sessionId}:${opaqueId}`).slice(0, 12)}`;
}

// Main loop returned to the user: drop the untagged entries (tagged ones may be
// background subagents that are still running), but keep the session's
// counter so a later no-id subagent in the same session gets a fresh sa-n<k>.
function clearActiveSubagents(sessionId) {
  const all = readActiveSubagents();
  if (!all[sessionId]) return;
  const rec = sessionRecord(all, sessionId);
  all[sessionId] = { n: rec.n, stack: rec.stack.filter((e) => e.byAgentId) };
  writeActiveSubagents(all);
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

// Opaque id only - field names tried in order (real payloads use agent_id).
// Never falls back to description/tool_input.
function opaqueSubagentId(payload) {
  for (const key of ["agent_id", "tool_use_id", "subagent_id"]) {
    const v = payload[key];
    if ((typeof v === "string" && v.trim()) || (typeof v === "number" && Number.isFinite(v))) {
      return String(v);
    }
  }
  return null;
}

// SubagentStart -> { agentId, role } (always returns one).
function startSubagent(sessionId, opaqueId, role, byAgentId) {
  const all = readActiveSubagents();
  const rec = sessionRecord(all, sessionId);
  let agentId;
  let correlatorHash = null;
  if (opaqueId !== null) {
    correlatorHash = sha256Hex(`${sessionId}:${opaqueId}`).slice(0, 12);
    agentId = `${sessionId}:sa-${correlatorHash}`;
  } else {
    rec.n += 1;
    agentId = `${sessionId}:sa-n${rec.n}`;
  }
  rec.stack.push({ agentId, role, correlatorHash, byAgentId });
  all[sessionId] = rec;
  const ok = writeActiveSubagents(all);
  if (!ok && opaqueId === null) {
    // Counter couldn't be persisted, so sa-n<k> could collide with a later
    // Start - use a random id instead (its Stop can't be correlated: R7).
    agentId = `${sessionId}:sa-r${crypto.randomBytes(4).toString("hex")}`;
  }
  return { agentId, role };
}

// SubagentStop -> { agentId, role } or null (= uncorrelatable, send nothing).
function stopSubagent(sessionId, opaqueId, fallbackRole) {
  const all = readActiveSubagents();
  const rec = sessionRecord(all, sessionId);
  if (opaqueId !== null) {
    const correlatorHash = sha256Hex(`${sessionId}:${opaqueId}`).slice(0, 12);
    const agentId = `${sessionId}:sa-${correlatorHash}`;
    const idx = rec.stack.map((e) => e.correlatorHash).lastIndexOf(correlatorHash);
    let role = fallbackRole;
    if (idx >= 0) {
      role = rec.stack.splice(idx, 1)[0].role || fallbackRole;
      all[sessionId] = rec;
      writeActiveSubagents(all);
    }
    // Deterministic id: still correlates with its Start even if the stack
    // entry is missing (e.g. state write failed at Start).
    return { agentId, role };
  }
  if (!rec.stack.length) return null;
  const popped = rec.stack.pop();
  all[sessionId] = rec;
  writeActiveSubagents(all);
  return { agentId: popped.agentId, role: popped.role || fallbackRole };
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    // Fallback only if stdin never closes; cleared on "end" so the timer
    // doesn't keep this process (and the user's tool call) alive for 2s.
    const timer = setTimeout(() => resolve(data), 2000);
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

// Exact subagent_type -> dashboard role. subagent_type is the authoritative
// signal (it's literally the `name:` frontmatter of .claude/agents/*.md, e.g.
// "product-owner", "designer", "developer") and should always win when present.
const SUBAGENT_TYPE_ROLES = {
  manager: "manager",
  "product-owner": "po",
  po: "po",
  researcher: "research",
  research: "research",
  designer: "design",
  design: "design",
  developer: "development",
  development: "development",
  tester: "testing",
  testing: "testing",
  qa: "testing",
  "content-writer": "content",
  content: "content",
};

// The hook's own agent_type (SubagentStart/Stop and tool hooks fired inside a
// subagent) names the agent. tool_input.subagent_type only exists on the
// Agent/Task tool call itself.
function agentTypeOf(payload) {
  const t = payload.agent_type || (payload.tool_input && payload.tool_input.subagent_type);
  return typeof t === "string" ? t : "";
}

// Fallback only: free-text description the orchestrator writes per-task,
// used when subagent_type is missing/unrecognized. Keywords matched here
// previously used spaces ("product owner") that never match the actual
// hyphenated subagent_type strings - kept as a loose last resort only.
const ROLE_KEYWORDS = [
  ["manager", ["manager"]],
  ["po", ["product owner", "product-owner", "backlog", "prioritiz"]],
  ["research", ["research", "market", "explore", "investigat"]],
  ["design", ["design", "ux", "ui"]],
  ["development", ["develop", "code", "implement", "build", "fix", "bug", "refactor"]],
  ["testing", ["test", "qa", "quality", "review"]],
  ["content", ["content", "seo", "write", "copy", "doc"]],
];

// Own-property lookup: an agent called "constructor" is not a team role.
function typeRole(subagentType) {
  const key = (subagentType || "").toLowerCase().trim();
  return Object.prototype.hasOwnProperty.call(SUBAGENT_TYPE_ROLES, key) ? SUBAGENT_TYPE_ROLES[key] : null;
}

function inferRole(subagentType, description) {
  const exact = typeRole(subagentType);
  if (exact) return exact;

  const lower = (description || "").toLowerCase();
  for (const [role, keywords] of ROLE_KEYWORDS) {
    if (keywords.some((k) => lower.includes(k))) return role;
  }
  return "intern";
}

// FR2.1 action category, derived from the tool NAME only (exact/prefix
// match). Tool arguments/responses are never inspected, and the raw tool
// name itself never leaves this machine - only the coarse category does
// (MCP tool names can embed internal server/project names).
const TOOL_ACTIONS = {
  Read: "reading",
  Grep: "reading",
  Glob: "reading",
  LS: "reading",
  NotebookRead: "reading",
  Edit: "writing",
  MultiEdit: "writing",
  Write: "writing",
  NotebookEdit: "writing",
  Bash: "terminal",
  PowerShell: "terminal",
  BashOutput: "terminal",
  KillShell: "terminal",
  KillBash: "terminal",
  WebSearch: "browsing",
  WebFetch: "browsing",
  TodoWrite: "planning",
  TodoRead: "planning",
  ExitPlanMode: "planning",
  EnterPlanMode: "planning",
  Task: "delegating",
  Agent: "delegating",
};
// Prefix rules (checked after exact match): other shell-ish tools and the
// Task* planning family (TaskCreate/TaskUpdate/TaskList...).
const TOOL_ACTION_PREFIXES = [
  ["Bash", "terminal"],
  ["PowerShell", "terminal"],
  ["Shell", "terminal"],
  ["Task", "planning"],
  ["Todo", "planning"],
];

function toolAction(toolName) {
  const name = typeof toolName === "string" ? toolName : "";
  if (!name || name.startsWith("mcp__")) return "tool_other";
  if (Object.prototype.hasOwnProperty.call(TOOL_ACTIONS, name)) return TOOL_ACTIONS[name];
  for (const [prefix, action] of TOOL_ACTION_PREFIXES) {
    if (name.startsWith(prefix)) return action;
  }
  return "tool_other";
}

// Hook name (+ tool name for PreToolUse) -> { status, action }. Returns null
// for hooks we don't report. Q1 (human decision): PreToolUse = "working"
// (a tool is running), PostToolUse = "thinking" (model reasoning again).
function mapHook(hookName, toolName) {
  switch (hookName) {
    case "SubagentStart":
      return { status: "working", action: "arriving" };
    case "SubagentStop":
      return { status: "done", action: "reporting" };
    case "PreToolUse":
      return { status: "working", action: toolAction(toolName) };
    case "PostToolUse":
      return { status: "thinking", action: "thinking" };
    case "Notification":
      // Waiting on the human (permission prompt or idle input wait). The
      // notification message is never read or forwarded.
      return { status: "blocked", action: "awaiting_approval" };
    case "Stop":
      return { status: "idle", action: "resting" };
    default:
      return null;
  }
}

// The key is only ever sent over https, or over plain http to this machine.
function relayEndpoint(relayUrl, urlPath) {
  let url;
  try {
    url = new URL(urlPath, relayUrl);
  } catch (e) {
    return { error: "bad-url" };
  }
  if (url.protocol === "https:") return { url };
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname) ? { url } : { error: "insecure" };
  return { error: "bad-url" };
}

function postJSON(config, urlPath, body) {
  const { url } = relayEndpoint(config.relayUrl, urlPath);
  if (!url) return;
  const data = JSON.stringify(body);
  const lib = url.protocol === "https:" ? https : http;
  const req = lib.request(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Length": Buffer.byteLength(data),
      },
      timeout: 1500,
    },
    (res) => {
      // AC-MP3: this is the only "is my key still good" signal the plugin
      // channel gets (no install-time check like AC-PL2). A no-op when
      // STATUS_PATH is null (channel zip, or plugin channel fail-closed).
      if (res.statusCode === 401) writeStatus("wrong-key");
      else if (res.statusCode === 403) writeStatus("read-key");
      else if (res.statusCode >= 200 && res.statusCode < 300) writeStatus("ok");
      res.resume();
    }
  );
  req.on("error", () => {}); // relay being offline should never break the user's session
  req.on("timeout", () => req.destroy());
  req.write(data);
  req.end();
}

// Same real folder can arrive here spelled differently across session starts
// (drive-letter case, trailing slash) - normalize before using it as a dedup
// key so it doesn't mint a second roster/Manager entry for the same project.
function projectKey(dir) {
  const resolved = path.resolve(dir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function readOrCreateSalt() {
  // AC-MP4 fail-closed: no path (plugin channel, no CLAUDE_PLUGIN_DATA) means
  // nothing can be persisted - hand back a fresh salt for this run only. The
  // project_id built from it won't be stable across invocations in that
  // degraded case, which is the accepted cost of not falling back to a
  // __dirname-relative path.
  if (!SALT_PATH) return crypto.randomBytes(32).toString("hex");
  const read = () => {
    try {
      const salt = fs.readFileSync(SALT_PATH, "utf8").trim();
      return /^[0-9a-f]{64}$/.test(salt) ? salt : null;
    } catch (e) {
      return null;
    }
  };
  const existing = read();
  if (existing) return existing;
  const salt = crypto.randomBytes(32).toString("hex");
  try {
    fs.writeFileSync(SALT_PATH, salt, { encoding: "utf8", flag: "wx" });
    return salt;
  } catch (e) {
    return read(); // another hook process created it first
  }
}

// Display-only role for a configured agent. The description is read here, on
// this machine, and only the resulting role name is sent.
const ROSTER_ROLE_KEYWORDS = [
  ["manager", ["manager", "orchestrat"]],
  ["po", ["product owner", "business-analyst", "business analyst", "backlog", "prioritiz"]],
  ["research", ["research", "architect", "explore", "investigat"]],
  ["design", ["design", "ux", "ui"]],
  ["development", ["develop", "backend", "frontend", "engineer", "code", "implement", "build", "fix", "bug", "refactor"]],
  ["testing", ["test", "qa", "quality", "review", "security", "secops"]],
  ["content", ["content", "seo", "write", "copy", "doc", "notification"]],
];

function rosterRole(name, description) {
  const exact = typeRole(name);
  if (exact) return exact;
  const lower = `${name} ${description}`.toLowerCase();
  const hit = ROSTER_ROLE_KEYWORDS.find(([, keywords]) => keywords.some((k) => lower.includes(k)));
  return hit ? hit[0] : "intern";
}

// Reads the real subagents configured for this project (.claude/agents/*.md),
// so the dashboard can show who is actually on staff instead of only the
// roles inferred from runtime hook events.
function parseAgentFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return null;
  const frontmatter = match[1];
  const nameMatch = frontmatter.match(/^name:\s*(.+)$/m);
  if (!nameMatch) return null;
  const descMatch = frontmatter.match(/^description:\s*(.+)$/m);
  const clean = (s) => s.trim().replace(/^["']|["']$/g, "");
  const name = clean(nameMatch[1]);
  // Only name + role (+ source) are returned: the description never leaves this function.
  return {
    name: name.slice(0, 64),
    role: rosterRole(name, descMatch ? clean(descMatch[1]) : ""),
    source: SOURCE, // AC-GB13: tag vendor attribution per agent, not just on /events
  };
}

function scanAgents(projectDir) {
  const agentsDir = path.join(projectDir, ".claude", "agents");
  let files;
  try {
    files = fs.readdirSync(agentsDir).filter((f) => f.endsWith(".md"));
  } catch (e) {
    return [];
  }
  const agents = [];
  for (const file of files) {
    try {
      const parsed = parseAgentFile(path.join(agentsDir, file));
      if (parsed) agents.push(parsed);
    } catch (e) {
      // skip a malformed/unreadable agent file rather than failing the whole scan
    }
  }
  return agents.slice(0, 50);
}

// The /roster body, or null if no private project_id can be built.
function rosterBody(config, projectDir) {
  const salt = readOrCreateSalt();
  if (!salt) return null;
  const override = typeof config.projectName === "string" ? config.projectName.trim() : "";
  return {
    project_id: sha256Hex(`${salt}\n${projectKey(projectDir)}`).slice(0, 32),
    project_name: (override || path.basename(path.resolve(projectDir)) || "project").slice(0, 64),
    agents: scanAgents(projectDir),
    timestamp: new Date().toISOString(),
  };
}

// Installer helper (`node send_event.js --verify`): checks the key in
// HIPPRO_API_KEY against HIPPRO_RELAY_URL and prints one result word.
function verifyKey(relayUrl, apiKey) {
  const { url, error } = relayEndpoint(relayUrl, "/auth/write");
  if (error) return Promise.resolve(error);
  const byStatus = { 204: "ok", 401: "wrong-key", 403: "read-key", 404: "unsupported", 429: "rate-limited" };
  return new Promise((resolve) => {
    try {
      const lib = url.protocol === "https:" ? https : http;
      const req = lib.request(url, { method: "GET", headers: { Authorization: `Bearer ${apiKey}` }, timeout: 5000 }, (res) => {
        res.resume();
        resolve(byStatus[res.statusCode] || "unexpected");
      });
      req.on("error", () => resolve("unreachable"));
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.end();
    } catch (e) {
      resolve("unreachable");
    }
  });
}

async function main() {
  const config = loadConfig();
  const raw = await readStdin();

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (e) {
    return;
  }

  const hookName = payload.hook_event_name || "";

  if (config === NOT_CONFIGURED) {
    // AC-MP16: only SessionStart speaks up (once per session, not on every
    // tool call). Plain SessionStart stdout would go to the model only; a
    // JSON systemMessage is what Claude Code shows to the user.
    if (hookName === "SessionStart") {
      process.stdout.write(systemMessageJson(NOT_CONFIGURED_MESSAGE));
    }
    return;
  }

  if (hookName === "SessionStart") {
    const projectDir = payload.cwd || process.cwd();
    const body = rosterBody(config, projectDir);
    if (body) postJSON(config, "/roster", body);
    return;
  }

  const sessionId = payload.session_id || "local-session";
  // Keyed by session, not cwd: Claude Code's reported `cwd` can drift mid-session
  // (e.g. tracks whatever file is focused in the editor rather than the fixed
  // project root), which was splitting one session into several "Manager" characters.
  // session_id is stable for the life of the session, so this is the reliable key.
  const managerAgentId = `manager:${sessionId}`;
  const toolInput = payload.tool_input || {};
  const subagentType = agentTypeOf(payload);
  const taggedId = typeof payload.agent_id === "string" && payload.agent_id.trim() ? payload.agent_id : null;
  const description = typeof toolInput.description === "string" ? toolInput.description : "";

  const isSubagentEvent = hookName === "SubagentStart" || hookName === "SubagentStop";
  // subagent_type (e.g. "developer"/"designer"/"product-owner") is the exact,
  // authoritative signal - it's literally the agent file's name. Only fall
  // back to guessing from the free-text task description when it's missing.
  // Privacy (plan section 12): description/tool_input text may ONLY feed
  // inferRole (-> role enum); it never takes part in agent_id or correlation.
  const subagentRole = inferRole(subagentType, description);

  // A real subagent always has an agent_type; an agent_id without one is an
  // internal side agent and is not reported.
  if (taggedId && !subagentType) return;

  // agent_id = "<session_id>:sa-<12 hex of sha256(session:opaqueId)>" when the
  // payload has an opaque id, else "<session_id>:sa-n<k>" from a per-session
  // counter (Stop pops LIFO), else "sa-r<8 hex>" if state can't be saved.
  // SubagentStop reuses the role recorded at its Start, since Stop payloads
  // may carry no tool_input and "done" is the most visible status.
  let subagent = null;
  if (isSubagentEvent) {
    const opaqueId = opaqueSubagentId(payload);
    if (hookName === "SubagentStart") {
      subagent = startSubagent(sessionId, opaqueId, subagentRole, taggedId !== null);
    } else {
      // A Stop we never saw start, from a type that is not one of the team, is
      // one of Claude Code's internal side agents: reporting it would add a
      // ghost intern each time.
      if (taggedId && !typeRole(subagentType) && !hasStarted(sessionId, taggedId)) return;
      subagent = stopSubagent(sessionId, opaqueId, subagentRole);
      // Can't correlate (no id, empty stack): send nothing rather than
      // invent a ghost character (known limitation R7).
      if (!subagent) return;
    }
  }

  // Tool hooks fired inside a subagent carry agent_id + agent_type: use them
  // directly (works for background, resumed and parallel subagents). Stop is
  // always the main session. The stack is only a fallback for older clients.
  const isMainStop = hookName === "Stop";
  let activeSubagent = null;
  if (!isSubagentEvent && !isMainStop) {
    activeSubagent = taggedId
      ? { agentId: subagentAgentId(sessionId, taggedId), role: subagentRole }
      : peekActiveSubagent(sessionId);
  }

  let agentId;
  let role;
  let parentAgentId;
  if (isSubagentEvent) {
    agentId = subagent.agentId;
    role = subagent.role;
    parentAgentId = managerAgentId;
  } else if (activeSubagent) {
    agentId = activeSubagent.agentId;
    role = activeSubagent.role;
    parentAgentId = managerAgentId;
  } else {
    agentId = managerAgentId;
    role = "manager";
    parentAgentId = null;
  }

  const mapped = mapHook(hookName, payload.tool_name);
  if (!mapped) return;
  if (hookName === "Stop") {
    // Main agent loop has returned control to the user - nothing is
    // "working" anymore, so drop the untagged subagents still on the stack.
    clearActiveSubagents(sessionId);
  }

  postJSON(config, "/events", {
    agent_id: agentId,
    role,
    status: mapped.status,
    task_id: null,
    parent_agent_id: parentAgentId,
    timestamp: new Date().toISOString(),
    action: mapped.action,
  });
}

if (require.main === module) {
  if (process.argv[2] === "--verify") {
    verifyKey(process.env.HIPPRO_RELAY_URL || "", process.env.HIPPRO_API_KEY || "").then((result) => {
      process.stdout.write(result);
    });
  } else {
    // A hook must never surface an error or hold up the user's session.
    const quit = () => process.exit(0);
    process.on("uncaughtException", quit);
    setTimeout(quit, HARD_DEADLINE_MS).unref();
    main().catch(quit);
  }
}

module.exports = {
  toolAction, mapHook, inferRole, opaqueSubagentId, agentTypeOf, rosterRole, relayEndpoint, SOURCE,
  DEFAULT_RELAY_URL, NOT_CONFIGURED_MESSAGE, loadConfig, NOT_CONFIGURED,
  // Exported beyond this file's own tests only for the AC-GB15 cross-adapter
  // parity test (tests/adapter-parity.test.js), which compares these against
  // GrokBuild_event/send_event.js's copies to catch unintentional divergence
  // in security/correctness-relevant helpers.
  verifyKey, sha256Hex, subagentAgentId, hasStarted, typeRole, LOOPBACK_HOSTS, SUBAGENT_TYPE_ROLES,
};
