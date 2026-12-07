// Tests for `openmsg inbox --wait <s> --reply-to <id>`: only the answer to that
// message ends the wait. Rule 5 of section 8 of the spec of 0.1.
// Run: node --test
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "openmsg-waitreply-"));
const OPENMSG_HOME = path.join(HOME, ".openmsg");
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const base = { ...process.env, HOME, OPENMSG_HOME };
for (const v of ["CLAUDE_CODE_MESSAGING_SOCKET", "CODEX_THREAD_ID", "ANTIGRAVITY_CONVERSATION_ID", "OPENCODE_SESSION_ID"]) delete base[v];
const as = (self) => ({ ...base, OPENMSG_SELF: `webhook:${self}` });
const cli = (self, ...args) => spawnSync("node", [CLI, ...args], { env: as(self), encoding: "utf8" });
const idOf = (out) => /\(([0-9a-f-]{36})\)\s*$/.exec(out.trim())[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Port 9 has no listener: each notice fails at once, and the mailbox keeps the message.
for (const name of ["lead", "worker"]) assert.equal(cli("lead", "webhook", "add", name, "http://127.0.0.1:9/").status, 0);

function waitFor(id, seconds) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn("node", [CLI, "inbox", "--wait", String(seconds), "--reply-to", id, "--json"], { env: as("lead") });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out, ms: Date.now() - started }));
  });
}

test("a message that is not the answer leaves the wait open, and the answer ends it", async () => {
  const question = idOf(cli("lead", "send", "webhook:worker", "is the deploy green?").stdout);
  const waiting = waitFor(question.slice(0, 8), 20);
  await sleep(1500);
  assert.equal(cli("worker", "send", "webhook:lead", "unrelated news").status, 0);
  await sleep(2500);
  const answeredAt = Date.now();
  assert.equal(cli("worker", "send", "webhook:lead", "yes, green", "--reply-to", question).status, 0);
  const { code, out } = await waiting;
  assert.equal(code, 0);
  // The wait did not end at the unrelated message, 2.5 seconds before the answer.
  assert.ok(Date.now() - answeredAt < 2500, "the wait ended soon after the answer");
  const texts = JSON.parse(out).messages.map((m) => m.parts[0].text);
  // Nothing is lost: the reader gives both messages.
  assert.deepEqual(texts.sort(), ["unrelated news", "yes, green"]);
});

test("an answer that arrived before the wait ends it at once", async () => {
  const question = idOf(cli("lead", "send", "webhook:worker", "second question").stdout);
  assert.equal(cli("worker", "send", "webhook:lead", "second answer", "--reply-to", question).status, 0);
  const { code, out, ms } = await waitFor(question, 20);
  assert.equal(code, 0);
  assert.ok(ms < 3000, `the wait took ${ms} ms`);
  assert.deepEqual(JSON.parse(out).messages.map((m) => m.parts[0].text), ["second answer"]);
});

test("--reply-to needs --wait and 8 characters of the id", () => {
  const without = cli("lead", "inbox", "--reply-to", "12345678");
  assert.equal(without.status, 1);
  assert.match(without.stderr, /goes with --wait/);
  const short = cli("lead", "inbox", "--wait", "1", "--reply-to", "123");
  assert.equal(short.status, 1);
  assert.match(short.stderr, /at least the first 8 characters/);
});
