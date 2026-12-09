// The full path of the program of each agent. A service of launchd, and the
// tmux server that it starts, has a short PATH with no line of ~/.zshrc, so a
// program that the owner runs in a shell can be "not found" for openmsg.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const HOME = os.homedir();

// The directories where each agent installs its program, apart from PATH.
// A service of launchd, and the tmux server that it starts, has a short PATH
// with no line of ~/.zshrc. agy installs in ~/.gemini/bin, and that directory
// is on the PATH of a shell of the owner only. On 2026-12-09, two agy sessions
// that a chat opened stopped at once with "exec: agy: not found".
export function installDirs(home = HOME) {
  return [
    path.join(home, ".gemini", "bin"),
    path.join(home, ".local", "bin"),
    path.join(home, ".opencode", "bin"),
    path.join(home, ".claude", "local"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
}

export const PROGRAMS = { claude: "claude", codex: "codex", opencode: "opencode", agy: "agy" };

// The full path of the program of a vendor, or null. PATH comes first, then
// the directories of installDirs().
export function findProgram(vendor, { pathVar = process.env.PATH ?? "", home = HOME } = {}) {
  const name = PROGRAMS[vendor];
  if (!name) return null;
  const dirs = [...pathVar.split(path.delimiter).filter(Boolean), ...installDirs(home)];
  for (const dir of dirs) {
    const full = path.join(dir, name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (fs.statSync(full).isFile()) return full;
    } catch {}
  }
  return null;
}

