// The gateway: the one process of an owner that the network reaches.
//
// It does three things:
//
// 1. It answers a signed request for routing data, and it names only the
//    sessions that the owner published.
// 2. It takes a sealed message, it opens it, and it applies the standing
//    permission of the sender.
// 3. It gives an accepted message to the local adapter of 0.1.
//
// A vendor socket, a vendor port, a vendor token, and a working directory stay
// on this machine. They never leave through this server.
//
// Version 0.2 phase 3 uses a direct port between two gateways. Phase 4 adds
// the relay, and then no laptop needs an open port.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { canonicalBytes } from "./canonical.mjs";
import * as identity from "./identity.mjs";
import * as directory from "./directory.mjs";
import * as permissions from "./permissions.mjs";
import * as published from "./published.mjs";
import * as places from "./places.mjs";
import * as projectbox from "./projectbox.mjs";
import * as inbound from "./inbound.mjs";
import * as remote from "./remote.mjs";
import * as files from "./files.mjs";
import * as voiceowners from "./voiceowners.mjs";
import * as mcpagents from "./mcpagents.mjs";
import { agentsOfVendor } from "./registry.mjs";
import { deliverLocal } from "./deliver.mjs";
import * as outbox from "./outbox.mjs";
import * as relaylink from "./relaylink.mjs";
import * as limits from "./limits.mjs";
import * as device from "./device.mjs";
import * as dirsync from "./dirsync.mjs";
import { settings, saveSettings, endpointFor, advertised } from "./settings.mjs";

export const PATHS = {
  message: "/openmsg/v2/message",
  routing: "/openmsg/v2/routing",
  receipt: "/openmsg/v2/receipt",
};
export const MAX_BODY = 768 * 1024;
// A signed request that is older than this window is refused, so a request
// that somebody records cannot work again later.
export const REQUEST_WINDOW_MS = 120_000;

// --- the address of this gateway -----------------------------------------

export { settings, saveSettings, endpointFor, advertised };

// --- signatures on a request and on an answer ------------------------------

// A machine with a delegation signs with its own key, and the delegation
// travels inside the signature. The reader verifies the machine and the
// owner, and it takes the owner key from its own directory.
function signObject(body) {
  const signer = device.signer({ project: body.project ?? null });
  const full = signer.delegation ? { ...body, delegation: signer.delegation } : body;
  return {
    ...full,
    signature: {
      alg: "Ed25519",
      by: signer.by,
      device: signer.device,
      value: signer.sign(canonicalBytes(full)).toString("base64url"),
    },
  };
}

function verifyObject(object, member) {
  return device.verifySignedObject(object, member, { project: object?.project ?? null }) === null;
}

// --- the server ------------------------------------------------------------

// The live sessions of one vendor, for a short time. Discovery asks the
// operating system for the open sockets of each process, and that work does
// not belong in every request.
const agentCache = new Map();
async function liveAgents(vendor, { maxAgeMs = 5000 } = {}) {
  const held = agentCache.get(vendor);
  if (held && Date.now() - held.at < maxAgeMs) return held.rows;
  const rows = await agentsOfVendor(vendor);
  agentCache.set(vendor, { at: Date.now(), rows });
  // The directory of each session stays on record, for the day that the
  // session ends and a message for it arrives.
  places.remember(rows);
  return rows;
}

// The vendors whose sessions an open project reaches. OPENMSG_OPEN_VENDORS
// holds another list, with a comma between the names. A webhook agent is not
// a session, so its owner publishes it by name.
function openVendors() {
  const named = process.env.OPENMSG_OPEN_VENDORS;
  return named ? named.split(",").map((v) => v.trim()).filter(Boolean) : ["claude", "codex", "opencode", "cursor", "gemini"];
}

// A row for a session that the owner did not name, in a project that takes
// every session. Its epoch is 1, because the session id names it, and a new
// session under the same name has another id.
function openRow(projectId, agent) {
  return {
    project: projectId,
    alias: published.aliasOf(agent),
    vendor: agent.vendor,
    name: agent.name ?? agent.id,
    session: agent.id,
    epoch: 1,
    open: true,
  };
}

// Every row of a project: the sessions that the owner named, and, in an open
// project, each other session that runs now. A background session, such as a
// program that uses the SDK, is not a session of a person, and it stays out.
async function rowsOf(projectId, { maxAgeMs = 5000 } = {}) {
  const rows = published.list(projectId);
  if (!published.isOpen(projectId)) return rows;
  const sessions = new Set(rows.map((r) => r.session));
  const aliases = new Set(rows.map((r) => r.alias));
  for (const vendor of openVendors()) {
    for (const agent of await liveAgents(vendor, { maxAgeMs })) {
      if (agent.vendor !== vendor || agent.background) continue;
      // A name that the owner published holds its session and its epoch.
      if (sessions.has(agent.id) || aliases.has(published.aliasOf(agent))) continue;
      sessions.add(agent.id);
      rows.push(openRow(projectId, agent));
    }
  }
  return rows;
}

// The row of one session. The envelope names the vendor of its target, so an
// open project asks one vendor, and not all of them.
async function rowOf(projectId, session, vendorHint = null) {
  const named = published.find(projectId, { session });
  if (named || !published.isOpen(projectId)) return named;
  const vendors = openVendors();
  for (const vendor of vendorHint && vendors.includes(vendorHint) ? [vendorHint] : vendors) {
    const agent = (await liveAgents(vendor, { maxAgeMs: 0 })).find((a) => a.vendor === vendor && a.id === session && !a.background);
    if (agent) return published.find(projectId, { alias: published.aliasOf(agent) }) ? null : openRow(projectId, agent);
  }
  return null;
}

// The places of a project: name -> directory. A place is the directory of a
// session that the project reaches. In an open project that is each session
// of an allowed vendor. In another project it is each session that the owner
// published by name.
function reached(projectId) {
  const named = new Set(published.list(projectId).map((r) => r.session));
  const open = published.isOpen(projectId);
  const vendors = openVendors();
  return (row) => named.has(row.id) || (open && vendors.includes(row.vendor));
}

function placesOf(projectId) {
  return places.dirs({ allow: reached(projectId) });
}

// The sessions of a directory that the project reaches and that run now, the
// most recent first.
async function sessionsIn(projectId, dir, { except = null, maxAgeMs = 5000 } = {}) {
  const rows = await rowsOf(projectId, { maxAgeMs });
  const out = [];
  for (const vendor of new Set(rows.map((r) => r.vendor))) {
    // rowsOf asked each vendor a moment ago, so this read costs nothing.
    for (const agent of await liveAgents(vendor)) {
      if (agent.id === except || agent.background) continue;
      if (!rows.some((r) => r.session === agent.id)) continue;
      if (projectbox.sessionIsIn(agent.cwd, dir)) out.push(agent);
    }
  }
  return out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

// The two descriptions of section 9.4 of the spec. Presence is for a person,
// and routing data is for a gateway. Neither one carries a working directory,
// a socket path, or a token.
export async function descriptions(projectId) {
  const rows = await rowsOf(projectId);
  const byVendor = new Map();
  for (const vendor of new Set(rows.map((r) => r.vendor))) byVendor.set(vendor, await liveAgents(vendor));
  const presence = [];
  const routing = [];
  const me = identity.load();
  for (const row of rows) {
    const agent = (byVendor.get(row.vendor) ?? []).find((a) => a.id === row.session);
    presence.push({ alias: `${row.alias}@${me.label}`, vendor: row.vendor, status: agent?.status ?? "gone" });
    routing.push({
      alias: row.alias,
      vendor: row.vendor,
      name: row.name,
      owner: me.ownerId,
      project: projectId,
      session: row.session,
      epoch: row.epoch,
      live: Boolean(agent),
    });
  }
  // A session that ended stays in the answer while this machine knows its
  // directory. A sender that still holds its name can write to it, and the
  // message goes to that directory.
  const aliases = new Set(routing.map((r) => r.alias));
  const sessions = new Set(routing.map((r) => r.session));
  for (const seen of places.sessions({ allow: reached(projectId) })) {
    const alias = published.aliasOf(seen);
    if (sessions.has(seen.id) || aliases.has(alias) || !fs.existsSync(seen.dir)) continue;
    aliases.add(alias);
    presence.push({ alias: `${alias}@${me.label}`, vendor: seen.vendor, status: "ended" });
    routing.push({ alias, vendor: seen.vendor, name: seen.name, owner: me.ownerId, project: projectId, session: seen.id, epoch: 1, live: false });
  }
  // A place is a row too. Its session id names the place, and no session.
  for (const [name, dir] of placesOf(projectId)) {
    const live = (await sessionsIn(projectId, dir)).length > 0;
    presence.push({ alias: `project:${name}@${me.label}`, vendor: "project", status: live ? "live" : "waits" });
    routing.push({
      alias: `project:${name}`,
      vendor: "project",
      name,
      owner: me.ownerId,
      project: projectId,
      session: `${places.PLACE}${name}`,
      epoch: 1,
      live,
    });
  }
  return { presence, routing };
}

async function handleRouting(request) {
  const projectId = request?.project;
  if (!projectId) return { code: 400, body: { error: "the request names no project" } };
  const member = directory.member(projectId, request?.owner);
  if (!member) return { code: 403, body: { error: "you are not a member of this project here" } };
  if (!verifyObject(request, member)) return { code: 403, body: { error: "the signature does not match" } };
  const age = Math.abs(Date.now() - Date.parse(request.at ?? 0));
  if (!(age < REQUEST_WINDOW_MS)) return { code: 403, body: { error: "the request is too old" } };
  const me = identity.load();
  const { presence, routing } = await descriptions(projectId);
  return {
    code: 200,
    body: signObject({
      kind: "routing",
      version: 2,
      owner: me.ownerId,
      label: me.label,
      project: projectId,
      at: new Date().toISOString(),
      endpoint: advertised(),
      presence,
      routing,
      // The files that this machine takes. Section 5.2 of the spec of 0.1.
      files: remote.filesOffer(),
    }),
  };
}

// The whole path of an inbound message: open it, apply the permission, and
// give it to the adapter. Every step writes the state to the durable store.
// One message id at a time. The same message can arrive two times in the
// same moment, over two connections or two routes. The second arrival waits
// for the first, and then the store says that it is a duplicate. Without this
// order, both pass the check of the store, and the agent wakes two times.
const arriving = new Map();
export function receive(wire, options = {}) {
  const id = wire?.messageId;
  if (typeof id !== "string") return receiveOne(wire, options);
  const before = arriving.get(id) ?? Promise.resolve();
  const run = before.catch(() => {}).then(() => receiveOne(wire, options));
  arriving.set(id, run);
  const clear = () => {
    if (arriving.get(id) === run) arriving.delete(id);
  };
  run.then(clear, clear);
  return run;
}

async function receiveOne(wire, { deliver = deliverLocal, now = Date.now(), log = () => {}, via = "http" } = {}) {
  // The files of a held message that no longer waits go first, before any
  // limit, so a full queue does not keep them.
  dropStaleHeldFiles(now);
  let opened;
  try {
    opened = remote.open(wire, { now });
  } catch (e) {
    const reason = e.reason ?? "bad-shape";
    // A refused message gets a record of its own. The id that it claims is
    // not verified, so it must not touch the record of a real message.
    inbound.put({
      messageId: `refused-${randomUUID()}`,
      claimedId: typeof wire?.messageId === "string" ? wire.messageId.slice(0, 80) : null,
      status: reason === "expired" ? "expired" : "refused",
      reason,
      detail: e.message,
      from: wire?.from?.owner ?? null,
      project: wire?.project?.id ?? null,
    });
    log(`refused ${wire?.messageId ?? "a message"}: ${reason}`);
    return { status: "refused", reason, detail: e.message, messageId: wire?.messageId ?? null };
  }

  // The bytes of the files stay in memory. They reach the disk only after
  // the checks of duplicate, limit, and permission. Rule 4 of section 5.2.
  const { message, verified, files: fileBytes = [] } = opened;
  const record = {
    messageId: message.messageId,
    contextId: message.contextId,
    project: verified.project,
    from: { owner: verified.owner, label: verified.label, fingerprint: verified.fingerprint, alias: message.openmsg.hops.at(-1) },
    target: { session: message.openmsg.target.session, epoch: message.openmsg.target.epoch },
    expiresAt: message.openmsg.expiresAt,
    digest: opened.digest ?? remote.digestOf(message),
    via,
    message,
    verified,
  };

  const before = inbound.find(message.messageId);
  if (before && before.from?.owner === verified.owner) {
    // Two messages with one id and one sender, and different content. The
    // receiver keeps the first record, and it refuses the new arrival. A
    // receiver never rewrites the history of a delivery that happened.
    if (before.digest && before.digest !== record.digest) {
      inbound.put({ ...before, status: before.status, reason: "conflict", conflictAt: new Date(now).toISOString() });
      log(`conflict ${message.messageId} from ${verified.owner}: another content under one id`);
      return { status: "refused", reason: "conflict", messageId: message.messageId };
    }
    // A retry carries the same message id and the same content. A message that
    // already reached the agent, or that already waits for the owner, does not
    // arrive a second time. A message that a rule stopped can arrive again,
    // because the reason can pass: a session that ran again, for one.
    // "queued" is not a settled state. The receiver wrote that row before it
    // gave the message to the adapter, and a stop in that moment leaves a
    // doubt. A second copy therefore goes to the agent again: a message that
    // arrives twice is better than a message that nobody sees, and rule 8.7
    // of the spec says that the agent must expect a repeat.
    const settled = ["adapter-accepted", "agent-acknowledged", "replied", "held"];
    if (settled.includes(before.status)) {
      inbound.put({ ...before, status: before.status, reason: "duplicate" });
      log(`duplicate ${message.messageId} from ${verified.owner}: it is already "${before.status}"`);
      return { status: before.status, reason: "duplicate", messageId: message.messageId };
    }
  }

  // The limits of the receiver, and not of the sender.
  const stopped = limits.check(inbound.list(), {
    owner: verified.owner,
    project: verified.project,
    session: record.target.session,
    now,
  });
  if (stopped?.action === "refuse") {
    inbound.put({ ...record, status: "refused", reason: stopped.reason, detail: stopped.detail });
    log(`refused ${message.messageId}: ${stopped.detail}`);
    return { status: "refused", reason: stopped.reason, detail: stopped.detail, messageId: message.messageId };
  }
  if (stopped?.action === "hold") {
    inbound.put({ ...record, status: "held", reason: stopped.reason, detail: stopped.detail });
    if (fileBytes.length) files.holdPut(record.messageId, fileBytes);
    log(`held ${message.messageId}: ${stopped.detail}`);
    return { status: "held", reason: stopped.reason, detail: stopped.detail, messageId: message.messageId };
  }

  const standing = permissions.of(verified.project, verified.owner);
  if (standing === "refuse") {
    inbound.put({ ...record, status: "refused", reason: "permission-refuse" });
    log(`refused ${message.messageId} from ${verified.owner}: the owner refuses this sender`);
    return { status: "refused", reason: "permission-refuse", messageId: message.messageId };
  }
  if (standing !== "accept") {
    // The message stays outside the context of the model. No model reads it,
    // and no model writes a summary of it. Its files wait apart from the store.
    inbound.put({ ...record, status: "held", reason: "permission-hold" });
    if (fileBytes.length) files.holdPut(record.messageId, fileBytes);
    log(`held ${message.messageId} from ${verified.label} (${verified.owner}). Run: openmsg held`);
    return { status: "held", reason: "permission-hold", messageId: message.messageId };
  }

  // The message is on the disk before the adapter sees it. The reason says
  // which moment this row belongs to.
  inbound.put({ ...record, status: "queued", reason: "delivering", deliveryStartedAt: new Date(now).toISOString() });
  return release(record, { deliver, now, log, files: fileBytes });
}

// The last step. The gateway checks the rules again here, because a queue and
// a held message both delay a message after the first check.
export async function release(record, { deliver = deliverLocal, now = Date.now(), log = () => {}, files: given = null } = {}) {
  const stop = (reason, detail) => {
    // A message that stops here gives no file to the store, and the files of
    // a held message go.
    files.holdDrop(record.messageId);
    inbound.put({ ...record, status: reason === "expired" ? "expired" : "refused", reason, detail });
    log(`refused ${record.messageId}: ${detail ?? reason}`);
    return { status: reason === "expired" ? "expired" : "refused", reason, detail, messageId: record.messageId };
  };
  if (directory.isRevoked(record.project, record.from.owner)) {
    return stop("revoked-sender", `the team revoked ${record.from.owner}`);
  }
  if (!(Date.parse(record.expiresAt) > now)) return stop("expired", `the deadline passed at ${record.expiresAt}`);

  // A target can name a directory. A session there takes the message.
  if (places.isPlace(record.target.session)) {
    const name = places.nameOfPlace(record.target.session);
    const dir = placesOf(record.project).get(name);
    if (!dir) return stop("not-published", `no directory with the name ${name} is published in this project`);
    return releaseToPlace(record, { dir, deliver, log, stop, given });
  }

  const mine = await rowOf(record.project, record.target.session, record.message?.openmsg?.to?.vendor ?? null);
  if (!mine) {
    // A session of an open project that ended has no row. Its directory is
    // on record, and the message goes there.
    const ended = endedSession(record);
    if (ended) return releaseToPlace(record, { dir: ended.dir, wasFor: ended, deliver, log, stop, given });
    return stop("not-published", "that session is not published in this project");
  }
  if (record.target.epoch !== mine.epoch) {
    return stop("old-epoch", `the message names epoch ${record.target.epoch}, and the session runs epoch ${mine.epoch}`);
  }
  const agent = (await liveAgents(mine.vendor, { maxAgeMs: 0 })).find((a) => a.id === record.target.session);
  if (!agent) {
    const ended = endedSession(record, mine);
    if (ended) return releaseToPlace(record, { dir: ended.dir, wasFor: ended, deliver, log, stop, given });
    return stop("session-gone", "that session does not run now");
  }

  // Every rule passed. The files go into the store now, just before the agent.
  const placedFiles = placeFiles(record, given);
  if (placedFiles) return stop("bad-file", placedFiles);
  let result;
  try {
    result = await deliver(agent, record.message, { text: remote.render(record), parts: remote.layoutOf(record) });
  } catch (e) {
    return stop("adapter-failed", e.message);
  }
  // "adapter-accepted" says that the adapter took the message. Whether the
  // model read it is a separate event, and phase 5 adds it.
  const status = result.delivered ? "adapter-accepted" : "queued";
  recordVoice(record, agent);
  inbound.put({ ...record, status, transport: result.transport });
  log(`${status} ${record.messageId} from ${record.from.label} to ${agent.vendor}:${agent.name}`);
  return { status, messageId: record.messageId, transport: result.transport };
}

export function dropStaleHeldFiles(now = Date.now()) {
  try {
    const waiting = new Set(
      inbound.list({ status: "held" }).filter((r) => Date.parse(r.expiresAt) > now).map((r) => r.messageId),
    );
    return files.pruneHeld((id) => waiting.has(id), now);
  } catch {
    return 0;
  }
}

// The files of a message go into the store, from memory or from the files of
// a held message. It changes record.message, and it gives null, or the reason
// of a failure.
function placeFiles(record, given) {
  const pending = record.message.parts.some((p) => p.kind === "file" && !p.file?.uri);
  if (!pending) return null;
  try {
    record.message = remote.withFiles(record.message, given ?? files.holdTake(record.messageId));
  } catch (e) {
    return e.message;
  }
  files.holdDrop(record.messageId);
  return null;
}

// A message from an identity that speaks for the owner goes to the log that
// the owner reads, as a message from a chat of the owner does.
function recordVoice(record, agent) {
  const owner = record.verified?.owner ?? record.from?.owner;
  if (!voiceowners.speaksForOwner(owner)) return;
  const o = record.message.openmsg;
  mcpagents.recordVoice({
    from: `${o.from.vendor}:${o.from.name ?? o.from.id}@${record.verified?.label ?? record.from?.label}`,
    to: `${agent.vendor}:${agent.name}`,
    messageId: record.messageId,
    text: record.message.parts.filter((p) => p.kind === "text").map((p) => p.text).join("\n"),
    files: record.message.parts.filter((p) => p.kind === "file"),
  });
}

// The session that a message names, when that session ended and this machine
// still knows its directory. `row` is the published row of that session. With
// no row, the project must be open, and the vendor must be one that an open
// project reaches.
function endedSession(record, row = null) {
  const seen = places.ofSession(record.target.session);
  if (!seen || !fs.existsSync(seen.dir)) return null;
  if (!row && !(published.isOpen(record.project) && openVendors().includes(seen.vendor))) return null;
  return { alias: row?.alias ?? published.aliasOf(seen), vendor: seen.vendor, session: seen.id, dir: seen.dir };
}

// The message goes to a directory. A session that runs there takes it now.
// With no session there, it waits in the box of the directory, and the hook
// of the next session there gives it to that session.
async function releaseToPlace(record, { dir, wasFor = null, deliver, log, stop, given = null }) {
  // Every rule passed: the message goes to this directory, now or later.
  const placedFiles = placeFiles(record, given);
  if (placedFiles) return stop("bad-file", placedFiles);
  const placed = {
    place: places.nameOf(dir),
    wasFor: wasFor ? { alias: wasFor.alias, vendor: wasFor.vendor, session: wasFor.session } : null,
  };
  const view = { ...record, placed };
  const text = remote.render(view);
  // A session that ended a moment ago must not take the message, so the
  // gateway asks each vendor again here.
  const [agent] = await sessionsIn(record.project, dir, { except: wasFor?.session ?? null, maxAgeMs: 0 });
  if (!agent) {
    projectbox.put(dir, { ...record.message, rendered: text, placed: { ...placed, dir }, sender: record.from });
    inbound.put({ ...view, status: "queued", reason: "waits-for-a-session", transport: "project-box" });
    log(`queued ${record.messageId} from ${record.from.label} in ${dir}: no session runs there`);
    return { status: "queued", reason: "waits-for-a-session", messageId: record.messageId, transport: "project-box" };
  }
  let result;
  try {
    result = await deliver(agent, record.message, { text, parts: remote.layoutOf(view) });
  } catch (e) {
    return stop("adapter-failed", e.message);
  }
  const status = result.delivered ? "adapter-accepted" : "queued";
  recordVoice(record, agent);
  inbound.put({ ...view, status, transport: result.transport, deliveredTo: agent.id });
  log(`${status} ${record.messageId} from ${record.from.label} to ${agent.vendor}:${agent.name}, in ${placed.place}`);
  return { status, messageId: record.messageId, transport: result.transport };
}

// A hook gave a message of the box to a session, and it wrote that state with
// no word to the sender, because a hook must be fast. The gateway tells the
// sender here.
export async function reportPending({ log = () => {} } = {}) {
  for (const row of inbound.list().filter((r) => r.unreported)) {
    const told = await reportState(row, row.status).catch((e) => ({ sent: false, why: e.message }));
    if (!told.sent) continue;
    inbound.setStatus(row.messageId, row.status, { unreported: false });
    log(`${row.from.label} knows that ${row.messageId} is ${row.status}`);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("the body is too big"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function serve({ port = 0, host = "127.0.0.1", deliver = deliverLocal, log = () => {} } = {}) {
  const server = http.createServer(async (req, res) => {
    const send = (code, body) => {
      const text = JSON.stringify(body);
      res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    try {
      if (req.method !== "POST" || !Object.values(PATHS).includes(req.url)) {
        send(404, { error: "no such path" });
        return;
      }
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        send(400, { error: "the body is not JSON" });
        return;
      }
      if (req.url === PATHS.routing) {
        const answer = await handleRouting(body);
        send(answer.code, answer.body);
        return;
      }
      if (req.url === PATHS.receipt) {
        const answer = handleReceipt(body);
        send(answer.code, answer.body);
        return;
      }
      const out = await receive(body, { deliver, log, via: "http" });
      send(out.status === "refused" ? 403 : 200, out);
    } catch (e) {
      send(500, { error: e.message });
    }
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const real = server.address().port;
      resolve({
        server,
        port: real,
        url: endpointFor(host, real),
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

// A receipt says which state a message reached at the receiver. It carries a
// signature, so a sender knows that the owner of that key wrote it.
function handleReceipt(body) {
  const project = body?.project;
  const member = project ? directory.member(project, body?.owner) : null;
  if (!member) return { code: 403, body: { error: "you are not a member of this project here" } };
  if (!verifyObject(body, member)) return { code: 403, body: { error: "the signature does not match" } };
  if (!inbound.STATES.includes(body.status)) return { code: 400, body: { error: `unknown state "${body.status}"` } };
  const row = outbox.find(body.messageId);
  if (!row) return { code: 404, body: { error: "no such message in the outbox" } };
  if (row.to !== member.ownerId) return { code: 403, body: { error: "that message went to another owner" } };
  outbox.advance(body.messageId, body.status, { reason: body.reason ?? null });
  return { code: 200, body: { ok: true } };
}

// The receiver tells the sender which state the message reached. It uses the
// relay when the message came that way, and the direct address otherwise.
function signedReceipt(project, messageId, status, reason = null) {
  return signObject({
    kind: "receipt",
    version: 2,
    owner: identity.load().ownerId,
    project,
    messageId,
    status,
    reason,
    at: new Date().toISOString(),
  });
}

export async function reportState(record, status, { reason = null } = {}) {
  const member = directory.member(record.project, record.from.owner);
  if (!member) return { sent: false, why: "that sender is not a member any more" };
  const body = signedReceipt(record.project, record.messageId, status, reason);
  if (record.via === "relay") {
    const url = settings().relay;
    if (!url) return { sent: false, why: "this owner has no relay" };
    const link = await relaylink.open(url);
    link.ack(record.messageId, record.from.owner, status, reason, body);
    link.close();
    return { sent: true, how: "relay" };
  }
  if (!member.endpoint) return { sent: false, why: `no address for ${member.label}` };
  await postJson(`${member.endpoint}${PATHS.receipt}`, body, { timeoutMs: 10_000 });
  return { sent: true, how: "http" };
}

// --- the client side -------------------------------------------------------

export function routingRequest(projectId) {
  return signObject({
    kind: "routing-request",
    version: 2,
    owner: identity.load().ownerId,
    project: projectId,
    at: new Date().toISOString(),
    nonce: randomUUID(),
  });
}

// The request and the answer both carry a signature of an owner. The relay
// forwards them, and the relay cannot make one.
export function checkRoutingAnswer(answer, member, projectId) {
  if (!verifyObject(answer, member)) throw new Error(`the answer of ${member.ownerId} carries no valid signature`);
  if (answer.owner !== member.ownerId || answer.project !== projectId) {
    throw new Error("the answer names another owner or another project");
  }
  // Each row takes the encryption key of the machine that answered, because
  // a message for a session goes to the machine that holds that session,
  // and the machines of one owner hold different keys.
  const sealTo = answer.delegation?.keys?.encryption ?? null;
  // The files that the machine that answered takes, from its signed answer.
  // A machine of an earlier version says nothing, and takes text only.
  const offer = answer.files && typeof answer.files === "object" ? answer.files : null;
  // An offer counts only with known types and limits above zero.
  const types = offer && Array.isArray(offer.types) ? offer.types.map(String).filter((t) => files.TYPES[t]) : [];
  const filesOk =
    offer && types.length > 0 && Number.isInteger(offer.maxFiles) && offer.maxFiles > 0 && Number.isInteger(offer.maxTotalBytes) && offer.maxTotalBytes > 0
      ? { types, maxFiles: offer.maxFiles, maxTotalBytes: offer.maxTotalBytes }
      : null;
  return { ...answer, routing: (answer.routing ?? []).map((row) => ({ ...row, sealTo, files: filesOk })) };
}

export async function routingOf(member, projectId, { timeoutMs = 20_000 } = {}) {
  if (!member.endpoint) {
    throw new Error(`no endpoint for ${member.ownerId}. Run: openmsg dir endpoint ${member.ownerId} <url>`);
  }
  const answer = await postJson(`${member.endpoint}${PATHS.routing}`, routingRequest(projectId), { timeoutMs });
  const checked = checkRoutingAnswer(answer, member, projectId);
  directory.setRouting(projectId, member.ownerId, checked.routing);
  return checked;
}

// The same question, over the relay. Every machine of that person that is
// online answers, and the sessions of all of them go into one list.
export async function routingOverRelay(link, member, projectId) {
  const answers = await link.routing(member.ownerId, projectId, routingRequest(projectId));
  const rows = [];
  const faults = [];
  let first = null;
  for (const answer of answers) {
    if (answer.error) {
      faults.push(answer.error);
      continue;
    }
    if (answer.code && answer.code !== 200) {
      faults.push(answer.body?.error ?? `code ${answer.code}`);
      continue;
    }
    try {
      const checked = checkRoutingAnswer(answer.body ?? answer, member, projectId);
      first = first ?? checked;
      rows.push(...checked.routing);
    } catch (e) {
      faults.push(e.message);
    }
  }
  if (!first) {
    throw new Error(`${member.label ?? member.ownerId}: ${faults[0] ?? "no machine of that person answered"}`);
  }
  const unique = uniqueRows(rows);
  directory.setRouting(projectId, member.ownerId, unique);
  return { ...first, routing: unique };
}

// One machine can hold two connections to the relay, and then it answers two
// times. A row is one alias, one session, and one machine key.
export function uniqueRows(rows) {
  const seen = new Set();
  return rows.filter((row) => {
    const key = JSON.stringify([row.alias, row.session, row.epoch, row.sealTo ?? null]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// The directory of section 12.1: this owner publishes its own records, and it
// reads the records of the project. A record never adds a member, so an owner
// that nobody accepted waits in a list with its fingerprint.
export async function syncDirectory(link, { log = () => {}, projects = [] } = {}) {
  // A machine that holds no project yet still knows which projects its owner
  // allowed it to sign for, because the delegation names them.
  const held = device.exists() ? device.delegation() : null;
  const ids = new Set(directory.projects().map((p) => p.id));
  for (const id of Array.isArray(held?.projects) ? held.projects : []) ids.add(id);
  for (const id of projects) ids.add(id);
  const out = [];
  for (const entry of [...ids].map((id) => ({ id }))) {
    for (const record of dirsync.mine(entry.id)) {
      const answer = await link.publishRecord(record);
      if (answer.type !== "dir-stored") log(`the relay refused a ${record.kind} record: ${answer.reason}`);
    }
    const got = await link.fetchDirectory(entry.id);
    if (got.error) {
      log(`the directory of ${entry.id}: ${got.error}`);
      continue;
    }
    const applied = dirsync.apply(entry.id, got.records ?? []);
    for (const row of applied.added) log(`the directory gave ${row.label} (${row.owner}) in ${entry.id}`);
    for (const row of applied.updated) log(`${row.owner} answers at ${row.endpoint} now`);
    for (const row of applied.revoked) log(`${row.owner} revoked the machine ${row.device}`);
    for (const row of applied.permissions ?? []) log(`${row.owner} is "${row.value}" here, as you said on another machine`);
    for (const row of applied.pending) log(`${row.label} (${row.ownerId}) waits for you. Run: openmsg dir pending`);
    out.push({ project: entry.id, ...applied });
  }
  return out;
}

// The two answers of a connection that stopped. They say nothing about the
// message, so the message stays with the sender.
export const RELAY_GONE = ["the relay closed the connection", "the relay did not answer"];

// The messages that wait in the outbox of this machine, because the relay did
// not answer when the agent sent them. Each one goes to the relay now. A
// message that passed its deadline does not go.
let flushing = false;
export async function flushOutbox(link, { log = () => {}, now = Date.now() } = {}) {
  if (flushing) return { sent: 0 };
  flushing = true;
  let sent = 0;
  try {
    for (const row of outbox.list().filter((r) => r.pending && r.wire)) {
      if (!(Date.parse(row.wire.expiresAt) > now)) {
        outbox.setState(row.messageId, "expired", { pending: false, reason: "expired" });
        log(`${row.messageId} passed its deadline in the outbox`);
        continue;
      }
      const answer = await link.send(row.wire);
      if (answer.type === "stored") {
        outbox.setState(row.messageId, "queued", { pending: false });
        sent += 1;
        log(`sent ${row.messageId} to ${row.alias ?? row.to} from the outbox`);
      } else if (RELAY_GONE.includes(answer.reason)) {
        break;
      } else {
        outbox.setState(row.messageId, "refused", { pending: false, reason: answer.reason });
        log(`the relay refused ${row.messageId} from the outbox: ${answer.reason}`);
      }
    }
  } finally {
    flushing = false;
  }
  return { sent };
}

// How often a gateway looks at its outbox while the relay answers. An agent
// can fail to reach the relay while the connection of the gateway holds.
export const FLUSH_MS = 30_000;

// The gateway holds one connection to the relay of its team. The relay pushes
// a message into it, and the gateway answers with the state that the message
// reached here.
export async function joinRelay(url, { log = () => {}, deliver = deliverLocal, flushMs = FLUSH_MS } = {}) {
  // Every handler takes the link from its own call. The relay pushes the
  // waiting messages the moment the connection opens, before the caller of
  // keep() holds anything.
  const handlers = {
    onOpen: (link) => {
      log(`relay ${url}: connected as ${link.owner}, ${link.welcome?.waiting ?? 0} waiting`);
      // The directory travels on the same connection, at each start.
      syncDirectory(link, { log }).catch((e) => log(`the directory did not travel: ${e.message}`));
      flushOutbox(link, { log }).catch((e) => log(`the outbox did not go: ${e.message}`));
    },
    onClose: () => log(`relay ${url}: the connection closed`),
    onError: (e) => log(`relay ${url}: ${e.error}`),
    onDeliver: async ({ wire, from }, link) => {
      const out = await receive(wire, { deliver, log, via: "relay" });
      // A session that this machine does not hold is not an answer for the
      // whole owner. Another machine of this owner can hold it, so the
      // message stays at the relay, and no acknowledgement leaves here.
      //
      // A message that this machine cannot open belongs to the same group: a
      // message for another machine of this owner is sealed for the key of
      // that machine, and this one cannot read it.
      if (["not-published", "session-gone", "unseal-failed"].includes(out.reason)) {
        log(`${wire.messageId} stays at the relay: ${out.reason}`);
        return;
      }
      // The acknowledgement tells the relay to forget the message, and it
      // tells the sender what happened here. A refusal is an answer too, and
      // without it the message waits at the relay for ever.
      const project = typeof wire?.project?.id === "string" ? wire.project.id : null;
      const signed = project ? signedReceipt(project, wire.messageId, out.status, out.reason ?? null) : null;
      link.ack(wire.messageId, from, out.status, out.reason ?? null, signed);
    },
    onReceipt: ({ messageId, signed }, link) => {
      // Only a receipt that the receiver signed changes the outbox. The relay
      // or another member cannot write one. Rule 21 of section 4 of the spec
      // of 0.2.
      if (!signed || signed.messageId !== messageId) {
        log(`ignored a receipt for ${messageId}: it carries no signature of the receiver`);
        return;
      }
      // A receipt for a message that this machine did not send changes
      // nothing here, and it stays at the relay for the machine that sent it.
      const before = outbox.find(messageId);
      const checked = handleReceipt(signed);
      if (checked.code === 404) return;
      if (checked.code !== 200) {
        log(`ignored a receipt for ${messageId}: ${checked.body.error}`);
        return;
      }
      const row = outbox.find(messageId);
      if (row && row.state !== before?.state) log(`receipt ${messageId}: ${signed.status}${signed.reason ? ` (${signed.reason})` : ""}`);
      link?.takeReceipt?.(messageId, signed.status);
    },
    onRoutingRequest: async (frame, link) => {
      const answer = await handleRouting(frame.request ?? {});
      link.connection.send(
        JSON.stringify({ type: "routing-answer", to: frame.from, id: frame.id, code: answer.code, body: answer.body }),
      );
    },
  };
  const holder = await relaylink.keep(url, handlers);
  const timer = setInterval(() => {
    if (!holder.link || holder.link.closed) return;
    flushOutbox(holder.link, { log }).catch(() => {});
    reportPending({ log }).catch(() => {});
  }, flushMs);
  const stop = holder.stop.bind(holder);
  holder.stop = () => {
    clearInterval(timer);
    stop();
  };
  return holder;
}

export async function send(member, wire, { timeoutMs = 30_000 } = {}) {
  return postJson(`${member.endpoint}${PATHS.message}`, wire, { timeoutMs, allowError: true });
}

async function postJson(url, body, { timeoutMs = 5000, allowError = false } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`the gateway at ${url} did not answer: ${e.message}`);
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`the gateway at ${url} answered ${res.status} with text that is not JSON`);
  }
  if (!res.ok && !allowError) throw new Error(`the gateway at ${url} answered ${res.status}: ${data.error ?? text.slice(0, 200)}`);
  return data;
}
