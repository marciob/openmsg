// The files of a message: images, PDFs, and audio. A file is one part of the
// envelope, an A2A FilePart. Section 5.1 of the spec of 0.1 holds the rules.
//
// A local file goes into the store of openmsg, as a copy with its hash as its
// name. A message never holds a path outside the store, so a message cannot
// point a reader to another file of the machine. A file can also be an https
// URL that the sender gives. openmsg never fetches such a URL.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import https from "node:https";
import dns from "node:dns";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGE_BYTES = 20 * 1024 * 1024;
export const MAX_URL = 2048;
// A file in the store that is older than this goes, at the next put.
export const KEEP_DAYS = 30;

// The types that openmsg carries, and the extension of each one. SVG and HTML
// are not here: each one can hold a script.
export const TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/webm": "webm",
};

// Other names that a sender can give for an allowed type.
const ALIASES = {
  "image/jpg": "image/jpeg",
  "audio/mp3": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/x-m4a": "audio/mp4",
  "audio/m4a": "audio/mp4",
};

export function normalType(value) {
  const t = String(value ?? "").trim().toLowerCase().split(";")[0].trim();
  return ALIASES[t] ?? t;
}

export function familyOf(mimeType) {
  const t = normalType(mimeType);
  if (t.startsWith("image/")) return "image";
  if (t.startsWith("audio/")) return "audio";
  if (t === "application/pdf") return "pdf";
  return "file";
}

function fail(text) {
  const e = new Error(text);
  e.code = "bad-attachment";
  return e;
}

// The type of the bytes, from their first bytes, or null. Each check reads
// more than a short prefix, because a prefix of three letters, such as "ID3",
// lets a text through, and one container can hold audio or video.
const MP4_AUDIO_BRANDS = new Set(["M4A ", "M4B ", "M4P ", "F4A ", "F4B "]);

function mpegFrame(b, at) {
  if (b.length < at + 4 || b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) return 0;
  const version = (b[at + 1] >> 3) & 3;
  const layer = (b[at + 1] >> 1) & 3;
  const rate = (b[at + 2] >> 4) & 15;
  const sample = (b[at + 2] >> 2) & 3;
  if (version === 1 || layer === 0 || rate === 0 || rate === 15 || sample === 3) return 0;
  const rates = { 3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
  const samples = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  // A frame length is known for layer III only. sniff() refuses another
  // layer.
  if (layer !== 1) return -1;
  const kbps = (version === 3 ? rates[3] : rates[2])[rate];
  const hz = samples[version][sample];
  const pad = (b[at + 2] >> 1) & 1;
  return Math.floor(((version === 3 ? 144 : 72) * kbps * 1000) / hz) + pad;
}

export function sniff(bytes) {
  const b = Buffer.from(bytes.subarray(0, 4096));
  const ascii = (from, to) => b.subarray(from, to).toString("latin1");
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && b[3] >= 0xc0 && b[3] !== 0xff) return "image/jpeg";
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP" && ["VP8 ", "VP8L", "VP8X"].includes(ascii(12, 16))) return "image/webp";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "audio/wav";
  if (ascii(0, 5) === "%PDF-") return "application/pdf";
  // Ogg can hold Theora video. The first page names the codec.
  if (ascii(0, 4) === "OggS") {
    const page = ascii(0, 128);
    return /OpusHead|\x01vorbis|\x7fFLAC|Speex   /.test(page) ? "audio/ogg" : null;
  }
  // EBML holds Matroska video too. The DocType must be "webm".
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return ascii(4, 64).includes("webm") ? "audio/webm" : null;
  }
  // ISO media holds video and HEIC too. Only an audio brand passes.
  if (ascii(4, 8) === "ftyp") return MP4_AUDIO_BRANDS.has(ascii(8, 12)) ? "audio/mp4" : null;
  // ID3v2: version 2 to 4, revision 0, and four sizes under 0x80.
  if (ascii(0, 3) === "ID3") {
    const ok = b.length >= 10 && b[3] >= 2 && b[3] <= 4 && b[4] === 0 && [6, 7, 8, 9].every((i) => b[i] < 0x80);
    return ok ? "audio/mpeg" : null;
  }
  // A raw MPEG stream: a valid header, and a second one where the first ends.
  // Only layer III is carried as raw frames, and the second frame must be
  // there.
  const first = mpegFrame(b, 0);
  if (first > 0 && b.length >= first + 4 && mpegFrame(b, first) > 0) return "audio/mpeg";
  return null;
}

// The type of a file that a sender gives. The bytes decide. A declared type
// must name the same type.
export function typeOf(bytes, declared = null) {
  const found = sniff(bytes);
  if (!found) {
    throw fail(`openmsg carries ${Object.keys(TYPES).join(", ")}. The bytes of this file are none of them`);
  }
  if (declared) {
    const want = normalType(declared);
    if (!TYPES[want]) throw fail(`openmsg does not carry the type ${String(declared).slice(0, 60)}. It carries ${Object.keys(TYPES).join(", ")}`);
    if (want !== found) throw fail(`the file is ${found}, and the sender said ${want}`);
  }
  return found;
}

// ---- URLs -----------------------------------------------------------------

const LOCAL_NAMES = /(^|\.)(localhost|local|internal|localdomain|arpa|lan|home|corp|intranet|onion)$/i;

function privateV4(a) {
  const [x, y] = a.split(".").map(Number);
  return (
    x === 0 || x === 10 || x === 127 ||
    (x === 100 && y >= 64 && y <= 127) ||
    (x === 169 && y === 254) ||
    (x === 172 && y >= 16 && y <= 31) ||
    (x === 192 && y === 168) ||
    x >= 224
  );
}

// The eight groups of an IPv6 address, as numbers, or null.
function groups6(a) {
  let t = a.toLowerCase();
  const v4 = t.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const [w, x, y, z] = v4[2].split(".").map(Number);
    t = `${v4[1]}${((w << 8) | x).toString(16)}:${((y << 8) | z).toString(16)}`;
  }
  const [head, tail] = t.includes("::") ? t.split("::") : [t, null];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === null ? 0 : 8 - left.length - right.length;
  const all = [...left, ...Array(fill).fill("0"), ...right].map((g) => parseInt(g, 16));
  return all.length === 8 && all.every((g) => g >= 0 && g <= 0xffff) ? all : null;
}

// Only a global unicast address (2000::/3) is public, and not each range in
// it: NAT64, Teredo, the documentation range, and 6to4. Each other address
// (loopback, IPv4-compatible, IPv4-mapped, unique local, link-local,
// site-local, multicast, discard) is not public.
function privateV6(a) {
  const g = groups6(a);
  if (!g) return true;
  if ((g[0] & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true;
  if (g[0] === 0x2002) return true;
  if (g[0] === 0x64 && g[1] === 0xff9b) return true;
  return false;
}

// An https URL that a sender gives, for a file or for a click. openmsg never
// fetches it. The check stops a URL that would make the receiving agent, or
// the app of its user, reach a service of its own machine or network.
export function checkUrl(value, what = "the URL") {
  const raw = String(value ?? "");
  if (!raw || raw.length > MAX_URL) throw fail(`${what} is empty or longer than ${MAX_URL} characters`);
  if (/[\u0000- \u007f-\u00a0\u00ad\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff\ufff9-\ufffb]/.test(raw)) {
    throw fail(`${what} has a space, a control character, or a character that a person cannot see`);
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw fail(`${what} is not a URL`);
  }
  if (u.protocol !== "https:") throw fail(`${what} must start with https://`);
  if (u.username || u.password) throw fail(`${what} holds a user name or a password`);
  // A name with a dot at the end is the same name.
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host || LOCAL_NAMES.test(host) || !host.includes(".") && net.isIP(host) === 0) {
    throw fail(`${what} names a host of a local network: ${host}`);
  }
  if ((net.isIPv4(host) && privateV4(host)) || (net.isIPv6(host) && privateV6(host))) {
    throw fail(`${what} names an address of a local network: ${host}`);
  }
  // A host of digits only, such as 2130706433, is an IPv4 address too.
  if (/^[0-9.]+$/.test(host) && net.isIP(host) === 0) throw fail(`${what} names a host that is not a name: ${host}`);
  return u.href;
}

// ---- The store ------------------------------------------------------------

function openmsgHome() {
  return process.env.OPENMSG_HOME ?? path.join(os.homedir(), ".openmsg");
}

export function storeDir() {
  return path.join(openmsgHome(), "files");
}

function ensureStore() {
  const dir = storeDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  return dir;
}

// The store holds this much at most. A new file that does not fit is refused,
// so a sender cannot fill the disk.
export const MAX_STORE_BYTES = 1024 * 1024 * 1024;

// It gives the bytes that stay in the store.
function prune(dir, now = Date.now()) {
  const limit = now - KEEP_DAYS * 86_400_000;
  let total = 0;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    try {
      const st = fs.lstatSync(p);
      if (st.mtimeMs < limit || name.endsWith(".tmp") && st.mtimeMs < now - 3_600_000) fs.rmSync(p, { force: true });
      else total += st.size;
    } catch {}
  }
  return total;
}

// Put bytes in the store. It gives the file part of the envelope. The same
// bytes give the same file.
export function putBytes(bytes, { mimeType = null, name = null, actionUrl = null } = {}) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  if (bytes.length === 0) throw fail("the file is empty");
  if (bytes.length > MAX_FILE_BYTES) throw fail(`the file is ${bytes.length} bytes, and the limit is ${MAX_FILE_BYTES}`);
  const type = typeOf(bytes, mimeType);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const dir = ensureStore();
  const held = prune(dir);
  const target = path.join(dir, `${sha256}.${TYPES[type]}`);
  if (!fs.existsSync(target)) {
    if (held + bytes.length > MAX_STORE_BYTES) {
      throw fail(`the store of openmsg holds ${held} bytes, and the limit is ${MAX_STORE_BYTES}. Files go after ${KEEP_DAYS} days`);
    }
    // Two requests of one server can put the same file at the same time, so
    // each temporary file has a random name.
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, target);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  } else {
    // A new use keeps the file for KEEP_DAYS more.
    const t = new Date();
    fs.utimesSync(target, t, t);
  }
  return part({ uri: pathToFileURL(target).href, mimeType: type, name, size: bytes.length, sha256, actionUrl });
}

// Put a file of this machine in the store.
export function putFile(file, options = {}) {
  return putBytes(readBounded(file, MAX_FILE_BYTES), { ...options, name: options.name ?? path.basename(file) });
}

// The bytes of a regular file, read from one open file, so the file cannot
// change between the check and the read. A FIFO or a device is refused before
// the read, and a file that grows past the limit is refused too.
function readBounded(file, limit, { follow = true } = {}) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (follow ? 0 : (fs.constants.O_NOFOLLOW ?? 0)) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (e) {
    throw fail(`cannot read ${file}: ${e.code ?? e.message}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw fail(`${file} is not a file`);
    if (st.size > limit) throw fail(`${file} is ${st.size} bytes, and the limit is ${limit}`);
    const bytes = Buffer.alloc(st.size);
    let at = 0;
    while (at < st.size) {
      const n = fs.readSync(fd, bytes, at, st.size - at, at);
      if (n === 0) throw fail(`${file} became shorter while openmsg read it`);
      at += n;
    }
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

// A file of this machine for another person: the part of the wire, with the
// bytes in base64. It goes into no store. Section 5.2 of the spec of 0.1.
export function wireFromFile(file, { mimeType = null, name = null, actionUrl = null } = {}) {
  const bytes = readBounded(file, MAX_FILE_BYTES);
  if (bytes.length === 0) throw fail("the file is empty");
  const type = typeOf(bytes, mimeType);
  return {
    kind: "file",
    file: { bytes: bytes.toString("base64"), mimeType: type, name: cleanName(name ?? path.basename(file)) },
    metadata: { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), actionUrl: actionUrl ? checkUrl(actionUrl, "the action URL") : null },
  };
}

// A file at an https URL. openmsg does not fetch it, so the type is the type
// that the sender gives.
export function urlPart(url, { mimeType, name = null, actionUrl = null } = {}) {
  const href = checkUrl(url, "the URL of the attachment");
  const type = normalType(mimeType);
  if (!TYPES[type]) {
    throw fail(`give the type of the file at a URL with --mime, one of ${Object.keys(TYPES).join(", ")}`);
  }
  return part({ uri: href, mimeType: type, name, actionUrl });
}

function cleanName(name) {
  if (name === null || name === undefined) return null;
  const n = String(name).replace(/[\u0000-\u001f\u007f-\u009f/\\]/g, "").trim().slice(0, 120);
  return n || null;
}

function part({ uri, mimeType, name, size = null, sha256 = null, actionUrl = null }) {
  const metadata = {};
  if (size !== null) metadata.size = size;
  if (sha256) metadata.sha256 = sha256;
  if (actionUrl) metadata.actionUrl = checkUrl(actionUrl, "the action URL");
  const file = { uri, mimeType };
  const n = cleanName(name);
  if (n) file.name = n;
  return { kind: "file", file, ...(Object.keys(metadata).length ? { metadata } : {}) };
}

// The path in the store of a file part, or null. A part whose URI is not a
// file of the store gives null, and no reader opens it.
export function storedPath(p) {
  const uri = p?.file?.uri;
  // URL parsers read "file://localhost/" as a path of this machine. openmsg
  // writes "file:///" only, so it reads no other form.
  if (typeof uri !== "string" || !uri.startsWith("file:///")) return null;
  let file;
  try {
    const u = new URL(uri);
    if (u.protocol !== "file:" || u.hostname !== "" || u.search !== "" || u.hash !== "") return null;
    file = fileURLToPath(u);
  } catch {
    return null;
  }
  const dir = storeDir();
  let real;
  let realDir;
  try {
    real = fs.realpathSync(file);
    realDir = fs.realpathSync(dir);
  } catch {
    return null;
  }
  if (path.dirname(real) !== realDir) return null;
  const exts = [...new Set(Object.values(TYPES))].join("|");
  if (!new RegExp(`^[0-9a-f]{64}\\.(${exts})$`).test(path.basename(real))) return null;
  // A FIFO or a device would stop a reader that opens it.
  try {
    if (!fs.lstatSync(real).isFile()) return null;
  } catch {
    return null;
  }
  return real;
}

// The file parts of a message, each one checked. A part that fails a check
// becomes { refused: why }, so a reader shows that a file was there.
export function filesOf(message) {
  const out = [];
  for (const p of message?.parts ?? []) {
    if (p?.kind !== "file") continue;
    out.push(checkPart(p));
  }
  return out;
}

export function checkPart(p) {
  const type = normalType(p?.file?.mimeType);
  const name = cleanName(p?.file?.name);
  let actionUrl = null;
  try {
    if (p?.metadata?.actionUrl) actionUrl = checkUrl(p.metadata.actionUrl, "the action URL");
  } catch (e) {
    return { refused: e.message, mimeType: type, name };
  }
  if (!TYPES[type]) return { refused: `the type ${type.slice(0, 60)} is not one that openmsg carries`, mimeType: type, name };
  const uri = String(p?.file?.uri ?? "");
  if (uri.startsWith("file:")) {
    const local = storedPath(p);
    if (!local) return { refused: "the file is not in the store of openmsg on this machine, or it expired", mimeType: type, name };
    let size;
    try {
      size = fs.lstatSync(local).size;
    } catch {
      return { refused: "the file is not in the store of openmsg on this machine, or it expired", mimeType: type, name };
    }
    return { path: local, mimeType: type, name, size, actionUrl };
  }
  try {
    return { url: checkUrl(uri, "the URL of the attachment"), mimeType: type, name, actionUrl };
  } catch (e) {
    return { refused: e.message, mimeType: type, name };
  }
}

// The bytes of a file of the store, read again for a reader that shows them.
// The bytes must still be of the type of the message, or null comes back.
export function readStored(file, mimeType) {
  try {
    const bytes = readBounded(file, MAX_FILE_BYTES, { follow: false });
    return sniff(bytes) === normalType(mimeType) ? bytes : null;
  } catch {
    return null;
  }
}

// The text for a reader on another machine, such as a chat product: each path
// of the store becomes the name of the file, with no home directory in it.
export function hidePaths(text) {
  const dir = storeDir();
  let real = dir;
  try {
    real = fs.realpathSync(dir);
  } catch {}
  let out = String(text);
  for (const d of new Set([real, dir])) out = out.split(`${d}${path.sep}`).join("openmsg-file:");
  return out;
}

// The size, as a person reads it.
export function sizeText(bytes) {
  if (bytes === null || bytes === undefined) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Check a list of file parts before a send: the count and the total size.
export function checkList(list) {
  if (list.length > MAX_FILES) throw fail(`a message takes ${MAX_FILES} files or fewer`);
  const total = list.reduce((n, p) => n + (p.metadata?.size ?? 0), 0);
  if (total > MAX_MESSAGE_BYTES) throw fail(`the files are ${total} bytes together, and the limit is ${MAX_MESSAGE_BYTES}`);
  return list;
}

// ---- Capability discovery -------------------------------------------------

// How openmsg gives a file to an agent of each kind. It says how openmsg
// delivers, and not whether the model of that agent reads the file: that
// depends on the agent. Rule 6 of section 5.1 of the spec of 0.1.
//   file         a path in the store, in the frame. The agent opens it with
//                its own tools.
//   mcp-content  read_inbox gives images and audio as MCP content blocks. A
//                PDF and a URL stay as lines of the text.
//   none         openmsg refuses a file for this address: an agent of another
//                person whose machine did not say that it takes files.
//   sealed       an agent of another person, whose machine said in its signed
//                routing answer that it takes files. The bytes go in the
//                sealed message.
export function capabilityOf(vendor, offer = null) {
  const types = Object.keys(TYPES);
  if (vendor === "remote") {
    return offer
      ? { delivery: "sealed", types: offer.types, maxFiles: offer.maxFiles, maxTotalBytes: offer.maxTotalBytes }
      : { delivery: "none", types: [], maxFiles: 0, maxFileBytes: 0 };
  }
  return { delivery: vendor === "mcp" ? "mcp-content" : "file", types, maxFiles: MAX_FILES, maxFileBytes: MAX_FILE_BYTES };
}

// ---- A fetch for a file that a chat product gives by URL ------------------

// ChatGPT gives a file to a tool as a temporary https URL (its "fileParams").
// The MCP server fetches it, and this is the only fetch of openmsg. The
// address that DNS gives is checked at the connect, so a name that resolves
// to a local address is refused, also after a redirect.
export const FETCH_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 3;

function publicAddress(address) {
  return net.isIPv4(address) ? !privateV4(address) : net.isIPv6(address) ? !privateV6(address) : false;
}

function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, list) => {
    if (err) return callback(err);
    if (!list?.length) return callback(fail(`the host ${hostname} has no address`));
    const bad = list.find((a) => !publicAddress(a.address));
    if (bad) return callback(fail(`the host ${hostname} resolves to an address of a local network: ${bad.address}`));
    if (options?.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

export function fetchBytes(url, { limit = MAX_FILE_BYTES, timeoutMs = FETCH_TIMEOUT_MS, lookup = safeLookup, redirects = MAX_REDIRECTS, deadline = null, get = https.get } = {}) {
  const href = checkUrl(url, "the download URL");
  // One deadline for the whole fetch, with its redirects. The timeout of a
  // socket counts only the time with no byte, so a slow server could hold it.
  const end = deadline ?? Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    let done = false;
    let moved = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const req = get(href, { lookup, timeout: timeoutMs, headers: { "user-agent": "openmsg", accept: "*/*" } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        // The next request decides. An error of this socket, after the
        // destroy, must not end the fetch.
        moved = true;
        res.resume();
        req.destroy();
        if (redirects <= 0) return finish(reject, fail("the download URL redirects too many times"));
        let next;
        try {
          next = new URL(res.headers.location ?? "", href).href;
        } catch {
          return finish(reject, fail("the download URL redirects to no URL"));
        }
        // The next URL is checked as the first one was. A check that fails
        // throws, and the promise gives that failure.
        return Promise.resolve()
          .then(() => fetchBytes(next, { limit, timeoutMs, lookup, redirects: redirects - 1, deadline: end, get }))
          .then((v) => finish(resolve, v), (e) => finish(reject, e));
      }
      if (res.statusCode !== 200) {
        res.resume();
        req.destroy();
        return finish(reject, fail(`the download URL answered ${res.statusCode}`));
      }
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > limit) {
        req.destroy();
        return finish(reject, fail(`the file is ${declared} bytes, and the limit is ${limit}`));
      }
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > limit) {
          req.destroy();
          finish(reject, fail(`the file is more than ${limit} bytes`));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => finish(resolve, Buffer.concat(chunks)));
      res.on("error", (e) => finish(reject, e));
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish(reject, fail(`the download took more than ${Math.round(timeoutMs / 1000)} seconds`));
    }, Math.max(0, end - Date.now()));
    req.on("timeout", () => {
      if (moved) return;
      req.destroy();
      finish(reject, fail(`the download took more than ${Math.round(timeoutMs / 1000)} seconds`));
    });
    req.on("error", (e) => {
      if (!moved) finish(reject, e);
    });
  });
}

// The lookup of fetchBytes, for a test.
export const lookupForTest = safeLookup;

// ---- The files of a held message -------------------------------------------

// A message of another person that waits for the owner keeps the bytes of its
// files here, apart from the store, and no agent reads them. A decision of the
// owner takes them away: an accept moves them to the store, a refusal drops
// them. A held file older than KEEP_DAYS goes. Rule 8 of section 5.2.
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function heldFile(messageId) {
  if (!MESSAGE_ID.test(String(messageId))) throw fail("the id of a held message is not a UUID");
  return path.join(openmsgHome(), "held-files", `${messageId}.json`);
}

export function holdPut(messageId, buffers) {
  const target = heldFile(messageId);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  prune(dir);
  const tmp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(buffers.map((b) => b.toString("base64"))), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// A held file whose message no longer waits goes: the message expired, the
// owner decided, or the record is gone. `keep(id)` says whether the message
// of that id still waits. A file younger than HELD_GRACE_MS stays, because
// its record can be on the way. A temporary file of a write that stopped
// goes after the same time. The gateway calls it at each arrival, before
// the limits, so it runs also when the queue of held messages is full.
const HELD_GRACE_MS = 60_000;

export function pruneHeld(keep, now = Date.now()) {
  const dir = path.join(openmsgHome(), "held-files");
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let gone = 0;
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (now - st.mtimeMs < HELD_GRACE_MS) continue;
      const id = name.endsWith(".json") ? name.slice(0, -5) : null;
      if (st.isFile() && id && MESSAGE_ID.test(id) && keep(id)) continue;
      fs.rmSync(full, { force: true, recursive: true });
      gone += 1;
    } catch {}
  }
  return gone;
}

// ---- The files of a send to another person through MCP ---------------------

// A chat gives the bytes of a file for another person. The command of the
// send reads them from a file, so the MCP server writes them to a directory
// of its own, and it deletes that directory after the send, with success or
// not. They never go into the store. A directory older than one hour, from a
// server that stopped, goes at the next stage.
export function stageOutgoing(bytes, ext = "bin") {
  const root = path.join(openmsgHome(), "outgoing");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const name of fs.readdirSync(root)) {
    try {
      if (Date.now() - fs.lstatSync(path.join(root, name)).mtimeMs > 3_600_000) fs.rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {}
  }
  const dir = fs.mkdtempSync(path.join(root, "send-"));
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, `file.${String(ext).replace(/[^a-z0-9]/gi, "") || "bin"}`);
  try {
    fs.writeFileSync(file, bytes, { mode: 0o600, flag: "wx" });
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return { file, drop: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export function holdTake(messageId) {
  try {
    return JSON.parse(fs.readFileSync(heldFile(messageId), "utf8")).map((b) => Buffer.from(b, "base64"));
  } catch {
    return null;
  }
}

export function holdDrop(messageId) {
  try {
    fs.rmSync(heldFile(messageId), { force: true });
  } catch {}
}
