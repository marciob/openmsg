// A file between two people through a relay of WebSocket on this machine:
// two homes that the test throws away, the real relay, the real gateway of
// Bob in its own process, and the real command line of Alice. Section 5.2 of
// the spec of 0.1.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const CLI = path.join(ROOT, "src/cli.mjs");
const ALICE = fs.mkdtempSync(path.join(os.tmpdir(), "openmsg-rfra-"));
const BOB = fs.mkdtempSync(path.join(os.tmpdir(), "openmsg-rfrb-"));
const RELAY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "openmsg-rfrr-"));
const STUB_OUT = path.join(BOB, "agent-read.jsonl");
process.env.OPENMSG_RELAY_HOME = RELAY_HOME;

const identity = await import("../src/identity.mjs");
const invite = await import("../src/invite.mjs");
const permissions = await import("../src/permissions.mjs");
const published = await import("../src/published.mjs");
const mcpagents = await import("../src/mcpagents.mjs");
const relay = await import("../src/relay.mjs");
const { register } = await import("../src/selfregistry.mjs");

function as(home, fn) {
  const before = process.env.OPENMSG_HOME;
  process.env.OPENMSG_HOME = home;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.OPENMSG_HOME;
    else process.env.OPENMSG_HOME = before;
  }
}

function png() {
  return import("node:zlib").then(({ deflateSync, crc32 }) => {
    const w = 48;
    const h = 32;
    const rows = [];
    for (let y = 0; y < h; y += 1) {
      rows.push(0);
      for (let x = 0; x < w; x += 1) rows.push(...(x < w / 2 ? [220, 30, 30] : [30, 60, 220]));
    }
    const chunk = (type, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const td = Buffer.concat([Buffer.from(type), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(td) >>> 0);
      return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr.set([8, 2, 0, 0, 0], 8);
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(Buffer.from(rows))),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  });
}
const IMAGE = await png();
const CLICK = "https://example.com/relay-click";

const alice = as(ALICE, () => identity.create({ label: "alice" }));
as(BOB, () => identity.create({ label: "bob" }));
const SESSION = { vendor: "cursor", id: "conv-bob-relayfiles", name: "viewer" };
as(BOB, () => register({ ...SESSION, cwd: "/work/relayfiles" }));

const running = await relay.serve({ port: 0, host: "127.0.0.1" });
const RELAY_URL = running.url;
let child = null;
after(async () => {
  child?.kill();
  await running.close();
  for (const d of [ALICE, BOB, RELAY_HOME]) fs.rmSync(d, { recursive: true, force: true });
});

// Neither person has a direct address: each message goes through the relay.
const offer = as(ALICE, () => invite.create({ label: "relayfiles" }));
const taken = as(BOB, () => invite.accept(offer.token, offer.fingerprint));
as(ALICE, () => invite.accept(taken.reply.token, taken.mine));
const PROJECT = offer.project.id;
as(BOB, () => published.publish(PROJECT, SESSION));
as(BOB, () => permissions.set(PROJECT, alice.ownerId, "accept"));
as(ALICE, () => mcpagents.add("chat", { allow: ["cursor:*@bob"], perMinute: 10 }));

function cli(args, home = ALICE, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { ...process.env, OPENMSG_HOME: home, ...env } }, (error, stdout, stderr) =>
      resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
    );
  });
}

const stubLines = () => {
  try {
    return fs.readFileSync(STUB_OUT, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

test("an image with an action URL goes from Alice to Bob through the relay, and lands in the store of Bob only", async () => {
  // The gateway of Bob, in its own process, on the relay.
  const script = path.join(BOB, "gateway.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
     const gateway = await import(${JSON.stringify(path.join(ROOT, "src/gateway.mjs"))});
     await gateway.joinRelay(process.env.RELAY_URL, {
       log: (line) => console.log("bob:", line),
       deliver: async (agent, message, { text }) => {
         fs.appendFileSync(process.env.STUB_OUT, JSON.stringify({ agent: agent.id, text, parts: message.parts }) + "\\n");
         return { delivered: true, transport: "stub" };
       },
     });
    `,
  );
  child = spawn(process.execPath, [script], { env: { ...process.env, OPENMSG_HOME: BOB, RELAY_URL, STUB_OUT }, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`bob did not start: ${out}`)), 10_000);
    child.stdout.on("data", (d) => {
      out += d;
      if (out.includes("connected as")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (d) => (out += d));
  });

  const used = await cli(["relay", "use", RELAY_URL]);
  assert.equal(used.code, 0, used.stderr);
  const file = path.join(ALICE, "shot.png");
  fs.writeFileSync(file, IMAGE);
  const out = await cli(["send", "cursor:viewer@bob", "an image through the relay", "--attach", file, "--name", "relay.png", "--action-url", CLICK], ALICE, { OPENMSG_SELF: "mcp:chat" });
  assert.equal(out.code, 0, out.stderr);
  for (let i = 0; i < 50 && stubLines().length === 0; i++) await new Promise((r) => setTimeout(r, 100));

  const got = stubLines();
  assert.equal(got.length, 1, "the agent of Bob read it one time");
  assert.match(got[0].text, /an image through the relay/);
  assert.match(got[0].text, /^Attachment 1: image\/png, \d+ (B|KB), relay\.png$/m);
  assert.match(got[0].text, /^  Opens on click: https:\/\/example\.com\/relay-click$/m);
  const part = got[0].parts.find((p) => p.kind === "file");
  assert.equal(part.metadata.actionUrl, CLICK);
  const sha = createHash("sha256").update(IMAGE).digest("hex");
  assert.equal(part.metadata.sha256, sha);
  // The file is in the store of Bob, with the bytes of Alice.
  const bobFile = fs.readdirSync(path.join(BOB, "files")).find((n) => n.startsWith(sha));
  assert.ok(bobFile);
  assert.equal(fs.readFileSync(path.join(BOB, "files", bobFile)).equals(IMAGE), true);
  assert.ok(part.file.uri.endsWith(bobFile));
  // Alice keeps no copy in her store, and the relay keeps neither the image nor the URL in clear.
  assert.equal(fs.existsSync(path.join(ALICE, "files")) ? fs.readdirSync(path.join(ALICE, "files")).length : 0, 0);
  const relayBytes = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : relayBytes.push(fs.readFileSync(path.join(d, e.name), "utf8"))));
  walk(RELAY_HOME);
  const all = relayBytes.join("\n");
  assert.ok(!all.includes("relay-click"), "the relay holds no action URL in clear");
  assert.ok(!all.includes(IMAGE.toString("base64").slice(0, 40)), "the relay holds no image in clear");
});
