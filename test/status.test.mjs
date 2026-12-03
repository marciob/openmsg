// Tests for `openmsg status`: the state of a session, read from its files,
// with no message to the session. The live measure is in
// bench/status-latency.mjs, because it needs a real Claude Code session.
// Run: node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "openmsg-st-"));
process.env.OPENMSG_HOME = HOME;

const status = await import("../src/status.mjs");
const asks = await import("../src/asks.mjs");
const notes = await import("../src/notes.mjs");
const mcp = await import("../src/mcp.mjs");
const mcpagents = await import("../src/mcpagents.mjs");

const T0 = Date.parse("2026-11-28T22:17:15.775Z");
const iso = (s) => new Date(T0 + s * 1000).toISOString();
const ESC = "\u001b";
const queued = (id, from = "mcp:chatgpt") => `${ESC}[90mFrom: ${from}${ESC}[39m\n${ESC}[90mId:   ${id}${ESC}[39m\nStatus rápido: o que está fazendo agora?`;

// The shape of the transcript of claude:workflow-control-e2 on 2026-11-28: a
// tool call that waits for minutes, and a status question in the queue.
function transcript() {
  const rows = [
    { type: "user", timestamp: iso(-60), message: { role: "user", content: "Ok, pode fazer tudo que for preciso." } },
    { type: "assistant", timestamp: iso(-30), message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls", description: "List the runner" } }] } },
    { type: "user", timestamp: iso(-29), message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
    {
      type: "assistant",
      timestamp: iso(-20),
      message: { content: [{ type: "tool_use", id: "t2", name: "TodoWrite", input: { todos: [{ content: "Install the runner", status: "completed" }, { content: "Run the real review", status: "in_progress" }, { content: "Write the docs", status: "pending" }] } }] },
    },
    { type: "user", timestamp: iso(-19), message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] } },
    { type: "assistant", timestamp: iso(-1), message: { content: [{ type: "text", text: "Waiting for the real review to finish before I write the docs." }] } },
    {
      type: "assistant",
      timestamp: iso(0),
      message: { content: [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "until grep -q done log; do sleep 5; done # TOKEN=s3cret", description: "Wait for the review job" } }] },
    },
    { type: "assistant", timestamp: iso(1), isSidechain: true, message: { content: [{ type: "text", text: "a subagent, not the main thread" }] } },
    { type: "queue-operation", operation: "enqueue", timestamp: iso(93), content: queued("54523bd4") },
    { type: "queue-operation", operation: "enqueue", timestamp: iso(94), content: "<task-notification>a background task</task-notification>" },
    { type: "queue-operation", operation: "enqueue", timestamp: iso(95), content: queued("aaaaaaaa", "claude:other-1") },
    { type: "queue-operation", operation: "remove", timestamp: iso(96), content: queued("aaaaaaaa", "claude:other-1") },
  ];
  const file = path.join(HOME, `t-${Math.random().toString(16).slice(2)}.jsonl`);
  // The window of a read can start in the middle of a line.
  fs.writeFileSync(file, `"partial line}\n` + rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

const AGENT = { vendor: "claude", id: "b7711899-396d-4c61-bc82-3d2d518a9855", name: "workflow-control-e2", pid: 4242, cwd: "/w", status: "busy", waitingFor: null, statusUpdatedAt: T0 - 60_000, title: "Workflow" };

test("a status names the tool call of now, its age, the last words, the task list, and the queue", () => {
  const s = status.claudeStatus(AGENT, { now: T0 + 120_000, transcript: transcript() });
  assert.equal(s.live.state, "busy");
  assert.deepEqual(s.progress.tools.map((t) => [t.name, t.summary, t.since]), [["Bash", "Wait for the review job", T0]]);
  assert.equal(s.progress.texts.at(-1).text, "Waiting for the real review to finish before I write the docs.");
  assert.ok(!s.progress.texts.some((t) => /subagent/.test(t.text)), "a line of a subagent is not the main thread");
  assert.equal(s.progress.todos.items.find((t) => t.status === "in_progress").text, "Run the real review");
  assert.deepEqual(s.queue.map((q) => [q.from, q.id]), [["mcp:chatgpt", "54523bd4"], [null, null]]);
  assert.deepEqual(s.decisions, []);
  const text = status.render(s);
  assert.match(text, /works now, since 3 min ago/);
  assert.match(text, /tool call of now: Bash, "Wait for the review job", running for 2 min/);
  assert.match(text, /last words of the agent to its user, 2 min ago/);
  assert.match(text, /1 of 3 done, now: "Run the real review"/);
  assert.match(text, /Messages that wait for the agent: 2/);
  assert.match(text, /54523bd4 from mcp:chatgpt, 27 s ago/);
});

test("a status never shows the command of a tool call, because it can hold a secret", () => {
  const s = status.claudeStatus(AGENT, { now: T0 + 1000, transcript: transcript() });
  assert.doesNotMatch(JSON.stringify(s), /s3cret|until grep/);
  assert.equal(status.summarize("Bash", { command: "curl -H 'Authorization: x'" }), null);
  assert.equal(status.summarize("Read", { file_path: "/Users/m/.ssh/config" }), "config");
  assert.equal(status.summarize("WebFetch", { url: "https://example.com/a?token=1" }), "example.com");
});

test("a dialog on the screen of the session shows as a decision, from the record alone", () => {
  const waiting = { ...AGENT, status: "waiting", waitingFor: "dialog open", statusUpdatedAt: T0 + 5000 };
  const s = status.claudeStatus(waiting, { now: T0 + 65_000, transcript: transcript() });
  assert.deepEqual(s.decisions.map((d) => [d.kind, d.text, d.since]), [["dialog", "dialog open", T0 + 5000]]);
  assert.match(status.render(s), /waits for its user \(dialog open\), since 60 s ago/);
  // No transcript at all: the record still gives the decision.
  // A permission prompt names the tool call that waits for it.
  const prompt = status.claudeStatus({ ...waiting, waitingFor: "permission prompt" }, { now: T0 + 65_000, transcript: transcript() });
  assert.equal(prompt.decisions[0].text, 'permission prompt for Bash, "Wait for the review job"');
  const bare = status.claudeStatus(waiting, { now: T0 + 65_000, transcript: null });
  assert.equal(bare.decisions.length, 1);
  assert.equal(bare.progress.transcript, "none");
  assert.match(status.render(bare), /no transcript found/);
});

test("a question of AskUserQuestion that has no answer is a decision, with its options", () => {
  const file = transcript();
  const ask = {
    type: "assistant",
    timestamp: iso(130),
    message: { content: [{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: { questions: [{ question: "Give python3 Full Disk Access?", header: "FDA", options: [{ label: "Yes" }, { label: "Not now" }] }] } }] },
  };
  fs.appendFileSync(file, JSON.stringify(ask) + "\n");
  const s = status.claudeStatus(AGENT, { now: T0 + 140_000, transcript: file });
  const d = s.decisions.find((x) => x.kind === "question");
  assert.deepEqual([d.text, d.options, d.since], ["Give python3 Full Disk Access?", ["Yes", "Not now"], T0 + 130_000]);
  assert.ok(!s.progress.tools.some((t) => t.name === "AskUserQuestion"), "the question is a decision, not a tool call");
  // The record says "input needed" for the same question, and it shows one time.
  const waiting = status.claudeStatus({ ...AGENT, status: "waiting", waitingFor: "input needed", statusUpdatedAt: T0 + 130_000 }, { now: T0 + 140_000, transcript: file });
  assert.deepEqual(waiting.decisions.map((x) => x.kind), ["question"]);
  assert.match(status.render(s), /a question of the agent on its screen, 10 s ago: Give python3 Full Disk Access\?\. Options: Yes \/ Not now/);
  // The answer closes it.
  fs.appendFileSync(file, JSON.stringify({ type: "user", timestamp: iso(150), message: { content: [{ type: "tool_result", tool_use_id: "q1", content: "Yes" }] } }) + "\n");
  assert.equal(status.claudeStatus(AGENT, { now: T0 + 160_000, transcript: file }).decisions.length, 0);
});

test("a question of openmsg ask from this session is a decision, and one of another session is not", () => {
  const mine = asks.put({ from: { vendor: "claude", id: AGENT.id, name: AGENT.name }, question: "Grant Full Disk Access to python3?", now: T0 });
  asks.put({ from: { vendor: "claude", id: "other", name: "other-1" }, question: "Not this one", now: T0 });
  const s = status.claudeStatus(AGENT, { now: T0 + 30_000, transcript: null });
  assert.deepEqual(s.decisions.map((d) => [d.kind, d.id]), [["ask", mine.id]]);
  assert.match(status.render(s), new RegExp(`openmsg ask ${mine.id}, 30 s ago: Grant Full Disk Access`));
});

test("the note of the agent shows with its age", () => {
  notes.set(AGENT, "runs the taste review of Reading");
  // With no transcript, the note still shows.
  const s = status.claudeStatus(AGENT, { now: Date.now() + 5000, transcript: null });
  assert.equal(s.progress.note.text, "runs the taste review of Reading");
  const withFile = status.claudeStatus(AGENT, { now: Date.now() + 5000, transcript: transcript() });
  assert.equal(withFile.progress.note.text, "runs the taste review of Reading");
  assert.match(status.render(withFile), /note of the agent, 5 s ago: "runs the taste review of Reading"/);
});

test("session_status of the MCP server reads the state, and it sends nothing to the session", async () => {
  mcpagents.add("chat", { allow: ["claude:*", "mcp:chat"] });
  const ran = [];
  const state = status.claudeStatus(AGENT, { now: T0 + 120_000, transcript: transcript() });
  const server = mcp.createServer({ name: "chat", run: async (name, args) => (ran.push(args), { code: 0, stdout: JSON.stringify(state), stderr: "" }) });
  const call = (args) => server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "session_status", arguments: args } }).then((r) => r.result);
  const list = await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tool = list.result.tools.find((t) => t.name === "session_status");
  assert.equal(tool.annotations.readOnlyHint, true, "a client asks its user for no approval of a read");
  const got = (await call({ agent: "claude:workflow-control-e2" })).content[0].text;
  assert.ok(got.startsWith(status.NOTICE), "the text starts with the notice that it is data");
  assert.match(got, /works now/);
  assert.deepEqual(ran, [["status", "claude:workflow-control-e2", "--json"]], "the one command is a read: no send");
  // mcp:chatgpt is not an address of this agent, so the queue does not name it.
  assert.doesNotMatch(got, /mcp:chatgpt|54523bd4/);
  assert.match(got, /from another agent/);
  const refused = await call({ agent: "codex:x" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /cannot read codex:x/);
  assert.equal((await call({ agent: "claude:w@alice" })).isError, true, "an agent of another person is not on this machine");
  assert.equal(ran.length, 1);
  const send = list.result.tools.find((t) => t.name === "send_message");
  assert.match(send.description, /Call session_status for that/);
});

// The faults that a review by agy:openmsg-e983 found on 2026-11-29.
const row = (o) => JSON.stringify(o);
const file = (rows) => {
  const f = path.join(HOME, `r-${Math.random().toString(16).slice(2)}.jsonl`);
  fs.writeFileSync(f, rows.map(row).join("\n") + "\n");
  return f;
};
const use = (uuid, parentUuid, s, id, name = "Bash", input = { description: id }) => ({ type: "assistant", uuid, parentUuid, timestamp: iso(s), message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (uuid, parentUuid, s, id) => ({ type: "user", uuid, parentUuid, timestamp: iso(s), message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

test("a tool call on a branch that a rewind left does not show, and a compaction keeps the branch", () => {
  const f = file([
    { type: "user", uuid: "u1", parentUuid: null, timestamp: iso(0), message: { content: "go" } },
    use("a1", "u1", 1, "old"), // the user rewound here, and this call never got a result
    use("a2", "u1", 2, "new-1"),
    result("r2", "a2", 3, "new-1"),
    { type: "system", subtype: "compact_boundary", uuid: "c1", parentUuid: null, logicalParentUuid: "r2", timestamp: iso(4) },
    use("a3", "c1", 5, "now"),
  ]);
  const s = status.claudeStatus({ ...AGENT, startedAt: T0 - 1000 }, { now: T0 + 10_000, transcript: f });
  assert.deepEqual(s.progress.tools.map((t) => t.summary), ["now"]);
});

test("with tool calls in parallel, a result on a side branch still closes its call", () => {
  const f = file([
    use("a1", null, 0, "first"),
    use("a2", "a1", 0, "second"),
    result("r1", "a1", 1, "first"),
    result("r2", "a2", 2, "second"),
    use("a3", "r2", 3, "third"),
  ]);
  const s = status.claudeStatus(AGENT, { now: T0 + 5000, transcript: f });
  assert.deepEqual(s.progress.tools.map((t) => t.summary), ["third"]);
});

test("an entry of an earlier run of the transcript, before --resume, is not the state of now", () => {
  const f = file([
    use("a1", null, 0, "before the stop"),
    { type: "queue-operation", operation: "enqueue", timestamp: iso(1), content: queued("11111111") },
    { type: "queue-operation", operation: "enqueue", timestamp: iso(100), content: queued("22222222") },
    { type: "assistant", uuid: "a2", parentUuid: "a1", timestamp: iso(101), message: { content: [{ type: "text", text: "back" }] } },
  ]);
  const s = status.claudeStatus({ ...AGENT, startedAt: T0 + 50_000 }, { now: T0 + 110_000, transcript: f });
  assert.deepEqual(s.progress.tools, []);
  assert.deepEqual(s.queue.map((q) => q.id), ["22222222"], "a dequeue of now does not take an item of the earlier run");
});

test("an idle session shows no tool call, no question, and no queue", () => {
  const s = status.claudeStatus({ ...AGENT, status: "idle" }, { now: T0 + 120_000, transcript: transcript() });
  assert.deepEqual([s.progress.tools, s.queue], [[], []]);
  // A question of openmsg ask stays, because it waits for the owner, not for the session.
  assert.deepEqual(s.decisions.map((d) => d.kind), ["ask"]);
});

test("a message that comes in is not a step of the agent", () => {
  const f = file([use("a1", null, 0, "wait"), { type: "queue-operation", operation: "enqueue", timestamp: iso(1200), content: queued("33333333") }]);
  const s = status.claudeStatus(AGENT, { now: T0 + 1201_000, transcript: f });
  assert.equal(s.progress.lastStepAt, T0);
  assert.match(status.render(s), /last step in the transcript: 20 min ago/);
});

test("a permission prompt with two tool calls in parallel names both, because the record does not say which", () => {
  const f = file([use("a1", null, 0, "first"), use("a2", "a1", 0, "second")]);
  const s = status.claudeStatus({ ...AGENT, status: "waiting", waitingFor: "permission prompt", statusUpdatedAt: T0 }, { now: T0 + 1000, transcript: f });
  assert.equal(s.decisions[0].text, 'permission prompt for one of: Bash, "first"; Bash, "second"');
});

test("a string with the shape of a key does not leave the machine", () => {
  const key = "sk-ant-api03-" + "x".repeat(30);
  const f = file([{ type: "assistant", uuid: "a1", parentUuid: null, timestamp: iso(0), message: { content: [{ type: "text", text: `The key is ${key}, and the token ghp_${"a".repeat(36)}.` }] } }]);
  const s = status.claudeStatus(AGENT, { now: T0 + 1000, transcript: f });
  assert.doesNotMatch(JSON.stringify(s), /xxxxxxxx|aaaaaaaa/);
  assert.match(s.progress.texts[0].text, /The key is \[hidden\], and the token \[hidden\]\./);
});

test("a long transcript says that a tool call before the window does not show", () => {
  const big = file([{ type: "user", uuid: "u0", parentUuid: null, timestamp: iso(0), message: { content: "x".repeat(4096) } }]);
  const tail = status.readTail(big, 1024);
  assert.equal(tail.truncated, true);
  const s = status.claudeStatus(AGENT, { now: T0 + 1000, transcript: big });
  assert.equal(s.progress.transcript, "whole");
});
