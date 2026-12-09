// A session that openmsg opens, and closes. The owner is away from the
// machine, and a chat of the owner asks for work in a project where no session
// runs. openmsg starts Claude Code there, inside tmux, and the new session is
// an agent like any other: `list` shows it, and `send` reaches it.
//
// tmux gives the session a terminal, so the session runs when the screen is
// locked and no window is open. A window of Terminal.app can show it, and the
// session does not depend on that window.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn as spawnProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { findProgram, installDirs, PROGRAMS } from "./programs.mjs";
import { claudeAgents, claudeConfigDirs, codexAgents, opencodeAgents, agyAgents, agyDir } from "./registry.mjs";

const HOME = os.homedir();

// How many sessions that openmsg opened can run at one time.
export const DEFAULT_MAX = 6;
// A session that openmsg opened, with no turn for this many hours, closes.
export const DEFAULT_IDLE_HOURS = 12;

function openmsgHome() {
  return process.env.OPENMSG_HOME ?? path.join(HOME, ".openmsg");
}

function file() {
  return path.join(openmsgHome(), "spawned.json");
}

function read() {
  try {
    return JSON.parse(fs.readFileSync(file(), "utf8"));
  } catch {
    return {};
  }
}

function save(data) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1) + "\n");
  fs.renameSync(tmp, file());
}

// A test runs its own tmux server, with its own socket name, so it never
// touches the sessions of the owner.
function tmux(args, opts = {}) {
  const socket = process.env.OPENMSG_TMUX_SOCKET;
  return execFileSync("tmux", [...(socket ? ["-L", socket] : []), ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  }).trim();
}

function tmuxAlive(name) {
  try {
    tmux(["has-session", "-t", `=${name}`]);
    return true;
  } catch {
    return false;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The accounts of Claude Code on this machine. "default" is ~/.claude, and
// each other name is a directory ~/.claude-<name> with sessions in it.
export function accounts() {
  return claudeConfigDirs().map((dir) => ({
    name: dir === path.join(HOME, ".claude") ? "default" : path.basename(dir).replace(/^\.claude-/, ""),
    dir,
  }));
}

export function accountDir(name) {
  const all = accounts();
  const found = all.find((a) => a.name === (name ?? "default"));
  if (!found) {
    throw new Error(`no account "${name}". The accounts on this machine: ${all.map((a) => a.name).join(", ")}`);
  }
  return found;
}

// The account of a folder, when the command names none. The owner keeps the
// rules in ~/.claude/accounts.conf, one line for each rule: a path prefix and
// an account name. The longest prefix that matches wins. The shell of the
// owner reads the same file when the owner types `claude`.
export function accountFor(dir) {
  const conf = process.env.CLAUDE_ACCOUNTS_CONF ?? path.join(HOME, ".claude", "accounts.conf");
  let best = "default";
  let bestLength = 0;
  let lines = [];
  try {
    lines = fs.readFileSync(conf, "utf8").split("\n");
  } catch {
    return best;
  }
  for (const line of lines) {
    const words = line.replace(/#.*/, "").trim().split(/\s+/);
    if (words.length < 2) continue;
    const prefix = words[0].replace(/^~(?=$|\/)/, HOME).replace(/\/+$/, "");
    if ((dir + "/").startsWith(prefix + "/") && prefix.length > bestLength) {
      bestLength = prefix.length;
      best = words[1] === "personal" ? "default" : words[1];
    }
  }
  return best;
}

// Claude Code asks one time for each folder: "Is this a project you trust?"
// The answer is in the state file of the account, for that folder or for a
// folder above it. A session that waits for that answer has no socket yet,
// and no message reaches it.
export function folderTrusted(account, dir) {
  const state = account.name === "default"
    ? path.join(HOME, ".claude.json")
    : path.join(account.dir, ".claude.json");
  let projects = {};
  try {
    projects = JSON.parse(fs.readFileSync(state, "utf8")).projects ?? {};
  } catch {
    return false;
  }
  let at = dir;
  for (;;) {
    if (projects[at]?.hasTrustDialogAccepted) return true;
    const up = path.dirname(at);
    if (up === at) return false;
    at = up;
  }
}

// The names that tell a program that it runs inside a session of an agent.
// The new session is not inside this one, so they do not go to it. The tmux
// server can hold them in its own environment, from the first program that
// started it, so the command removes them each time.
const INHERITED = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
  "OPENMSG_SELF",
];

// The agents that openmsg can open. "gemini" is the Antigravity CLI, which
// replaced Gemini CLI for a personal account.
export const VENDORS = ["claude", "codex", "opencode", "agy"];
export { findProgram, installDirs };

export function vendorOf(name) {
  const v = String(name ?? "claude").toLowerCase();
  const real = v === "gemini" || v === "antigravity" ? "agy" : v;
  if (!VENDORS.includes(real)) throw new Error(`openmsg opens ${VENDORS.join(", ")}, or gemini for agy. "${name}" is not one`);
  return real;
}

// The file of the CSRF token of agy, from `openmsg agy`. With it, a send
// wakes an idle agy session. Section 7.0 of the spec of 0.1.
function agyTokenFile() {
  return path.join(openmsgHome(), "agy.token");
}

// The command that tmux runs. tmux gets each word apart, and no shell reads
// the prompt. `env` replaces itself with the program, so the process id that
// tmux gives is the process id of the session, or of its parent.
export function commandOf({ account, prompt = null, program = null, vendor = "claude", sessionId = null, dir = null }) {
  const unset = [...new Set([...INHERITED, ...Object.keys(process.env).filter((k) => k.startsWith("CLAUDE_CODE_"))])];
  const head = ["env", ...unset.flatMap((k) => ["-u", k])];
  if (vendor === "codex") return [...head, program ?? "codex", ...(prompt ? ["--", prompt] : [])];
  if (vendor === "opencode") {
    return [...head, program ?? "opencode", "--session", sessionId, ...(prompt ? ["--prompt", prompt] : []), dir ?? "."];
  }
  if (vendor === "agy") {
    // The shell reads the token from its file, so the token is in no list of
    // words that `ps` shows. The prompt is a word after it, and the shell
    // does not read it.
    const load = 'f=$1; shift; if [ -r "$f" ]; then ANTIGRAVITY_SERVER_CSRF_TOKEN="$(cat "$f")"; export ANTIGRAVITY_SERVER_CSRF_TOKEN; fi; exec "$@"';
    return [...head, "sh", "-c", load, "sh", agyTokenFile(), program ?? "agy", ...(prompt ? ["-i", prompt] : [])];
  }
  return [
    ...head,
    ...(account.name === "default" ? [] : [`CLAUDE_CONFIG_DIR=${account.dir}`]),
    program ?? "claude",
    ...(prompt ? [prompt] : []),
  ];
}

// agy asks one time for each folder too. The answer is in its settings, as a
// list of paths. macOS compares paths with no case, and agy writes some in
// lowercase.
export function agyTrusted(dir, file = path.join(agyDir(), "settings.json")) {
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(file, "utf8")).trustedWorkspaces ?? [];
  } catch {
    return false;
  }
  const want = dir.toLowerCase().replace(/\/+$/, "");
  return list.some((p) => {
    const have = String(p).toLowerCase().replace(/\/+$/, "");
    return want === have || want.startsWith(have + "/");
  });
}

// Codex asks one time for a folder in a git repository that it does not know:
// "Trust this folder?". A folder out of git gets no question. The answer is
// in config.toml, as [projects."<path>"] with trust_level = "trusted", for
// the folder or a folder above it.
export function codexTrusted(dir, { home = process.env.CODEX_HOME ?? path.join(HOME, ".codex") } = {}) {
  let inGit = false;
  for (let at = dir; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, ".git"))) {
      inGit = true;
      break;
    }
    if (path.dirname(at) === at) break;
  }
  if (!inGit) return true;
  let text = "";
  try {
    text = fs.readFileSync(path.join(home, "config.toml"), "utf8");
  } catch {
    return false;
  }
  const trusted = new Set();
  let current = null;
  for (const line of text.split("\n")) {
    const head = /^\s*\[projects\.(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\]\s*$/.exec(line);
    if (head) {
      current = head[1] !== undefined ? head[1].replace(/\\(.)/g, "$1") : head[2];
      continue;
    }
    if (/^\s*\[/.test(line)) current = null;
    else if (current && /^\s*trust_level\s*=\s*"trusted"/.test(line)) trusted.add(current.replace(/\/+$/, ""));
  }
  for (let at = dir; ; at = path.dirname(at)) {
    if (trusted.has(at)) return true;
    if (path.dirname(at) === at) return false;
  }
}

// OpenCode 2 or later: the shared server, and --session that makes a session
// with the id that openmsg gives. OpenCode 1 has neither.
export function opencodeMajor(program = "opencode") {
  try {
    const out = execFileSync(program, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
    const m = /(\d+)\.\d+/.exec(out);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

// The process ids under one process, with that process.
function family(pid) {
  const out = new Set([pid]);
  let rows = [];
  try {
    rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
      .split("\n")
      .map((l) => l.trim().split(/\s+/).map(Number))
      .filter((r) => r.length === 2);
  } catch {
    return out;
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const [child, parent] of rows) {
      if (out.has(parent) && !out.has(child)) {
        out.add(child);
        grew = true;
      }
    }
  }
  return out;
}

// The record of discovery for the session that tmux started, or null. Codex
// runs its session in a child process, and OpenCode in its shared server, so
// OpenCode is found by the session id that openmsg gave it.
export async function discover({ vendor = "claude", pid, sessionId = null }) {
  if (vendor === "claude") return claudeAgents().find((a) => a.pid === pid) ?? null;
  if (vendor === "opencode") return (await opencodeAgents()).find((a) => a.id === sessionId) ?? null;
  const ids = family(pid);
  const list = vendor === "codex" ? await codexAgents() : await agyAgents();
  return list.find((a) => ids.has(a.pid)) ?? null;
}

// The address of a session. A name of OpenCode changes with its title, so
// its address holds the session id.
export function addressOf(agent) {
  return agent.vendor === "opencode" ? `opencode:${agent.id}` : `${agent.vendor}:${agent.name}`;
}

function slug(dir) {
  const base = path.basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24);
  return base || "session";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function screen(name) {
  try {
    return tmux(["capture-pane", "-p", "-t", `=${name}:`]);
  } catch {
    return "";
  }
}

const TRUST_QUESTION = /trust this folder|Is this a project you created or one you trust/i;
const AGY_TRUST_QUESTION = /Do you trust the contents of this project/i;
const CODEX_TRUST_QUESTION = /Trust this folder\?/i;

// The sessions that openmsg opened and that still run. A row of a session
// that ended goes away here.
export function running() {
  const data = read();
  let changed = false;
  for (const [name, row] of Object.entries(data)) {
    if (!tmuxAlive(name) && !(row.pid && pidAlive(row.pid))) {
      delete data[name];
      changed = true;
    }
  }
  if (changed) save(data);
  return Object.entries(data).map(([tmuxName, row]) => ({ tmux: tmuxName, ...row }));
}

export function rowOfPid(pid) {
  return running().find((r) => r.pid === pid) ?? null;
}

// Open one session. It gives the record of the new session when discovery
// finds it.
//   dir          the working directory. It must exist.
//   account      a name from accounts(). With null, accounts.conf chooses.
//   prompt       the first message of the session, or null.
//   trustFolder  true when the owner said yes to the question of Claude Code
//                for a folder that the account does not trust yet.
//   view         true opens a window of Terminal.app that shows the session.
//   program      the command. A test gives a program that is not Claude.
//   role         "operator" for the session that a chat of the owner talks to.
//                The limit and the idle rule do not count it.
//   vendor       claude, codex, opencode, or agy.
export async function open({
  dir,
  account: accountName = null,
  prompt = null,
  trustFolder = false,
  view = true,
  program = null,
  role = null,
  vendor: vendorName = "claude",
  max = Number(process.env.OPENMSG_SPAWN_MAX ?? DEFAULT_MAX),
  waitMs = 30_000,
  find = null,
  agyTrust = agyTrusted,
  codexTrust = codexTrusted,
  opencodeVersion = opencodeMajor,
} = {}) {
  if (!dir) throw new Error("give the directory of the new session");
  const vendor = vendorOf(vendorName);
  const where = path.resolve(dir.replace(/^~(?=$|\/)/, HOME));
  if (!fs.existsSync(where) || !fs.statSync(where).isDirectory()) throw new Error(`${where} is not a directory`);
  const real = fs.realpathSync(where);
  if (vendor !== "claude" && accountName) throw new Error(`--account is for Claude Code. ${vendor} has one account`);
  // A session of these vendors has no record before its first turn, so no
  // message and no address reach it before that turn.
  if (vendor !== "claude" && !(prompt && prompt.trim())) {
    throw new Error(`a ${vendor} session appears to openmsg only after its first turn. Give its first task with --prompt`);
  }
  if (vendor === "opencode" && !program) {
    const major = opencodeVersion();
    if (major === null) throw new Error("opencode is not installed, or it gives no version");
    if (major < 2) throw new Error(`openmsg opens OpenCode 2 or later, with its shared server. This OpenCode is version ${major}`);
  }
  try {
    tmux(["-V"]);
  } catch {
    throw new Error("openmsg opens a session in tmux, and tmux is not installed. Install it, for example with: brew install tmux");
  }
  const account = vendor === "claude" ? accountDir(accountName ?? accountFor(real)) : { name: "default", dir: null };
  const sessionId = vendor === "opencode" ? `ses_om${randomBytes(10).toString("hex")}` : null;
  find ??= (pid) => discover({ vendor, pid, sessionId });

  // The operator is not one of the sessions of the work, so it takes no place.
  const now = running().filter((r) => r.role !== "operator");
  if (now.length >= max) {
    throw new Error(
      `${now.length} sessions that openmsg opened run now, and the limit is ${max}. ` +
        `Close one first: openmsg close <session>. These run: ${now.map((r) => r.address ?? r.tmux).join(", ")}`,
    );
  }
  // OpenCode asks no question for a folder.
  const trusted =
    vendor === "claude" ? folderTrusted(account, real) : vendor === "agy" ? agyTrust(real) : vendor === "codex" ? codexTrust(real) : true;
  const who = vendor === "claude" ? `the account ${account.name}` : vendor;
  const tool = vendor === "claude" ? "Claude Code" : vendor;
  if (!trusted && !trustFolder) {
    throw new Error(
      `${who} does not trust the folder ${real} yet, and ${tool} asks about it before the session starts. ` +
        "That answer is a permission of your user. Ask your user first. " +
        "After a yes, run the same command again with --trust-folder",
    );
  }

  // tmux runs the program with the PATH of its server, not with the PATH of
  // this process, so the command holds the full path.
  if (!program) {
    program = findProgram(vendor);
    if (!program) {
      throw new Error(
        `${PROGRAMS[vendor]} is not installed, or it is in no directory of PATH and in none of ${installDirs().join(", ")}`,
      );
    }
  }

  const name = `om-${slug(real)}-${randomBytes(2).toString("hex")}`;
  const pid = Number(
    tmux([
      "new-session", "-d", "-s", name, "-x", "200", "-y", "50", "-c", real,
      "-P", "-F", "#{pane_pid}",
      ...commandOf({ account, prompt, program, vendor, sessionId, dir: real }),
    ]),
  );
  const row = {
    pid,
    vendor,
    dir: real,
    account: account.name,
    ...(role ? { role } : {}),
    startedAt: new Date().toISOString(),
    address: null,
    session: sessionId,
  };
  const data = read();
  data[name] = row;
  save(data);

  // The answer to the question of Claude Code about the folder. The second
  // choice is "Yes, I trust this folder".
  let answered = trusted;
  const until = Date.now() + waitMs;
  let agent = null;
  while (Date.now() < until) {
    agent = await find(pid);
    if (agent) break;
    if (!tmuxAlive(name)) break;
    if (!answered && vendor === "claude" && TRUST_QUESTION.test(screen(name))) {
      tmux(["send-keys", "-t", `=${name}:`, "Down"]);
      tmux(["send-keys", "-t", `=${name}:`, "Enter"]);
      answered = true;
    }
    // In agy, the first choice is "Yes, I trust this folder". In Codex, it is
    // "Trust and continue".
    if (!answered && ((vendor === "agy" && AGY_TRUST_QUESTION.test(screen(name))) || (vendor === "codex" && CODEX_TRUST_QUESTION.test(screen(name))))) {
      tmux(["send-keys", "-t", `=${name}:`, "Enter"]);
      answered = true;
    }
    await sleep(vendor === "claude" ? 300 : 1000);
  }

  if (agent) {
    row.address = addressOf(agent);
    row.session = agent.id;
    const again = read();
    if (again[name]) {
      again[name] = row;
      save(again);
    }
  }
  const viewed = view && agent ? showWindow(name) : null;
  return { tmux: name, ...row, agent, viewed, alive: tmuxAlive(name) };
}

// A window of Terminal.app that shows the session. The window is only a view:
// the session runs in tmux, and it keeps running when the window closes.
// macOS asks the owner one time to let openmsg control Terminal.app.
export function showWindow(name) {
  // Terminal.app is on macOS only. On another system, the owner attaches with
  // the tmux command that spawn gives.
  if (process.platform !== "darwin") return false;
  const socket = process.env.OPENMSG_TMUX_SOCKET;
  const attach = `exec tmux ${socket ? `-L ${socket} ` : ""}attach -t '=${name}'`;
  const script = `tell application "Terminal" to do script "${attach.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  try {
    const child = spawnProcess("osascript", ["-e", script], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// The windows of Terminal.app that showed a session that ended. A window
// closes only when its tty is one of `ttys` and no process runs in it, so a
// window of the owner with other work stays.
export function closeWindows(ttys) {
  if (process.platform !== "darwin") return false;
  const list = ttys.map((t) => `"${t.replace(/[^/a-z0-9]/gi, "")}"`).join(", ");
  const script = [
    'tell application "Terminal"',
    "  repeat with w in (get every window)",
    `    if ({${list}} contains (tty of tab 1 of w)) and not (busy of tab 1 of w) then close w`,
    "  end repeat",
    "end tell",
  ].join("\n");
  try {
    execFileSync("osascript", ["-e", script], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

// Close one session. `agent` is the record of discovery, or null when the
// session has no record yet. A session that openmsg opened loses its tmux
// session too. The transcript stays, and `claude --resume <id>` opens it again.
export async function close({ agent = null, tmuxName = null, waitMs = 5000 } = {}) {
  const rows = running();
  const row = tmuxName
    ? rows.find((r) => r.tmux === tmuxName)
    : rows.find((r) => (agent?.pid && r.pid === agent.pid) || (agent?.id && r.session === agent.id));
  if (tmuxName && !row) throw new Error(`openmsg opened no session ${tmuxName}, or it ended`);
  const vendor = row?.vendor ?? agent?.vendor ?? "claude";
  // The process of OpenCode in discovery is its shared server, and other
  // sessions use it. Only the process that tmux started stops.
  if (vendor === "opencode" && !row) throw new Error("openmsg closes only an OpenCode session that it opened. The shared server holds the others");
  // Codex runs the session in a child process, and that child does not stop
  // with tmux. Discovery gives it.
  let real = vendor === "opencode" ? null : (agent?.pid ?? null);
  if (!real && row && (vendor === "codex" || vendor === "agy")) {
    try {
      real = (await discover({ vendor, pid: row.pid }))?.pid ?? null;
    } catch {
      real = null;
    }
  }
  const pids = [...new Set([row?.pid, real].filter(Boolean))];
  const pid = pids[0] ?? null;
  if (!pid && !row) throw new Error("that session has no process on this machine");

  // The terminals that show the session. Their windows close after it.
  let views = [];
  if (row && tmuxAlive(row.tmux)) {
    try {
      views = tmux(["list-clients", "-t", `=${row.tmux}`, "-F", "#{client_tty}"]).split("\n").filter(Boolean);
    } catch {
      // No terminal shows it.
    }
    try {
      tmux(["kill-session", "-t", `=${row.tmux}`]);
    } catch {
      // It ended between the check and the command.
    }
  }
  // tmux gives the process a hangup, and Claude Code takes a moment to stop.
  // A process that still runs after that gets a TERM.
  const anyAlive = () => pids.some(pidAlive);
  const until = Date.now() + waitMs;
  while (anyAlive() && Date.now() < until) await sleep(200);
  if (anyAlive()) {
    for (const p of pids.filter(pidAlive)) {
      try {
        process.kill(p, "SIGTERM");
      } catch {
        // It stopped between the check and the signal.
      }
    }
    const later = Date.now() + waitMs;
    while (anyAlive() && Date.now() < later) await sleep(200);
  }
  const stopped = !anyAlive();
  if (views.length > 0) closeWindows(views);
  if (row && stopped) {
    const data = read();
    delete data[row.tmux];
    save(data);
  }
  return {
    stopped,
    vendor,
    opened: Boolean(row),
    tmux: row?.tmux ?? null,
    dir: row?.dir ?? agent?.cwd ?? null,
    configDir: agent?.configDir ?? (row ? accountDir(row.account).dir : null),
    session: agent?.id ?? row?.session ?? null,
  };
}

// The sessions that openmsg opened and that had no turn for `hours`. A
// session that the owner opened never closes here.
export async function idle({ hours = DEFAULT_IDLE_HOURS, now = Date.now(), find = null } = {}) {
  const out = [];
  for (const row of running()) {
    // The operator waits for the owner, and a long wait is its work.
    if (row.role === "operator") continue;
    let agent = null;
    try {
      agent = await (find ? find(row.pid, row) : discover({ vendor: row.vendor ?? "claude", pid: row.pid, sessionId: row.session }));
    } catch {
      agent = null;
    }
    const last = agent ? Number(agent.updatedAt) || Date.parse(row.startedAt) : Date.parse(row.startedAt);
    if (now - last >= hours * 3_600_000) out.push({ row, agent });
  }
  return out;
}

// The command that opens a closed session again, in its own account.
export function resumeCommand({ dir, configDir = null, session, vendor = "claude" }) {
  if (!session) return null;
  const cd = `cd ${JSON.stringify(dir ?? ".")} && `;
  if (vendor === "codex") return `${cd}codex resume ${session}`;
  if (vendor === "opencode") return `${cd}opencode --session ${session}`;
  if (vendor === "agy") return `${cd}agy --conversation ${session}`;
  const env = configDir && configDir !== path.join(HOME, ".claude") ? `CLAUDE_CONFIG_DIR=${configDir} ` : "";
  return `cd ${JSON.stringify(dir ?? ".")} && ${env}claude --resume ${session}`;
}
