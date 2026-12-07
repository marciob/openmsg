// Tests for `openmsg send --once <key>`: a second send with the same key
// delivers nothing. Section 8.1 of the spec of 0.1.
// Run: node --test
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "openmsg-once-"));
const OPENMSG_HOME = path.join(HOME, ".openmsg");
process.env.OPENMSG_HOME = OPENMSG_HOME;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const env = { ...process.env, HOME, OPENMSG_HOME, OPENMSG_SELF: "webhook:lead" };
for (const v of ["CLAUDE_CODE_MESSAGING_SOCKET", "CODEX_THREAD_ID", "ANTIGRAVITY_CONVERSATION_ID", "OPENCODE_SESSION_ID"]) delete env[v];
const cli = (...args) => spawnSync("node", [CLI, ...args], { env, encoding: "utf8" });

// Port 9 has no listener, so each notice fails at once. The message still
// goes to the mailbox, as for a webhook agent that sleeps.
assert.equal(cli("webhook", "add", "lead", "http://127.0.0.1:9/").status, 0);
assert.equal(cli("webhook", "add", "worker", "http://127.0.0.1:9/").status, 0);

const rows = () => {
  const file = path.join(OPENMSG_HOME, "inbox", "webhook%3Aworker.jsonl");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};

test("a second send with the same key delivers nothing", () => {
  const first = cli("send", "webhook:worker", "deploy a1b2c3", "--once", "deploy-a1b2c3");
  assert.equal(first.status, 0, first.stderr);
  const second = cli("send", "webhook:worker", "deploy a1b2c3", "--once", "deploy-a1b2c3");
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already sent to webhook:worker with --once deploy-a1b2c3/);
  const sent = rows().filter((r) => r.openmsg.once === "deploy-a1b2c3");
  assert.equal(sent.length, 1);
  assert.match(second.stdout, new RegExp(sent[0].messageId));
});

test("another key sends again", () => {
  const before = rows().length;
  assert.equal(cli("send", "webhook:worker", "deploy d4e5f6", "--once", "deploy-d4e5f6").status, 0);
  assert.equal(rows().length, before + 1);
});

test("of five sends at the same time with one key, one delivers", async () => {
  const runs = Array.from({ length: 5 }, () =>
    new Promise((resolve) => {
      const child = spawn("node", [CLI, "send", "webhook:worker", "race", "--once", "race-1"], { env });
      child.on("close", resolve);
    }),
  );
  const codes = await Promise.all(runs);
  assert.deepEqual(codes, [0, 0, 0, 0, 0]);
  assert.equal(rows().filter((r) => r.openmsg.once === "race-1").length, 1);
});

test("--once refuses a project address, which takes --key", () => {
  const r = cli("send", `project:${HOME}`, "hello", "--once", "k");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--once works for a session of this machine/);
});

test("a key that a failed send gave back can be taken again", async () => {
  const once = await import("../src/once.mjs");
  const from = { vendor: "webhook", id: "lead" };
  const to = { vendor: "webhook", id: "worker" };
  assert.equal(once.take(from, to, "retry-1", "m-1"), null);
  assert.equal(once.take(from, to, "retry-1", "m-2").messageId, "m-1");
  once.release(from, to, "retry-1");
  assert.equal(once.take(from, to, "retry-1", "m-3"), null);
});
