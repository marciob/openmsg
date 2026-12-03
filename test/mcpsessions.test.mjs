// Tests for the two tools of rule 12 of section 7.2: a chat of the owner opens
// and closes a session with no model between it and the machine. The tools
// run a stand-in for the command line, so no test opens tmux or Claude Code.
// The last tests run the real command line for the rules that it holds.
// Run: node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openmsg-mcps-")));
process.env.OPENMSG_HOME = path.join(ROOT, ".openmsg");
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.mjs");

const mcp = await import("../src/mcp.mjs");
const mcpagents = await import("../src/mcpagents.mjs");

const DEV = path.join(ROOT, "dev");
const APP = path.join(DEV, "web-app");
const OUTSIDE = path.join(ROOT, "private");
const OPERATOR = path.join(process.env.OPENMSG_HOME, "operator");
for (const d of [APP, OUTSIDE, OPERATOR]) fs.mkdirSync(d, { recursive: true });
// A link inside the allowed directory that points out of it.
fs.symlinkSync(OUTSIDE, path.join(DEV, "link-out"));

mcpagents.add("phone", { allow: ["claude:*"], spawn: [DEV] });
mcpagents.setVoice("phone", true);
mcpagents.add("plain", { allow: ["claude:*"], spawn: [DEV] });
mcpagents.add("reader", { allow: ["claude:*"] });

// The stand-in for the command line. It keeps each call.
function stub(answer = () => ({ code: 0, stdout: "", stderr: "" })) {
  const calls = [];
  return { calls, run: async (name, args) => (calls.push({ name, args }), answer(args)) };
}
const call = (server, name, args = {}) =>
  server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const said = (r) => r.result.content.map((c) => c.text).join("\n");
const toolNames = async (server) => (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools.map((t) => t.name);

test("an agent with no directory sees no tool for sessions, and a call of one is unknown", async () => {
  const s = stub();
  const server = mcp.createServer({ name: "reader", run: s.run });
  assert.deepEqual(await toolNames(server), ["list_agents", "read_inbox", "send_message", "session_status"]);
  const r = await call(server, "open_session", { dir: APP });
  assert.equal(r.error.code, -32602);
  assert.equal(s.calls.length, 0);
});

test("an agent with a directory sees the two tools, and close_session is marked as destructive", async () => {
  const server = mcp.createServer({ name: "phone", run: stub().run });
  const list = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools;
  const open = list.find((t) => t.name === "open_session");
  const close = list.find((t) => t.name === "close_session");
  assert.equal(open.annotations.readOnlyHint, false);
  assert.equal(close.annotations.readOnlyHint, false);
  assert.equal(close.annotations.destructiveHint, true);
  assert.match(open.description, new RegExp(DEV.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const init = await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.match(init.result.instructions, /open_session/);
});

test("open_session runs spawn with the real path, the account, and the first task as words", async () => {
  const s = stub(() => ({ code: 0, stdout: "opened claude:web-app-1a in " + APP, stderr: "" }));
  const server = mcp.createServer({ name: "phone", run: s.run });
  const r = await call(server, "open_session", { dir: path.join(DEV, "x", "..", "web-app"), prompt: "--run the tests; rm -rf /", account: "work" });
  assert.equal(r.result.isError, false, said(r));
  assert.deepEqual(s.calls[0].args, ["spawn", APP, "--account", "work", "--prompt", " --run the tests; rm -rf /"]);
  assert.match(said(r), /send_message to "claude:web-app-1a"/);
  const voice = mcpagents.voiceLog().at(-1);
  assert.equal(voice.from, "mcp:phone");
  assert.equal(voice.to, "claude:web-app-1a");
  const log = fs.readFileSync(path.join(process.env.OPENMSG_HOME, "mcp-sessions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(log.at(-1).action, "open");
  assert.equal(log.at(-1).ok, true);
});

test("open_session refuses a directory out of the list, a link out of it, the operator, and a bad account", async () => {
  mcpagents.add("phone", { spawn: [DEV, process.env.OPENMSG_HOME] });
  const s = stub();
  const server = mcp.createServer({ name: "phone", run: s.run });
  for (const dir of [OUTSIDE, path.join(DEV, "link-out"), path.join(DEV, "..", "private"), OPERATOR, path.join(DEV, "none"), ""]) {
    const r = await call(server, "open_session", { dir });
    assert.equal(r.result.isError, true, `${dir} must be refused`);
  }
  const bad = await call(server, "open_session", { dir: APP, account: "../x" });
  assert.equal(bad.result.isError, true);
  assert.equal(s.calls.length, 0, "no command ran");
  mcpagents.add("phone", { spawn: [DEV] });
});

test("an agent without the mark of the owner opens a session, but gives it no first task", async () => {
  const s = stub(() => ({ code: 0, stdout: "opened claude:web-app-2b in " + APP, stderr: "" }));
  const server = mcp.createServer({ name: "plain", run: s.run });
  const refused = await call(server, "open_session", { dir: APP, prompt: "do the work" });
  assert.equal(refused.result.isError, true);
  assert.equal(s.calls.length, 0);
  const ok = await call(server, "open_session", { dir: APP });
  assert.equal(ok.result.isError, false);
  assert.deepEqual(s.calls[0].args, ["spawn", APP]);
});

test("close_session closes only a session that openmsg opened, by its tmux name, and never the operator", async () => {
  const state = path.join(process.env.OPENMSG_HOME, "spawned.json");
  const row = (address, extra = {}) => ({ pid: process.pid, dir: APP, account: "default", startedAt: new Date().toISOString(), address, session: null, ...extra });
  fs.writeFileSync(state, JSON.stringify({ "om-web-app-1a2b": row("claude:web-app-1a"), "om-operator-9": row("claude:operator-9", { role: "operator" }) }));
  const s = stub((args) => ({ code: 0, stdout: `closed ${args[1]}, and its tmux session`, stderr: "" }));
  const server = mcp.createServer({ name: "phone", run: s.run });

  for (const agent of ["claude:operator-9", "claude:mine-by-hand", "not an address"]) {
    const r = await call(server, "close_session", { agent });
    assert.equal(r.result.isError, true, `${agent} must be refused`);
  }
  assert.equal(s.calls.length, 0);
  const r = await call(server, "close_session", { agent: "claude:web-app-1a" });
  assert.equal(r.result.isError, false, said(r));
  assert.deepEqual(s.calls[0].args, ["close", "om-web-app-1a2b"]);
  fs.rmSync(state);
});

test("open_session opens codex, opencode, and agy, and gemini gives agy", async () => {
  const s = stub((args) => ({ code: 0, stdout: `opened ${args[3] === "opencode" ? "opencode:ses_om1" : args[3] + ":web-app-1a"} in ${APP}`, stderr: "" }));
  const server = mcp.createServer({ name: "phone", run: s.run });
  for (const [agent, vendor] of [["codex", "codex"], ["opencode", "opencode"], ["gemini", "agy"], ["agy", "agy"]]) {
    const r = await call(server, "open_session", { dir: APP, agent, prompt: "work" });
    assert.equal(r.result.isError, false, said(r));
    assert.deepEqual(s.calls.at(-1).args, ["spawn", APP, "--agent", vendor, "--prompt", "work"]);
  }
  assert.match(said(await call(server, "open_session", { dir: APP, agent: "opencode", prompt: "work" })), /The session is opencode:ses_om1/);
});

test("open_session refuses codex with no task, an account for codex, and an unknown agent", async () => {
  const s = stub();
  const server = mcp.createServer({ name: "phone", run: s.run });
  assert.match(said(await call(server, "open_session", { dir: APP, agent: "codex" })), /only after its first turn/);
  assert.match(said(await call(server, "open_session", { dir: APP, agent: "codex", prompt: "x", account: "work" })), /for claude only/);
  assert.match(said(await call(server, "open_session", { dir: APP, agent: "cursor", prompt: "x" })), /is not one/);
  assert.equal(s.calls.length, 0);
});

test("close_session takes the tmux name of a session that discovery did not find yet", async () => {
  const state = path.join(process.env.OPENMSG_HOME, "spawned.json");
  fs.writeFileSync(state, JSON.stringify({ "om-web-app-77aa": { pid: process.pid, vendor: "codex", dir: APP, account: "default", startedAt: new Date().toISOString(), address: null, session: null } }));
  const s = stub((args) => ({ code: 0, stdout: `closed ${args[1]}, and its tmux session`, stderr: "" }));
  const server = mcp.createServer({ name: "phone", run: s.run });
  const r = await call(server, "close_session", { agent: "om-web-app-77aa" });
  assert.equal(r.result.isError, false, said(r));
  assert.deepEqual(s.calls[0].args, ["close", "om-web-app-77aa"]);
  fs.rmSync(state);
});

test("a send to the same server still works next to the new tools", async () => {
  const s = stub(() => ({ code: 0, stdout: "sent", stderr: "" }));
  const server = mcp.createServer({ name: "phone", run: s.run });
  const r = await call(server, "send_message", { to: "claude:web-app-1a", text: "hello" });
  assert.equal(r.result.isError, false);
  assert.deepEqual(s.calls[0].args, ["send", "claude:web-app-1a", "hello"]);
});

// The real command line, in the home of the test.
function cli(args, env = {}) {
  const clean = { ...process.env };
  for (const k of ["CLAUDECODE", "CLAUDE_CODE_MESSAGING_SOCKET", "CODEX_THREAD_ID", "OPENCODE_SESSION_ID", "OPENMSG_SELF"]) delete clean[k];
  return spawnSync(process.execPath, [CLI, ...args], { env: { ...clean, ...env }, encoding: "utf8" });
}

test("only the owner gives the permission: mcp add --spawn refuses inside a session of an agent", () => {
  const inside = cli(["mcp", "add", "other", "--spawn", DEV], { OPENMSG_SELF: "claude:x" });
  assert.notEqual(inside.status, 0);
  assert.match(inside.stderr, /only your user/);
  assert.equal(mcpagents.get("other"), null);
  const owner = cli(["mcp", "add", "other", "--spawn", DEV]);
  assert.equal(owner.status, 0, owner.stderr);
  assert.deepEqual(mcpagents.get("other").spawn, [DEV]);
  const off = cli(["mcp", "add", "other", "--no-spawn"]);
  assert.equal(off.status, 0, off.stderr);
  assert.equal(mcpagents.get("other").spawn, undefined);
});

test("spawn refuses a first task from a chat without the mark of the owner, before it opens anything", () => {
  const r = cli(["spawn", APP, "--prompt", "do the work"], { OPENMSG_SELF: "mcp:plain" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /does not speak for your user/);
  assert.equal(fs.existsSync(path.join(process.env.OPENMSG_HOME, "spawned.json")), false);
});
