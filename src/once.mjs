// A send with a key goes one time. A sender that does not know whether a send
// arrived, such as after a timeout, sends again with the same key, and the
// target gets one message. Section 8.1 of the spec of 0.1 holds the rules.
//
// One file for each key, in ~/.openmsg/once/. The file is created with the
// flag "wx", so of two sends at the same time, only one creates it. The other
// send finds the file and delivers nothing.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

function root() {
  return path.join(process.env.OPENMSG_HOME ?? path.join(os.homedir(), ".openmsg"), "once");
}

// The sender and the target by session id, not by name: a name can move to
// another session. The hash keeps the file name short and legal.
function fileOf(from, to, key) {
  const id = JSON.stringify([`${from.vendor}:${from.id}`, `${to.vendor}:${to.id}`, key]);
  return path.join(root(), `${crypto.createHash("sha256").update(id).digest("hex")}.json`);
}

// Takes the key. Gives null when the key is new, and the record of the first
// send when the key was taken before.
export function take(from, to, key, messageId) {
  const file = fileOf(from, to, key);
  fs.mkdirSync(root(), { recursive: true });
  try {
    fs.writeFileSync(file, JSON.stringify({ key, messageId, at: new Date().toISOString() }), { flag: "wx" });
    return null;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      // The other send created the file and did not write it yet.
      return { key, messageId: null };
    }
  }
}

// A send that failed gives the key back, so the next try can deliver.
export function release(from, to, key) {
  fs.rmSync(fileOf(from, to, key), { force: true });
}
