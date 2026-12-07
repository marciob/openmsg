// Tests for the search of one vendor. An address with a vendor, such as
// "webhook:bot", searches only that vendor. The search of Codex, OpenCode,
// and agy runs lsof, and that address does not need it.
// Run: node --test
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "openmsg-disc-"));
process.env.HOME = ROOT;
process.env.OPENMSG_HOME = path.join(ROOT, ".openmsg");
process.env.OPENMSG_AGY_DIR = path.join(ROOT, ".gemini", "antigravity-cli");
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const registry = await import("../src/registry.mjs");
const webhooks = await import("../src/webhooks.mjs");
const selfregistry = await import("../src/selfregistry.mjs");

webhooks.add("bot", "http://127.0.0.1:9/");
// A Cursor session has no push entry point. Its hook reports it.
selfregistry.register({ vendor: "cursor", id: "c-1234", name: "web-1234", cwd: ROOT });

test("an address of a webhook agent starts no program", async () => {
  const before = registry.programs.count;
  const agent = await registry.findAgent("webhook:bot");
  assert.equal(agent.vendor, "webhook");
  assert.equal(agent.name, "bot");
  assert.equal(registry.programs.count, before);
});

test("an agent that its hook reported is still found by its vendor", async () => {
  const before = registry.programs.count;
  const agent = await registry.findAgent("cursor:web-1234");
  assert.equal(agent.id, "c-1234");
  assert.equal(registry.programs.count, before);
});

test("the search of one vendor gives the same rows as the search of all", async () => {
  const all = await registry.allAgents();
  for (const vendor of ["webhook", "cursor", "mcp"]) {
    const one = await registry.allAgents({ vendor });
    assert.deepEqual(one, all.filter((a) => a.vendor === vendor));
  }
});

test("a name with no vendor still searches every vendor", async () => {
  const agent = await registry.findAgent("bot");
  assert.equal(agent.vendor, "webhook");
});
