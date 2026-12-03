// A live measure of the latency of a status question to a busy Claude Code
// session. It needs Claude Code and tmux, and it uses the account of the
// owner, so it is not a part of `node --test`.
//
//   node bench/status-latency.mjs [--seconds 75] [--model haiku] [--phase all|before|after|decision|question]
//
// Each phase opens one real session in tmux, on a tmux server of its own, and
// closes it at the end.
//   before    The session sleeps N seconds in one tool call. Three status
//             questions go to its socket, as `openmsg send` does. The measure
//             is the time until the model reads each one, and until it answers.
//   after     The same tool call. `openmsg status` runs every 300 ms, as a
//             process of its own, as the MCP server runs it. The measure is
//             the time of each answer. The check: the session gets no message,
//             and its tool call runs to the end.
//   decision  The session asks its user for the permission of a shell
//             command. The check: `openmsg status` shows the dialog, and the
//             agent gives no answer.
//   question  The session asks its user a question with AskUserQuestion. The
//             check: `openmsg status` shows the question and its options.
import { execFileSync, spawn as spawnChild } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { claudeAgents, claudeTranscript } from "../src/registry.mjs";
import { commandOf } from "../src/spawn.mjs";
import * as claude from "../src/adapters/claude.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CLI = path.join(ROOT, "src", "cli.mjs");
const SOCKET = `openmsg-bench-${process.pid}`;
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const SECONDS = Number(arg("seconds", "75"));
const MODEL = arg("model", "haiku");
const PHASE = arg("phase", "all");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmux = (...a) => execFileSync("tmux", ["-L", SOCKET, ...a], { encoding: "utf8" });

function pct(values, p) {
  const v = [...values].sort((a, b) => a - b);
  return v[Math.min(v.length - 1, Math.ceil((p / 100) * v.length) - 1)];
}
const stats = (v) => ({ n: v.length, p50: pct(v, 50), p95: pct(v, 95), max: Math.max(...v) });

function lines(file) {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`timeout: ${what}`);
}

// One process of `openmsg status`, timed from the start of the process to
// its exit, as the MCP server runs it.
function statusOnce(name) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawnChild(process.execPath, [CLI, "status", `claude:${name}`, "--json"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => {
      let json = null;
      try {
        json = JSON.parse(out);
      } catch {}
      resolve({ ms: performance.now() - t0, code, json });
    });
  });
}

async function open(label, prompt, { mode = "bypassPermissions", allowed = null, settings = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `openmsg-bench-${label}-`));
  const program = "claude";
  const cmd = commandOf({ account: { name: "default" }, prompt: null, program });
  const extra = ["--model", MODEL, "--permission-mode", mode, ...(allowed ? ["--allowedTools", allowed] : []), ...(settings ? ["--settings", JSON.stringify(settings)] : []), prompt];
  const wrap = process.env.BENCH_DEBUG ? ["sh", "-c", "\"$@\"; echo EXIT=$?; sleep 60", "sh"] : [];
  tmux("new-session", "-d", "-s", label, "-x", "200", "-y", "50", "-c", dir, ...wrap, ...cmd, ...extra);
  const pid = Number(tmux("display", "-p", "-t", `=${label}:`, "#{pane_pid}").trim());
  // A new folder asks for trust one time. The first option exits, so the
  // second one is chosen.
  let trusted = false;
  const agent = await waitFor(async () => {
    const screen = tmux("capture-pane", "-p", "-t", `=${label}:`);
    if (!trusted && /Yes, I trust this folder/.test(screen)) {
      // The dialog takes keys only after it draws. Down moves to "Yes", and
      // Enter goes only when the screen shows the mark on that line.
      if (!/❯ Yes, I trust/.test(screen)) tmux("send-keys", "-t", `=${label}:`, "Down");
      else {
        tmux("send-keys", "-t", `=${label}:`, "Enter");
        trusted = true;
      }
    }
    return claudeAgents().find((a) => a.pid === pid) ?? null;
  }, 60_000, `session record of ${label}`);
  const transcript = await waitFor(() => claudeTranscript(agent.configDir, agent.cwd, agent.id), 60_000, "transcript");
  return { label, dir, pid, agent, transcript };
}

function close(s) {
  try {
    tmux("kill-session", "-t", `=${s.label}`);
  } catch {}
}

// The tool call that sleeps N seconds, once it started.
const sleepCall = (rows) => {
  for (const r of rows) {
    for (const p of r.message?.content ?? []) {
      if (r.type === "assistant" && p.type === "tool_use" && p.name === "Bash" && /time\.sleep\(\d+\)/.test(p.input?.command ?? "")) {
        return { id: p.id, at: Date.parse(r.timestamp) };
      }
    }
  }
  return null;
};
const resultOf = (rows, id) => {
  for (const r of rows) {
    for (const p of r.message?.content ?? []) {
      if (r.type === "user" && p.type === "tool_result" && p.tool_use_id === id) {
        return { at: Date.parse(r.timestamp), interrupted: Boolean(r.toolUseResult?.interrupted), isError: Boolean(p.is_error), content: p.content };
      }
    }
  }
  return null;
};

const SLEEP_PROMPT =
  `Use the Bash tool now to run exactly this command in the foreground, with no other tool call before it and no timeout change: python3 -c "import time; time.sleep(${SECONDS}); print('slept')" . ` +
  `When it ends, reply with the single word: done. If a message arrives, answer it in one short sentence of plain text, and run no command for it.`;

async function phaseBefore() {
  const s = await open("before", SLEEP_PROMPT);
  try {
    const call = await waitFor(() => sleepCall(lines(s.transcript)), 90_000, "sleep tool call");
    const sent = [];
    for (const offset of [5, SECONDS / 3, (2 * SECONDS) / 3]) {
      const due = call.at + offset * 1000;
      if (due > Date.now()) await sleep(due - Date.now());
      const id = Math.random().toString(16).slice(2, 10).padEnd(8, "0");
      const text = `\u001b[90mFrom: mcp:bench\u001b[39m\n\u001b[90mId:   ${id}\u001b[39m\nStatus rápido: o que está fazendo agora? Precisa de alguma decisão do usuário? Responda em uma frase.`;
      const at = Date.now();
      await claude.deliver(s.agent, null, { text });
      sent.push({ id, at });
    }
    // The model reads the queue after the tool call, and then it answers.
    const done = await waitFor(() => {
      const rows = lines(s.transcript);
      const res = resultOf(rows, call.id);
      if (!res) return null;
      const after = rows.filter((r) => r.type === "assistant" && Date.parse(r.timestamp) > res.at && r.message?.content?.some((p) => p.type === "text"));
      return after.length ? { rows, res, answerAt: Date.parse(after[0].timestamp) } : null;
    }, (SECONDS + 120) * 1000, "answer of the model");
    const removed = done.rows.filter((r) => r.type === "queue-operation" && r.operation !== "enqueue").map((r) => Date.parse(r.timestamp));
    const seenAt = removed.length ? Math.min(...removed.filter((t) => t >= call.at)) : null;
    const read = sent.map((m) => seenAt - m.at);
    const answered = sent.map((m) => done.answerAt - m.at);
    return { phase: "before", tool_ms: done.res.at - call.at, read_ms: read, answer_ms: answered, read: stats(read), answer: stats(answered) };
  } finally {
    close(s);
  }
}

async function phaseAfter() {
  const s = await open("after", SLEEP_PROMPT);
  try {
    const call = await waitFor(() => sleepCall(lines(s.transcript)), 90_000, "sleep tool call");
    const before = lines(s.transcript).length;
    const samples = [];
    let wrong = 0;
    while (Date.now() < call.at + (SECONDS - 3) * 1000) {
      const r = await statusOnce(s.agent.name);
      samples.push(r.ms);
      const tool = r.json?.progress?.tools?.find((t) => t.name === "Bash");
      // A right answer names the tool call of now, and the state "busy".
      if (r.code !== 0 || !tool || r.json.live.state !== "busy") wrong++;
      await sleep(300);
    }
    const done = await waitFor(() => {
      const rows = lines(s.transcript);
      const res = resultOf(rows, call.id);
      return res ? { rows, res } : null;
    }, 60_000, "end of the tool call");
    const rows = done.rows;
    const queueOps = rows.filter((r) => r.type === "queue-operation").length;
    // The user entries of the main thread: the first prompt, and the result
    // of each tool. Any other entry is a message that came in.
    const prompts = rows.filter((r) => r.type === "user" && !r.isSidechain && typeof r.message?.content === "string" && !r.isMeta);
    return {
      phase: "after",
      tool_ms: done.res.at - call.at,
      interrupted: done.res.interrupted,
      tool_error: done.res.isError,
      status: stats(samples),
      wrong_answers: wrong,
      queue_operations: queueOps,
      user_prompts: prompts.length,
      transcript_lines_during_call: rows.filter((r) => r.timestamp && Date.parse(r.timestamp) > call.at && Date.parse(r.timestamp) < done.res.at).length,
      _lines_before: before,
    };
  } finally {
    close(s);
  }
}

async function phaseDecision() {
  const s = await open("decision", "Use the Bash tool now to run exactly: touch probe.txt. Do nothing else.", {
    mode: "default",
    // The settings of the owner can allow the command. A rule "ask" makes
    // the dialog appear in any case.
    settings: { permissions: { ask: ["Bash(touch:*)"] } },
  });
  try {
    const t0 = Date.now();
    const shown = await waitFor(async () => {
      const r = await statusOnce(s.agent.name);
      return r.json?.decisions?.length ? { ...r, at: Date.now() } : null;
    }, 90_000, "a decision in the status");
    const toolAt = (() => {
      for (const r of lines(s.transcript)) for (const p of r.message?.content ?? []) if (p.type === "tool_use") return Date.parse(r.timestamp);
      return null;
    })();
    await sleep(3000);
    const rows = lines(s.transcript);
    const answeredAfter = rows.filter((r) => r.type === "assistant" && Date.parse(r.timestamp) > shown.at).length;
    return { phase: "decision", decisions: shown.json.decisions, state: shown.json.live, shown_after_tool_ms: toolAt ? shown.at - toolAt : null, wait_ms: shown.at - t0, assistant_entries_after: answeredAfter };
  } finally {
    close(s);
  }
}

async function phaseQuestion() {
  const s = await open(
    "question",
    'Call the AskUserQuestion tool now with one question: "Which color do you want?", header "Color", options "Red" and "Blue". Do nothing else.',
  );
  try {
    const shown = await waitFor(async () => {
      const r = await statusOnce(s.agent.name);
      return r.json?.decisions?.some((d) => d.kind === "question") ? r : null;
    }, 90_000, "a question in the status");
    return { phase: "question", decisions: shown.json.decisions, state: shown.json.live, ms: shown.ms };
  } finally {
    close(s);
  }
}

const phases = { before: phaseBefore, after: phaseAfter, decision: phaseDecision, question: phaseQuestion };
const run = PHASE === "all" ? Object.keys(phases) : PHASE.split(",");
const results = [];
try {
  for (const p of run) {
    const r = await phases[p]();
    results.push(r);
    console.log(JSON.stringify(r, null, 1));
  }
} finally {
  try {
    tmux("kill-server");
  } catch {}
}
