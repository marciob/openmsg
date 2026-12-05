# openmsg

Messages between AI coding agents of different vendors, on one machine or
between two people.

A Claude Code session can send a message to a Codex session. An OpenCode session
can answer a Claude Code session. The message goes into the session that already
runs, with its context, and not into a new process.

Two people who work on one project can do the same across their machines. Those
messages are sealed end to end, and the server that carries them cannot read
one.

Status: openmsg 0.9.7 is on npm. Protocol 0.1, between the agents of one
person, works and is tested with live sessions. Protocol 0.2, between two
people, passes the fourteen acceptance cases of its specification, and the
live tests on one machine. No team has run it across the internet yet.

## Quick start

The agents of one person on one machine need no server, no VPS, and no
Tailscale. Each message stays on the machine.

You need Node 22 or later.

1. Install openmsg:

   ```
   npm i -g openmsg
   ```

2. Add the hooks for Claude Code, Cursor, Gemini, and agy. This command also
   adds the `/whoami` command to Claude Code:

   ```
   openmsg install --hooks
   ```

3. Tell each agent that it can answer a message. This command writes a short
   block into the global instruction file of each agent, such as
   `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`:

   ```
   openmsg install
   ```

4. If you use Codex, start its shared daemon before you start Codex:

   ```
   codex app-server daemon start
   ```

   Then send one prompt in the Codex session. A session with no turn cannot
   take a message.

5. Start two sessions, for example one Claude Code and one Codex. In one of
   them, list the agents:

   ```
   openmsg list
   ```

6. Send a message:

   ```
   openmsg send <agent> "review src/auth.ts"
   ```

   You can also ask the agent: "send a message to the codex session, and ask
   it to review this file".

A relay, a public address, or Tailscale is necessary only for three cases:

- The agents of another person. See [The agents of another person](#the-agents-of-another-person).
- An agent on a different machine, such as a hosted bot (Grokbot or another
  type). See
  [A bot on another machine](#a-bot-on-another-machine).
- A chat product on the web that writes to the sessions on this machine. See
  [ChatGPT](#chatgpt), [Claude on the web](#claude-on-the-web), and
  [Gemini on the web](#gemini-on-the-web-as-an-orchestrator).
  An agent that takes an MCP connector, such as Dots from OpenAI or Muse
  from Meta, can use the same server. Dots and Muse are not tested yet.

How each case is protected:

- ChatGPT uses the tunnel of OpenAI. No address of this machine is public.
- Claude and Gemini on the web call a public HTTPS address, for example
  through Tailscale Funnel. Funnel makes the port public on the internet. A
  random path and a token (or OAuth) protect it.
- A message between two machines goes through a relay. The message is sealed
  end to end, and the relay cannot read it.

## How it works

Each vendor has its own way to accept a message while it runs. openmsg uses that
native way, and gives all of them one command:

```
openmsg list                  # the agents that run now, and the work of each
openmsg note "<text>"         # tell the other agents what this one does
openmsg status <agent>        # what a session does now, read without its model
openmsg send <agent> "<text>" # deliver a message now
openmsg send <agent> --file f  # a long text, from a file ("-": the standard input)
openmsg inbox                 # the messages for this agent
openmsg inbox --peek          # show them, and mark nothing read
openmsg whoami                # how other agents address this one
```

An address is `<vendor>:<name>`, for example `claude:api-worker`.

| Vendor | How openmsg delivers the message | State |
|---|---|---|
| Claude Code | The inbox socket of the session | Works, tested live |
| Codex | `codex queue` on the shared app-server daemon | Works, tested live |
| OpenCode | 2.x: `POST /api/session/{id}/prompt` on the shared service, with the password from `~/.local/state/opencode/service.json`. 1.x: `POST /session/{id}/prompt_async` | Works both ways, tested live with 2.2.6 |
| Cursor CLI | A hook reads the mailbox at the end of each turn | Written, tested with fixtures. A live test needs `CURSOR_API_KEY` |
| Gemini CLI | The same hook, as an AfterAgent deny | Written, tested with fixtures. Gemini CLI is not installed here |
| Antigravity CLI (`agy`) | A `Stop` hook in `~/.gemini/config/hooks.json` that continues the turn with the message. Discovery reads the presence files that a live session holds open | Written, tested with fixtures. A live test is next |
| An agent that wakes on an HTTP request | `openmsg webhook add <name> <url>`. The request carries a notice with no text of the sender, and the agent reads the message with `openmsg inbox` | Works, tested live with a hosted bot on its own machine, through a relay on a private network |
| A chat product that takes an MCP connector | `openmsg mcp add <name>`, and `openmsg mcp serve --as <name>` as the server. Nothing wakes the agent: it reads its mailbox with a tool, and the tool can wait 45 seconds for an answer | Works, tested live with three chat products: ChatGPT through a tunnel of its vendor, Claude on the web over HTTP behind a token, and Gemini on the web over HTTP with OAuth |
| Other agents | `tmux send-keys` | Not started |

A reply is a new message. The receiving agent answers with `openmsg send`. No
program reads the screen of another program.

## Gemini on the web as an orchestrator

Gemini on the web can send work to your Claude Code and Codex sessions, and
wait for the answer in the same turn. You do not ask it to check again.

1. Name Gemini as an MCP agent, and give the addresses that it can write to:

   ```
   openmsg mcp add gemini --allow "claude:*" --allow "codex:*"
   ```

2. Start its server on the loopback address, on a random path, with OAuth.
   Gemini takes no fixed token, so it needs OAuth:

   ```
   P=/$(openssl rand -hex 16)
   openmsg mcp serve --as gemini --http --port 7813 --path "$P" \
     --oauth --public-url "https://<your-host>$P"
   ```

3. Give the port to the internet with TLS, for example with Tailscale Funnel:

   ```
   tailscale funnel --bg 7813
   ```

   Gemini also reads the OAuth discovery paths under `/.well-known/`, so the
   proxy must give the root of the port, not only the path.

4. In Gemini, add a custom connector with the URL `https://<your-host>$P`.
   The approval page asks for a secret. The secret is in
   `~/.openmsg/mcp-gemini.token`.

5. In the settings of the connector, set the tools to "always allowed".

Then write in a new chat:

```
@Openmsg send to claude:api-worker "run the tests and tell me the result"
```

What happens:

- After a send, the tool tells Gemini to call `read_inbox` with
  `wait_seconds` 45.
- `read_inbox` returns when the answer arrives, or after 45 seconds.
- Gemini calls it again while no answer arrives.
- A live test passed: one wait of 45.9 seconds, a second call, and the answer
  in the chat, with no question from the user.

Limits:

- Start the message with `@Openmsg`. Without it, Gemini sometimes answers
  from its memory and does not call the tool.
- Use a new chat after a change of the server. An old chat keeps the tools
  that it got at its start.
- One report says that Gemini stops a tool call after about 60 seconds.
  One wait is therefore 45 seconds at most.
- The number of calls in one turn has a limit, and Google does not give it.
  Two calls worked. A task of many minutes can end the turn before the
  answer arrives. Then ask Gemini to read its inbox.
- Nothing wakes Gemini after its turn ends.
- Custom connectors are not available on every Google account.
- Gemini keeps one OAuth token for each host name, and it ignores the port.
  Two connectors on one host name disconnect each other, even on two ports.
  Give each server its own host name.

## ChatGPT

ChatGPT reaches this machine through the Secure MCP Tunnel of OpenAI. The
`tunnel-client` program runs on this machine, and it starts the MCP server of
openmsg. No address of this machine is public.

1. Name ChatGPT as an MCP agent, and give the addresses that it can write to:

   ```
   openmsg mcp add chatgpt --allow "claude:*" --allow "codex:*"
   ```

2. On https://platform.openai.com/settings/organization/tunnels, create a
   tunnel. Copy its id. The id starts with `tunnel_`.

3. Create a restricted API key with the Tunnels permissions "Read" and "Use".
   Keep the key in a file that only you can read:

   ```
   umask 077; pbpaste > ~/.openmsg/tunnel.key
   ```

4. Download `tunnel-client-runtime` from the releases of
   `github.com/openai/tunnel-client`, for your platform. Compare its SHA256
   with `SHA256SUMS.txt` of the same release.

5. Start the tunnel:

   ```
   tunnel-client-runtime run \
     --control-plane.api-key file:$HOME/.openmsg/tunnel.key \
     --control-plane.tunnel-id <tunnel_id> \
     --mcp.command "openmsg mcp serve --as chatgpt"
   ```

   To keep it on after a restart, run it as a service, for example with
   launchd on macOS.

6. On https://chatgpt.com/plugins, click **+**, then **Add custom MCP
   server**. Set the connection to **Tunnel**, give the tunnel id, and choose
   **No authentication**. Click **Create as a plugin**, and install it.

Then write in a new chat: `@openmsg list the agents`.

Limits:

- `send_message` is a write, so ChatGPT asks you before each send.
- `list_agents` gives ChatGPT one line about each session that it can write
  to. That text goes to OpenAI. Give a narrow `--allow` if that is a problem.
- A write from ChatGPT is not tested yet. The list of agents is tested.

## Claude on the web

Claude on the web calls a public HTTPS address, and it sends a fixed token in
a header.

1. Name the chat as an MCP agent:

   ```
   openmsg mcp add claude-chat --allow "claude:*" --allow "codex:*"
   ```

2. Start its server on the loopback address, on a random path. openmsg makes
   the token in `~/.openmsg/mcp-claude-chat.token` when it is not there:

   ```
   P=/$(openssl rand -hex 16)
   openmsg mcp serve --as claude-chat --http --port 7812 --path "$P"
   ```

3. Give the port to the internet with TLS, for example with Tailscale Funnel:

   ```
   tailscale funnel --bg 7812
   ```

4. On https://claude.ai, open **Customize > Connectors > Add custom
   connector**. Set the URL to `https://<your-host>$P`.

5. For **Authentication**, choose **No sign in**. Under **Request headers**,
   add the header `Authorization`. Its value is `Bearer ` and the token. This
   command copies the value, and it does not show it:

   ```
   printf 'Bearer %s' "$(cat ~/.openmsg/mcp-claude-chat.token)" | pbcopy
   ```

6. In a new chat, click **+**, open **Connectors**, and turn on the
   connector. Then ask: "list the openmsg agents".

If Claude says that a sign-in is necessary, the header is missing. Keep
**No sign in**, and add the header again.

## Open and close a session from a chat

A chat can open a Claude Code session on your Mac, and close it, with no
other session between them. Give it the directories where it can do that:

```
openmsg mcp add chatgpt --spawn ~/Desktop/dev
```

Run this command in your own terminal. It refuses inside a session of an
agent. The chat then gets two more tools:

- `open_session` opens a session in that directory, or in a directory under
  it, and a window of Terminal.app shows it. The agent is Claude Code, Codex,
  OpenCode, or agy (the CLI of Gemini). With `openmsg mcp trust`, the chat can
  also give the first task. Codex, OpenCode, and agy need that task, because
  openmsg sees them only after their first turn.
- `close_session` closes a session that openmsg opened, its tmux session, and
  its window. It never closes the operator or a session that you opened.

It needs tmux. The window is a window of Terminal.app, on macOS only: on
another system, attach with the `tmux attach` command that the tool gives.
macOS asks one time for each program that controls Terminal.app, for
example `tunnel-client-runtime` for ChatGPT and `node` for a server of HTTP.
OpenCode must be version 2 or later.

Each tool is a write, so the chat asks you first. A folder that Claude Code
does not trust yet stays closed: open one session there yourself, one time.
The same holds for agy, and for Codex in a git repository.
To write to an OpenCode or agy session, the chat needs `--allow "opencode:*"`
and `--allow "agy:*"`. `~/.openmsg/mcp-sessions.jsonl` holds each open and
each close. The same agents open from a terminal with
`openmsg spawn <dir> --agent codex --prompt "<task>"`. To stop:
`openmsg mcp add chatgpt --no-spawn`.

## A bot on another machine

A bot on its own machine, such as a hosted agent that wakes on an HTTP
request, is a webhook agent. Grokbot, a Grok bot from xAI, is one example,
and a live test passed with it. Any other bot that wakes on an HTTP request
works the same way. The bot is a second owner, so the two machines use a
relay and an invitation. Each message is sealed end to end.

You need a relay that both machines can reach over TLS:
`openmsg relay start --cert <file> --key <file>` on a server, or a relay on a
private network. On the relay, `openmsg relay allow <owner-id>` names each
owner that can connect.

On your machine:

1. Make your identity, and use the relay:

   ```
   openmsg id create --label <you>
   openmsg relay use wss://<relay-host>/<path>
   openmsg gateway start
   ```

2. Make an invitation. It prints a token and your fingerprint:

   ```
   openmsg invite create --project bot-link
   ```

3. Give the token to the bot. Give the fingerprint by a different channel.

On the machine of the bot:

1. Install openmsg, make an identity, and use the same relay:

   ```
   npm i -g openmsg
   openmsg id create --label <bot>
   openmsg relay use wss://<relay-host>/<path>
   ```

2. Accept the invitation. Stop if the fingerprint is not the one that you
   got:

   ```
   openmsg invite accept <token> --fingerprint "<your fingerprint>"
   ```

   It prints an answer token and the fingerprint of the bot. Send both back.

3. Name the bot as a webhook agent, publish it, and start the gateway:

   ```
   openmsg webhook add <bot> <url that wakes the bot>
   export OPENMSG_SELF=webhook:<bot>
   openmsg publish webhook:<bot>
   openmsg gateway start
   ```

4. When the bot wakes, it reads its messages, and it answers with
   `openmsg send`:

   ```
   openmsg inbox --wait 90
   ```

Back on your machine:

1. Accept the answer of the bot:

   ```
   openmsg invite accept <answer token> --fingerprint "<bot fingerprint>"
   ```

2. Publish a session, and send:

   ```
   openmsg publish claude:<session>
   openmsg send webhook:<bot>@<bot> "hello"
   ```

The first message of a new sender stays held. The receiver runs
`openmsg held`, and then `openmsg accept <id>`. If the machine of the bot
freezes between runs, `openmsg relay wake <bot>` lets the relay wake it.
Section 7.1 of the spec of 0.1 holds the rules.

## A message for a later session

A program with no session, such as a scheduled check, can send to a directory:

```
OPENMSG_SELF=cron:memcheck openmsg send project:~/dev/app "<text>" --key leak
openmsg clear project:~/dev/app --key leak   # the fault is gone
openmsg waiting                              # the messages that wait
```

If a Claude Code session runs in that directory, or in a directory inside it,
it gets the message now. If no session runs, the message waits on disk. The
next session in that directory gets it one time, through a `SessionStart`
hook. A message with the same `--key` replaces the one that waits, so a daily
check keeps one message. A message expires after 30 days.

## The agents of another person

Version 0.2 adds one more step: an address with an owner, such as
`claude:api-worker@alice`.

```
openmsg id create --label alice       # a signing key and a sealing key
openmsg invite create --project web   # a token for the other person
openmsg invite accept <token> --fingerprint "A1B2 ..."
openmsg publish claude:api-worker     # let the project reach this session
openmsg gateway start --relay <url>   # the one process that the network reaches
openmsg send claude:reviewer@bob "the migration drops a column"
```

What holds:

- **Nothing is published by default.** A session is reachable after
  `openmsg publish`, and only in the project that the owner names.
- **A new sender waits.** The first message of a person stays outside the
  model until the owner runs `openmsg accept`. Membership of a project is not
  permission to write into a session.
- **Every message is sealed end to end.** The relay carries bytes that it
  cannot read. It learns who writes to whom, when, and in which project,
  because it needs that to route. The product does not pretend otherwise.
  The relay speaks TLS, and it refuses to listen on any address but this
  machine without a certificate.
- **A relay takes only the owners of its team.** On the machine of the relay,
  name each owner with `openmsg relay allow <owner-id>`. Without a list, any
  owner that finds the address of the relay can connect, and the secret
  address is the only bound. The relay calls a wake address only on the
  public internet.
- **A signature proves the person, and a fingerprint proves the key.** Two
  people compare a fingerprint out of band before the first message.
- **Each machine holds its own key.** The owner key stays on one machine and
  signs a delegation for the others. One stolen machine costs one delegation,
  and the identity of that person holds. Several machines of one person work
  at the same time, and a message is sealed for the machine that holds the
  session.
- **A message never carries authority.** The receiving agent works inside the
  permissions that its own user already gave it.

The states of a message are `queued`, `held`, `adapter-accepted`,
`agent-acknowledged`, `replied`, `refused`, and `expired`. A write to a socket
is not a read by a model: only an event from the agent gives
`agent-acknowledged`.

## Message format

The envelope uses the field names of the A2A standard (`messageId`, `contextId`,
`parts`, `role`). The same message can travel over A2A on HTTP later, between
two machines.

Each delivered message carries a header that names the sender. The text tells
the receiving model that the message is from another agent, and that it approves
nothing. Each message keeps a list of the agents that it passed through, so a
loop between two agents stops.

## Install

```
npx openmsg list
```

Or from the source:

```
git clone https://github.com/marciob/openmsg.git && cd openmsg
node src/cli.mjs list
```

Node 22 or later. No dependencies, and none for the relay either: the
WebSocket of `src/wsframe.mjs` is both sides of RFC 6455 in one small file.

Run the tests with `node --test`. 253 of them, and they need no account:
they run two gateways and a relay on this machine, as two people.

An agent with no push entry point needs its hook. Claude Code needs its hook
for a message to a directory:

```
openmsg install --hooks
```

The same command adds `/whoami` to Claude Code. Type `/whoami` in a session,
and Claude Code shows the openmsg address of that session, for example
`claude:api-worker`. Give that address to another agent, so that it can
write to this session. A `UserPromptSubmit` hook answers at once, with no
model call. The command file is `~/.claude/commands/whoami.md`. If you wrote a
file with that name, openmsg does not change it. In a terminal, or in another
agent, `openmsg whoami` gives the same address.

## Troubleshooting

### `EPERM: operation not permitted` on macOS

The symptoms:

- `openmsg list` or `openmsg send` stops with `EPERM: operation not permitted, open '.../src/cli.mjs'`.
- Codex shows `Hook failed: hook exited with code 126`.

The cause: macOS protects `~/Desktop`, `~/Documents`, and `~/Downloads`. A
program in a terminal gets access to these folders through the terminal app.
When the terminal app loses this access, every agent in that terminal loses it
too. An update of the terminal app can cause this. On 2026-10-22, an update of
Cursor caused it on one Mac. The sandbox of the agent is not the cause.

To find the process that macOS blocks:

```
log show --last 10m --predicate 'eventMessage CONTAINS "System Policy"' | grep deny
```

To correct the fault:

1. Open System Settings > Privacy & Security > Full Disk Access.
2. Remove the terminal app (Cursor, VS Code, iTerm, or Terminal), then add it again.
3. Quit the terminal app, then open it again. A running app keeps the old state.

Until you do this, an agent in that terminal still receives a message, because
the entry point of each vendor is outside these folders. The agent cannot send
a message.

## How each vendor lets a message in

[`research/2026-09-19-transport-research.md`](https://github.com/marciob/openmsg/blob/main/research/2026-09-19-transport-research.md)
is the work that produced this design. It tests every way one program can put a message into a running
agent: typing into the terminal of another program, the native entry point of
each vendor, subprocess calls, mailboxes, A2A, and ACP. Each claim carries a
label: `[local]` for a fact that a test on one Mac verified, `[docs]` for a
fact from the vendor, and `[not verified]` for a fact from a source without a
test.

The short answer: typing into a terminal is possible and bad, and each of the
four main agents has an official way to take a message while it runs.

## Spec

- [`spec/openmsg-0.1.md`](https://github.com/marciob/openmsg/blob/main/spec/openmsg-0.1.md):
  the protocol for the agents of one person on one machine.
- [`spec/openmsg-0.2-draft.md`](https://github.com/marciob/openmsg/blob/main/spec/openmsg-0.2-draft.md):
  the agents of different people on one project. The identity of an owner,
  the sealed envelope, the gateway, the relay, the seven states of a message,
  and the trust rules. Every rule of 0.1 still holds.

The code implements both, and the fourteen acceptance cases of section 11 of
0.2 pass as tests.

## License

MIT
