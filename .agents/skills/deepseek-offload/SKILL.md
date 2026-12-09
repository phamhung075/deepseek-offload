---
name: deepseek-offload
description: >-
  Use this skill to offload long, token-heavy, or parallelizable work from the
  current agent (Claude Code, Gemini/Antigravity, ChatGPT/Codex, or any MCP client)
  to background DeepSeek Harness subagents running on deepseek-flash, with a
  per-job thinking effort (deepseek-v4-pro is blocked in code, owner ruling 2026-11-07).
  Covers the MCP bridge at .agents/mcp-deepseek/server.cjs
  (deepseek_agent / deepseek_list_sessions / deepseek_update_session), the
  background job runner in .agents/skills/deepseek-offload/scripts/dsh-offload.mjs (including `update` to steer,
  `cancel` to stop a still-running job, `resume` to continue an interrupted job's session, `window` to check DeepSeek's peak/off-peak
  pricing, and `start --defer-to-off-peak` to schedule batch work for half price),
  how to follow a running job in the web GUI and from the durable log, prompt
  contracts for self-contained jobs, the git write guard that refuses
  commits and pushes by default, the `--read-only` file policy for investigation jobs,
  `start --gpu` to give a GPU measurement job the host's GPU device nodes,
  and the security and
  token rules.
---

# DeepSeek Background Offload — delegating work from other LLMs

This skill lets an agent whose own tokens are expensive (Claude, Gemini, ChatGPT/Codex)
push work **into a DeepSeek Harness session that runs in the background** and report back a
short text result. The DeepSeek side does the reading, scanning, grepping, drafting and
verifying; the calling model pays only for the prompt and the report.

> **The user can watch and steer a job in the web GUI.** Each job is a real DSH session persisted
> to the shared session store (`DSH_HOME`, default `~/.dsh`), so its row appears in the DeepSeek
> web GUI at `http://127.0.0.1:3080` under the project folder it ran in. While the job worker is
> alive the row reports running, its transcript advances without a reload, a message sent from the
> row reaches the running agent, and the row's Stop button cancels the job. Once the job settles,
> a message from the row resumes the same session in the GUI exactly once. See "Following a
> running job" below.
>
> **Paths in this skill are relative to this package**, which is an `.agents/` tree. A project
> either links those entries into its own `.agents/` (then `.agents/mcp-deepseek/server.cjs` is that
> project's path), or vendors the whole repository as a submodule — usually
> `.agents/deepseek-offload/` — and prefixes every path here with it. `install.sh` wires the bridge
> into the project's agent config and the DSH profiles; `doctor` reports whether everything is
> connected.

---

## Following a running job

**The row follows the whole job life.** A job worker publishes liveness where the GUI reads
it without knowing the job store: `$DSH_HOME/offload-workers/<jobId>.json` holds its pid, kernel
start time, session id and update-socket path, and the worker removes it at settle. The GUI's
session controller treats the row as running while that pid is alive (a dead pid, a rebooted
start time, or a removed file does not count), falls back to its durable write-recency rule
otherwise, and follows the session log and the live frame channel through `fork/live-sync` and
`fork/live-writer`.

- The row **is** in the sidebar under the project folder: the session list enumerates the durable
  store, and `dsh-workspace-attach` files the job's session into that Workspace.
- The row reports **running** for a silent tool call longer than the write-recency window, and
  returns to idle within a few seconds of the worker exiting or being killed.
- The transcript advances **without a reload**: `follow` reads the child's durable appends, and
  the frame channel carries its live Assistant text and tool calls.
- **A message sent from the row reaches the running job** over the worker's update socket (the
  same mechanism as `update`), never by starting a second agent. The row's request id rides
  along into the Session control inbox, so `fork/job-control` submits the durable user message
  with that identity and the GUI shows one message, not the composer echo plus a copy. The socket
  must therefore reach a Harness that loads `fork/job-control` (the bridge does by default).
- The row's **Stop** sends a bare cancel over that socket: the worker settles, the row leaves
  running, and the job tree exits. `cancel` from the CLI does the same and the row shows it.
- **After the job settles**, a message from the row resumes the session as a normal GUI-hosted
  session; the old worker is gone, so exactly one writer remains.

`update` and `cancel` from the CLI are visible in the same row: a steered message appears in its
transcript, and a cancel moves it out of running. `resume` starts a new worker on the same session
id, so the row runs again. `start` / `status` still print the session id, and
`scripts/session-tail.mjs` follows the run from the durable log when no GUI is open.

Follow a run from the durable log — append-only Zstandard, one frame per append, JSONL inside —
which `scripts/session-tail.mjs` walks for you. It reads the newest log generation of that Session
directory (`session.v3.jsonl.zstd` on a current Harness, `session.jsonl.zstd` on the first one), and
`--watch` prints the Assistant text the Harness publishes on the live frame channel beside it;
`--no-text` keeps the activity lines only.

```sh
TAIL=.agents/skills/deepseek-offload/scripts/session-tail.mjs
node "$TAIL" <jobId> --lines 20    # newest tool calls, steps and messages
node "$TAIL" <jobId> --watch       # stream Assistant text until the job settles, then print state
```

These lines are for diagnosing a job past its time box or one that looks stuck. Do not read them to follow a
healthy job and do not relay them to the user or into an orchestrator's context: wait for the completion notice
(below) and report the result. The GUI is the primary view while it is open; `session-tail.mjs` still works
when no GUI is open at all.

**Steering and usage (needs the Harness `fork/job-control` plugin).** The bridge loads `fork/*` overlays
into each ACP child unless `DSH_OFFLOAD_FORK_OVERLAYS=0`. Then:

```bash
STEER=.agents/skills/deepseek-offload/scripts/session-steer.mjs
node "$STEER" <jobId> "also cover the retry path"   # delivered at the job's next step
node "$STEER" <jobId> --usage                       # tokens held by the job (after its last reply)
```

Without the plugin the message is written but never read, and `--usage` finds no snapshot.

> [!IMPORTANT]
> **Token Economics: Never Poll or Tail in Tight Loops**
> Do NOT repeatedly invoke `session-tail.mjs`, `status`, or `result` in tight consecutive tool loops. Each
> orchestrator tool call and response dumps hundreds of tokens into the context window, rapidly inflating costs.
> Instead:
> 1. **Estimate realistic execution times**:
>    - Rust build / link: ~1–2 minutes.
>    - Benchmark scoring (`eval_digital.py`): ~2–3 minutes.
>    - Full multi-increment worker run: ~5–10 minutes.
> 2. **Set a timer to wait**: Use the orchestrator's `schedule` tool with `DurationSeconds=<estimated_seconds>`
>    (or `wait --timeout-ms <N>`) and conclude your turn so the model sleeps until the timer fires.
> 3. Read the result when the background process wakes you or the timer expires; do not read job detail to
>    follow a healthy job.

### Universal background wait pattern: push-back instead of polling

Every orchestrator with background shell capability can turn `wait` into a real completion
callback: launch the command in the background and the runner re-invokes the session when its
process exits, so no orchestrator turn is spent polling. Claude Code's `Bash` tool does this with
`run_in_background: true`; Antigravity/Gemini do it with a background `run_command` task plus
reactive wakeup; any runner that can detach a shell and notify on exit behaves the same way. Use
it for every job, whether or not the caller has other work while the job runs.

> [!IMPORTANT]
> **One background waiter per job. Never wait on several jobs in one background command.**
> The runner notifies the session only when the background *process* exits. A
> `for j in job1 job2; do wait $j; done` loop exits only after the **last** job settles, so a job
> that finished first sits unreported: the orchestrator does not notice it, and the user has to ask
> (observed 2026-10-25: an install-path job finished at 3 min, unnoticed while the same loop waited
> on a 40-min job). Start one backgrounded `wait` per job, in the same turn, and each completion
> wakes the session as it happens.

```sh
# One background command PER job (run_in_background: true / background command), all sent in one turn:
node .agents/skills/deepseek-offload/scripts/dsh-offload.mjs wait <jobId1> 2>&1 \
  | sed -n -e '/^dsh-offload:/p' -e '/--- result ---/,$p' | cut -c1-2600 | head -50; rc=${PIPESTATUS[0]}; echo "wait exit=$rc"; exit $rc
# ...and a second, separate background command:
node .agents/skills/deepseek-offload/scripts/dsh-offload.mjs wait <jobId2> 2>&1 \
  | sed -n -e '/^dsh-offload:/p' -e '/--- result ---/,$p' | cut -c1-2600 | head -50; rc=${PIPESTATUS[0]}; echo "wait exit=$rc"; exit $rc
```

Why this shape:

1. **Zero Assistant Turns**: each waiter runs entirely in the background shell until its job
   settles, triggering one reactive wakeup per job instead of wasting turns polling
   `manage_task(status ...)` or `result`.
2. **Filters Heartbeat Noise**: `sed -n '/--- result ---/,$p'` strips the intermediate
   `waiting running 15s...` progress messages, delivering only the clean deliverable. The
   `/^dsh-offload:/p` clause and the `wait exit=` line keep the runner's own errors and exit code:
   without them a pipeline exits with `head`'s status, so a failed `wait` (for example an unknown
   job id) "completes" with empty output and exit 0 (observed 2026-11-07); `exit $rc` hands the
   runner's code to the background notification. `wait` exits 0 (job done) or 1 (job failed, or
   unknown id) once the job settled, 2 when it gave up while the job still runs: a `2` is not
   "job ended", start a new waiter; and 3 when the job is **stalled** (see "No-progress
   watchdog" in §5): read `status`, then `cancel` and `resume` it, or start a new waiter. Without `--timeout-ms` it waits as long as the job itself may
   run (the job's own `--timeout-ms`, from its off-peak wake for a deferred job, plus 2 minutes);
   pass `--timeout-ms` only to give up sooner. `status` and
   `result` exit 1 on an unknown id. A job id the caller's own store lacks is looked up in the
   machine-wide job index (`~/.local/state/dsh-offload/job-index.jsonl`, or `$DSH_OFFLOAD_INDEX`),
   so a waiter launched from another directory than the one `start` ran in still finds its job.
3. **Guards Against Context Inflation**: `cut -c1-2600 | head -50` bounds line length and line
   count, protecting the context window.
4. **Parallel Fan-Out without blind spots**: one waiter per job means every job reports the moment
   it settles; a short job is never hidden behind a long one. Act on each result as it arrives (review
   its diff, start the dependent step) instead of holding it until the slowest job ends.
5. **Runner-Agnostic**: this works across agent runners with background shell capabilities — Claude
   Code (`run_in_background: true`), Antigravity/Gemini (`run_command` background tasks with
   reactive wakeup), and equivalents — not just Claude Code. The DeepSeek Harness and the MCP
   bridge only supply the blocking `wait` being wrapped; the callback comes from the runner.
6. **Every `start` gets its waiter**: when a job is started later in the session, start its own
   backgrounded `wait` in the same turn. Never extend or reuse an existing waiter for a new job.

Still prefer plain fire-and-forget `start` (no `wait` at all) when there **is** other orchestrator
work to do meanwhile — see "Non-blocking dispatch" in the project `AGENTS.md` §7. Reach for the
backgrounded `wait` only when the next useful thing really is "be told when this finishes."

## 1. When to offload, and when not to

| Offload to DeepSeek (path A or B) | Keep it in your own context |
| :--- | :--- |
| Repo-wide audits, greps, "find every place X happens". | Anything needing *this* conversation's context or the user's intent. |
| Reading long logs, test output, PDFs, or images (vision). | Decisions the user must make (architecture, licensing, priorities). |
| Small precise edits — via the blocking `deepseek_agent` tool. | Work that needs your file-edit tools on uncommitted, mid-edit state. |
| Drafting docs, notes, changelog prose, translations. | Secrets handling, credential rotation, production deploys. |
| Bulk mechanical refactors with a verifiable check (build/test). | Git history rewrites, PR stacking, anything irreversible. |
| Independent workstreams that can run in parallel (fan-out). | |
| Long-running experiments (benchmarks, repeated test triage). | |

When the project's `CLAUDE.md`/`AGENTS.md` carries the managed block
`deepseek-offload: orchestrator rule`, that rule is unconditional and takes precedence over this
table's rule of thumb.

Rule of thumb: **if the work produces more intermediate text than final text, offload it.**

---

## 2. Architecture

```
Claude Code / Gemini / Codex / any MCP client
        │  (path A) MCP over stdio            (path B) shell
        ▼                                            ▼
 .agents/mcp-deepseek/server.cjs  ◄── .agents/skills/deepseek-offload/scripts/dsh-offload.mjs (background job runner)
        │  spawns `dsh --profile acp`
        ▼
 DeepSeek Harness agent, model deepseek-flash
        │  session persisted to DSH_HOME
        ▼
 ~/.dsh/sessions/<cwd-slug>/<session-uuid>/  ──►  web GUI session list
```

- The bridge is zero-dependency CJS speaking MCP (JSON-RPC 2.0, NDJSON) on stdin/stdout.
- It spawns `dsh --profile acp` from `DSH_ROOT` (default `~/deepseek-harness`).
- It shares `DSH_HOME` with the web GUI, which is what puts every session in the GUI's
  session list. The worker's liveness file under `$DSH_HOME/offload-workers` is what makes the
  GUI report that foreign session running, follow it, and route a prompt or a stop to it.

---

## 3. Model and thinking effort

The default model is pinned in the profile patch layer (`~/.dsh/profiles/acp/cordis.patch.yml`),
and the default thinking effort is the provider's (`high`). A job may pick both for itself:
`start --model deepseek-flash --effort none|low|high|max` (also on `resume`, which
otherwise inherits the original job's), or `model` / `reasoningEffort` on `deepseek_agent`. A wrong
value fails before a job is recorded. Match the effort to the job's difficulty:

| Work | Setting |
| :--- | :--- |
| Mechanical edits, renames, formatting, finishing passes, log/file summaries | `--model deepseek-flash --effort low` (or `none`: no thinking at all) |
| Normal feature passes, tests, ordinary bug fixes | `deepseek-flash`, `--effort high` (the default) |
| Hard root cause, design, a fix that failed before | `deepseek-flash`, `--effort max` |

**deepseek-v4-pro is blocked** (owner ruling 2026-11-07, "Never use deepseek-v4-pro"): the
allow-list in `.agents/mcp-deepseek/model-policy.cjs` holds only `deepseek-flash`, and every id with
a `pro` segment (`deepseek-v4-pro`, `deepseek-official/deepseek-v4-pro`, any case) is refused by
`start`, `resume`, `deepseek_agent`, `install.sh --model` and `DEEPSEEK_OFFLOAD_MODEL`, with exit 1
before any job is recorded. A `resume` of a job recorded on v4-pro runs on `deepseek-flash` and says
so on stderr; the bridge also moves any session (a resumed one, or a hand-edited profile pin) off a
pro model before its first prompt, and refuses the job if it cannot. `doctor` reports the block as
`ok  pro model block`.

**Cost:** higher effort spends more output tokens on thinking, so `max` is for the job that needs
it, not a default.

How it is applied: the bridge sets ACP `session/set_config_option` (`model`, then
`reasoning_effort`) on the session before its first prompt, the per-session switch the Harness
owns; a model switch (and every resume) also loads a `--patch` overlay
(`$DSH_HOME/offload-models-*.cordis.yml`) that declares the allowed ids, because the installed
catalog lists only the pin. `none` maps to the Harness's
`off`. The request then carries `thinking: {type: disabled}` for `none`, or
`thinking: {type: enabled}` with `output_config: {effort}` otherwise (the Harness speaks the
Messages endpoint). The result's `ModelSelection:` line, shown as `applied` in `status`, is what the
session actually ran on.

`deepseek-flash` is the current name of DeepSeek-V4.1-Flash, which
supports vision, so offloaded jobs can read images directly (the same model `read_image_vision`
uses). The legacy ids `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` still resolve to it
today, but they name retired models. Verify before relying on it:

```sh
node .agents/skills/deepseek-offload/scripts/dsh-offload.mjs doctor
# ok  acp profile patch — model=deepseek-flash
```

---

## 4. Path A — MCP tools (interactive, blocking)

Three tools, exposed by `.agents/mcp-deepseek/server.cjs`:

| Tool | Arguments | Returns |
| :--- | :--- | :--- |
| `deepseek_agent` | `prompt` (required, self-contained), `cwd` (optional absolute), `mcpConfig` (optional path), `model` (optional, only `deepseek-flash`; pro ids are refused), `reasoningEffort` (optional `none`\|`low`\|`high`\|`max`; section 3), `resumeSessionId` (optional; continue that persisted session through ACP `session/resume` instead of starting a fresh one — it must not be running elsewhere and `cwd` must be its original directory) | The child's final text, prefixed with `stopReason`, elapsed ms, `session=<id>`, the MCP servers attached, and the `ModelSelection:` it ran on. |
| `deepseek_list_sessions` | `cwd` (optional absolute) | `- <sessionId>  cwd=…` lines for the shared store. |
| `deepseek_mcp_servers` | `mcpConfig` (optional path) | Which MCP servers a delegation would receive, how each translates, and what was skipped. |
| `deepseek_update_session` | `sessionId` (required, from `deepseek_agent`'s result), `message` (optional) | Steers, or stops, a session that is **still running** in this same bridge process — see "Steering or cancelling a running session" below. Errors if the session already finished. |

`deepseek_agent` **blocks** until the child finishes (default timeout `DEEPSEEK_MCP_TIMEOUT_MS`,
15 minutes). Use it for a short inline answer; use path B when the caller has other work to do
meanwhile.

### Steering or cancelling a running session

If a `deepseek_agent` call is taking a session in the wrong direction, you don't have to wait for
it to finish and re-delegate from scratch. From a **second, concurrent tool call** while the first
is still in flight, call `deepseek_update_session` with the session id (printed early via a
progress notification, before the final result):

- **With `message`:** interrupts the current turn (`session/cancel`), then re-prompts the **same
  session** with your message — conversation history and work so far carry over, and the eventual
  `deepseek_agent` result includes text from both turns. Use this to redirect.
- **Without `message`:** interrupts the current turn with no follow-up prompt, so the session
  closes normally and `deepseek_agent` returns with `stopReason=cancelled`. Use this to stop a run
  outright.

Only works while that exact bridge process still holds the session open; once it's finished (or
belongs to a different bridge process — e.g. a path B worker's private bridge), you get a clear
error instead of a silent no-op.

**Client wiring is already done in this workspace** — no setup step remains:

- Claude Code: registered as `deepseek` in the project's `.mcp.json` (see that file for the exact
  entry). Its path resolves through `${PROJECTS_ROOT}`, which must be set in Claude Code's global
  `~/.claude/settings.json` `env` block (or the launching shell), the same way `DOCS_API_KEY`
  resolves the `docs` entry.
- Antigravity/Gemini CLI: registered in `.agents/mcp_config.json`.
- Codex CLI / other clients: `codex mcp add deepseek -- node <path-to-server.cjs>`, then confirm
  with `codex mcp list`.
- Details on both configs: [bridge README](../../mcp-deepseek/README.md).

**ChatGPT (web/desktop) can't reach this bridge** — it can't spawn local stdio servers. Offload
from ChatGPT only via a shell-capable agent on this host (path B) or a remotely hosted MCP
endpoint, which this bridge doesn't provide.

---

## 5. Path B — Background jobs (fire-and-forget, preferred for real work)

`.agents/skills/deepseek-offload/scripts/dsh-offload.mjs` is an MCP *client* for the same bridge: it starts a detached worker that
owns one `deepseek_agent` call, with job state in `scratch/dsh-offload/jobs/` (git-ignored,
docker-ignored — rule 05).

```sh
OFF=.agents/skills/deepseek-offload/scripts/dsh-offload.mjs

node "$OFF" doctor                       # verify bridge, DSH_HOME, model, MCP config, job store
node "$OFF" window                       # is DeepSeek pricing peak or off-peak right now?
node "$OFF" start "<self-contained task>" --cwd "$PWD" --label audit-licensing
node "$OFF" start "<investigation, nothing may change>" --read-only --label root-cause
node "$OFF" start "<CUDA/Vulkan/wgpu measurement>" --gpu --cwd "$PWD" --label gpu-bench  # sees the real GPU
node "$OFF" start "<batch job>" --cwd "$PWD" --defer-to-off-peak --detach  # wait for half price
node "$OFF" start --prompt-file task.md --cwd "$PWD" --label from-file     # long prompt from a file
node "$OFF" start - --cwd "$PWD" < task.md                                 # prompt from stdin
node "$OFF" status  <jobId>
node "$OFF" result  <jobId>
node "$OFF" guard   <jobId>               # did the job try to commit or push, and where did it land?
node "$OFF" update  <jobId> "<new information / corrected direction>"   # plain text only
node "$OFF" update  <jobId> -f note.md    # any text with backticks: from a file (or `- < note.md`)
node "$OFF" cancel  <jobId>               # stop outright, no redirect
node "$OFF" resume  <jobId> ["<extra>"]    # continue an interrupted job's session in a new job
node "$OFF" resume  <jobId> -f extra.md   # extra instructions with backticks: from a file (or `- < extra.md`)
node "$OFF" wait    <jobId>                 # as long as the job may run; exit 2 if still running, 3 if stalled
node "$OFF" list    --all
node "$OFF" sessions --cwd "$PWD"        # sessions in the shared store the GUI lists
node "$OFF" mcp-servers --mcp-config "$PWD/.mcp.json"   # which MCP tools the child would get
```

> [!IMPORTANT]
> **Pass multi-line text, and any text with a backtick, with `--prompt-file FILE` (or `-f FILE`),
> never as a quoted shell argument.** This holds for all three commands that take text: `start`'s
> prompt, `resume`'s extra instructions and `update`'s message. A prompt that contains backticks or a fenced code block (`` ``` ``) is evaluated by
> bash **before** the runner ever sees it: every backtick span is executed as command substitution
> and replaced by its output, so the child receives a mangled prompt and the shell may run commands
> you never intended. Write the prompt to a file and pass its path, or pipe it on stdin with `-`:
>
> ```sh
> node "$OFF" start --prompt-file task.md --label safe   # or: -f task.md
> node "$OFF" start - < task.md                          # or: no prompt argument, piped stdin
> node "$OFF" resume <jobId> -f extra.md                 # or: resume <jobId> - < extra.md
> node "$OFF" update <jobId> -f note.md                  # or: update <jobId> - < note.md
> ```
>
> `--prompt-file <path>` reads the file as UTF-8 and trims it; a missing file fails with
> `prompt file not found: <path>` (exit 1) before any job is recorded. `-` (or an empty prompt with a
> non-interactive stdin, `start` only) reads the prompt from stdin; `resume` and `update` read stdin
only for an explicit `-`. Text given both as an argument and with `--prompt-file` is refused (exit 1). `deepseek-offload.mjs` is an alias symlink of
> `dsh-offload.mjs` — either name runs the identical runner.

| Command | Behaviour | Exit code |
| :--- | :--- | :--- |
| `doctor` | Checks node, bridge, `DSH_HOME`, model patch, the pro model block (`deepseek-v4-pro` refused, pin not pro), MCP config, job-store writability, workspace grouping, `resume` support (the bridge's `--probe` reports `resumeSessionId` and the Harness ACP agent advertises `session/resume`), and whether every project entry still matches the package. | `0` ok, `1` fail |
| `window` | Reports whether DeepSeek pricing is peak or off-peak right now, and when it next flips — see "Off-peak planning" below. | `0` |
| `start` | Writes the job, spawns the worker, waits up to `--wait-session-ms` (default 25000) for a session id. The prompt comes from the positional argument, from `--prompt-file FILE` / `-f FILE`, or from stdin (`-`, or no prompt argument on a non-interactive stdin); use the file/stdin forms for anything multi-line. `--detach` returns instantly. `--read-only` pins the job to the Harness's read-only file policy, so it cannot modify a file; `--allow-git-write` lifts the git write guard instead, and the two are mutually exclusive. `--gpu` binds the host's GPU device nodes into the job's sandbox (section 8). `--defer-to-off-peak`: if pricing is currently peak, the worker sleeps until off-peak before it does anything else (job sits in `state: scheduled`, cancelable the whole time); a no-op if already off-peak. `--timeout-ms N` (default `DEEPSEEK_MCP_TIMEOUT_MS`, 15 min) is a wall-clock cap from `startedAt` (from the off-peak wake for a deferred job), boot included: shortly before it the worker cancels the session (keeping its partial answer) and, if the turn does not end, kills the bridge and its `dsh` child, then records `state: timed_out`, `stopReason: wall_timeout`. Files the job wrote stay in its cwd; `resume` continues the session. `--stall-ms N` and `--on-stall flag\|cancel\|resume` set the no-progress watchdog (below). | `0` |
| `status` | Job state, session id, elapsed time, the watchdog setting, and a `STALLED` line when the job runs without progress (`--json`: the `stall` object); `--log` adds the worker log. | `0` |
| `result` | Final report text, then the deterministic failure-triage block when the job ended in error (a code rule matches the recorded error and names the next step; it never resumes anything). A `timed_out` or `stalled` job's text is its partial answer, then the stop line. `--json` carries the structured result. | `0` done, `1` error, timed_out or stalled, `2` still running |
| `guard` | The job's git write guard state, plus any refs a guarded push landed in the sandbox instead of the real remote. | `0` |
| `update` | Relays new information (the trailing text, `--prompt-file FILE` / `-f FILE`, or `-` for stdin) to a **running** job's live session via a per-job Unix socket, interrupting and redirecting it (same mechanism as `deepseek_update_session`, over IPC since the worker is a separate detached process). The socket sits next to the job record; when that path would pass the 108-byte Unix socket limit (a deep checkout such as a 4genthub seat worktree), it goes to `$XDG_RUNTIME_DIR/dsh-offload/` or `/tmp/dsh-offload-<uid>/` instead, and the job record's `socketPath` names it. Fails clearly if the job isn't running, the session isn't discovered yet, or the worker is gone. | `0` delivered, `1` failed/rejected |
| `cancel` | Stops a running job outright — no redirect. Tries the same graceful socket path as `update` (bare cancel, no message) first, so the worker settles to `state: cancelled` on its own; falls back to killing the worker's process group and its bridge's (`bridgePid`; `SIGTERM` then `SIGKILL`) if the socket is unreachable, or if the session accepted the cancel but the job has not settled 15 s later (a hung session, the usual case after a stall). Idempotent — cancelling an already-finished job just reports its state. | `0` always (idempotent) |
| `resume` | Continues a finished, failed, or interrupted job's DeepSeek session in a **new** job through ACP `session/resume`: same session id, conversation history, `cwd`, git write guard, and file policy. The first turn tells the agent its run was interrupted, to re-check the workspace for partial edits, and to finish the original task; trailing text, `--prompt-file FILE` / `-f FILE`, or `-` (stdin) is appended as extra instructions. Refuses a job that is still active (worker alive) or never recorded a session id; `--session ID --cwd DIR` resumes a session found with `sessions` that has no job record. The new job records `resumeOf`, the original `resumedBy`. | `0` launched, `1` refused |
| `wait` | Prints the job header at once — session id included — then polls until the job settles, with one line per state change and a heartbeat every 15s, and prints the result. Without `--timeout-ms` it waits until the job's own wall-clock timeout + 2 min. It runs the stall check every 10 s and stops at the first stall, printing a `STALLED` line. `Ctrl-C` stops waiting, not the job. | as `result`; `2` when it gives up with the job still running; `3` when the job is stalled (still running without progress, or ended `stalled`) |
| `list` | Recent jobs, newest first; `--all` for every job. | `0` |
| `sessions` | Raw session list for the shared store. | `0` |
| `mcp-servers` | Resolves what MCP servers a job would receive, without running one. | `0`, `1` on bad config |

### No-progress watchdog

A live worker process is not evidence that its job progresses (job-20261208-050223-804f:
the session's turn ended `aborted: disposed` at 04:05 UTC, yet the worker, `status running`
and the backgrounded `wait` stayed up for an hour). Every running job is checked for progress:

- **Progress** is a new record in the session log (assistant message, tool call, step end, …),
  a new frame on its live stream channel (streamed reasoning or text), or a bridge progress
  notification. The job is **stalled** when none arrives for `--stall-ms N` (default 900000 =
  15 min; `0` turns the watchdog off).
- **A long tool call is not a stall**: when the log's last open record is a `tool/call` and a
  process started since that call is still alive under the job's bridge (a build, a test run),
  the job is reported `quiet … bash call running` instead.
- **A turn that ended without the job settling** (the log ends with `turn/end`) is a stall
  after 2 minutes, whatever `--stall-ms` says.
- `status` prints `STALLED   17m without progress since <time>: <reason>`; `wait` prints the
  same line and exits **3**, so the orchestrator is woken. The worker records `stalled` on
  the job (cleared again if progress resumes).
- `--on-stall flag` (default) only reports. `--on-stall cancel` stops the turn (cancel, then
  kill the bridge and its `dsh` child) and ends the job `state: stalled`, `stopReason: stalled`,
  its partial answer and files kept. `--on-stall resume` does the same, then resumes the
  session once as a new job with `--on-stall cancel`, so a second stall stops instead of
  looping; `wait` on the first job prints `resumed   once as <jobId>`.
- `resume` inherits the source job's `--stall-ms` and `--on-stall` unless given.

Every command accepts `--json`. Flags by command: `--cwd DIR` (start, resume, sessions),
`--mcp-config FILE` (start, resume, mcp-servers), `--label NAME`, `--timeout-ms N`,
`--stall-ms N` and `--on-stall POLICY` (start, resume; `wait` takes `--timeout-ms` too), `--read-only` / `--allow-git-write`
(start, resume), `--gpu` (start, resume; a resumed `--gpu` job keeps it), `--session ID` (resume), `--prompt-file FILE` / `-f FILE` (start, resume, update),
`--permission allow|reject`, `--detach`, `--wait-session-ms N`, and `--defer-to-off-peak`
(start only), `--all` (list, sync-workspace), `--dry-run` and `--wait-ms N`
(sync-workspace), `--log` (status), `--tz IANA_NAME` (window), and `--model ID` / `--effort LEVEL` (start, resume;
section 3). Any other flag is
rejected with `` unknown flag --X for `<command>` ``; the per-command list lives in
`scripts/lib/cli-flags.mjs`.

Do not send the user a status line when a job starts. The `session` id from `start`/`status` goes in the
final report, verbatim, when the user may need it; the GUI shows it as a running row under the project folder
while the worker is alive, with live progress. Jobs are detached: they keep running after the launching
session ends.

**Token Economics Warning for Following Jobs:**
Do NOT continuously invoke `session-tail.mjs`, `status`, or `wait` across back-to-back assistant turns. Polling every few seconds burns excessive tokens in context.
Instead:
- **Estimate duration**: Think through the computational cost (e.g., Rust compilation: ~1–2 min, benchmark test suite: ~2–3 min, worker implementation & refactoring: ~5–10 min).
- **Set a timer**: Call `schedule` with `DurationSeconds=<seconds>` and end your turn to sleep until notified.
- **Inspect**: Run `result <jobId>` after the completion notice or the timer; `session-tail.mjs` only to diagnose a job past its time box.

**Parallel fan-out:** start one job per independent workstream, then `wait` on each. Session ids
are attributed by diffing the session list against pre-existing ids, so concurrent jobs don't
steal each other's sessions.

### Off-peak planning

DeepSeek halves its price outside peak hours (01:00-04:00 and 06:00-10:00 UTC, Monday-Friday;
all of Saturday/Sunday is off-peak) — [api-docs.deepseek.com/quick_start/pricing](https://api-docs.deepseek.com/quick_start/pricing).
At the token volume of a single interactive delegation the difference is fractions of a cent and
not worth planning around; it matters for **large recurring batch work** (a nightly repo-wide
audit, a big multi-file migration).

```sh
node "$OFF" window                                    # peak or off-peak right now, and when it flips
node "$OFF" window --tz Asia/Ho_Chi_Minh --json        # in a specific timezone, machine-readable
node "$OFF" start "<big batch task>" --defer-to-off-peak --detach --label nightly-audit
```

`--defer-to-off-peak` is a no-op if pricing is already off-peak when `start` runs. If it's
currently peak, the job is written as `state: scheduled` with `deferredUntil` (shown by `status`),
the worker sleeps until that instant with **no bridge or DeepSeek session opened yet** — so
`cancel` still works the whole time (it force-kills the sleeping worker directly, since there's no
live session to gracefully interrupt) — then flips to `running` and proceeds exactly like a normal
job. `update`/`result`/`wait` all recognize `scheduled` as "not finished yet," same as
`starting`/`running`.

The window math is pure and self-contained (`isPeakAt`/`nextPeakStart`/`nextOffPeakStart` in
`dsh-offload.mjs`) — no dependency on system timezone for the underlying decision, only for
`window`'s human-readable display (`--tz`, default: system timezone via `Intl`).

### Real spend: account balance snapshots

Token counts times a rate table miss peak pricing and other consumers of the key. The real spend
comes from DeepSeek's only account endpoint, `GET /user/balance`
([api-docs.deepseek.com/api/get-user-balance](https://api-docs.deepseek.com/api/get-user-balance)):

```sh
node "$OFF" balance                                   # balance per currency (total, granted, topped_up)
node "$OFF" balance --json                            # the same, machine-readable
node "$OFF" balance --snapshot ~/ledger/balance.jsonl # also append one line per currency:
#   {"at":"<ISO UTC>","is_available":true,"currency":"USD","total_balance":"20.17","granted_balance":"0.00","topped_up_balance":"20.17"}
```

The key is `DEEPSEEK_API_KEY`, resolved as dsh resolves it (`$DSH_HOME/.credentials.yaml` `refs`,
the environment, `<cwd>/.env`, `$DSH_HOME/.env`); it is never printed or written. Exit 1 on a
missing key or HTTP/auth failure, 4 when DeepSeek reports `is_available: false`.

Caveats for whoever differences the snapshots:

- `total_balance(t0) - total_balance(t1)` is the **account-wide** spend in that window: every
  consumer of the account at real prices, peak included. It is not one job's cost when several
  run at once.
- A top-up raises the balance. The caller must exclude it: subtract the rise in
  `topped_up_balance` (and a rise in `granted_balance`) between the two snapshots.

---

## 6. Giving the DeepSeek child the same MCP servers you have

A child starts with **no MCP tools** unless you forward a config — the caller's own client-shaped
file (e.g. `.mcp.json`), which the bridge mounts into the DeepSeek session:

```sh
node "$OFF" start "<task that needs docs>" --mcp-config "$PWD/.mcp.json" --label pdf-job
node "$OFF" mcp-servers --mcp-config "$PWD/.mcp.json"   # dry run: what will be forwarded
```

Tools then reach the child as `mcp__<serverName>__<tool>` (e.g. `mcp__docs__extract_document`).
Resolution order: `--mcp-config` flag / `mcpConfig` argument, then `DEEPSEEK_MCP_CONFIG`, then none.

| Config entry | Forwarded as |
| :--- | :--- |
| `{command, args, env}` | stdio declaration; a bare `command` is resolved against `PATH`. |
| `{type: 'http', url, headers}` | Streamable HTTP declaration. |
| `{type: 'sse', …}` | Rejected — only stdio and Streamable HTTP are supported. |
| `${VAR}` in any string | Expanded from the bridge's environment; unset aborts the call, naming the variable. |
| Server named `deepseek`, or args pointing back at the bridge | Skipped — a child can never delegate to itself. |

Because secrets stay in the environment (e.g. `Authorization: Bearer ${DOCS_API_KEY}`), export
them in the shell that launches the MCP client — same requirement Claude Code has.

---

## 7. Writing a prompt the child can actually execute

The child is a **fresh agent with no memory of your conversation**, working in the same workspace
with its own tools. Treat the prompt as a self-contained work order. Templates:
[references/prompt-templates.md](references/prompt-templates.md).

Every job prompt must contain:

1. **Objective** — one sentence, imperative.
2. **Scope** — exact paths, `cwd`, and what is out of bounds.
3. **Method** — the commands/approach you expect.
4. **Output contract** — the exact format you'll parse, and a word budget.
5. **Write policy** — "read-only" or "write only under `scratch/`", and where.
6. **Evidence rule** — "cite files/commands you actually ran; mark anything unverified".
7. **Git policy** — "report the change; do not commit, push, tag, or rewrite history". This one is
   enforced, not merely asked: see the guard in §8.
8. **For an investigation, no write policy at all** — dispatch it with `--read-only` and let the
   file policy say it, rather than writing "do not edit files" and hoping. See §8.

Keep the return small — ask for findings, not a transcript. The bridge opens a **new session per
call**: a follow-up is a new job that receives the previous report; a human can continue the
original session in the GUI.

**Repo-wide rules go in the project rules file, not in the prompt.** Anything every job in a
repository must follow (build commands, branch and commit policy, review rules, files to read
first) belongs in `.agents/offload-rules.md` at the repository top level, which every job is told
to read before its task (next section). The prompt then carries only this job's objective, scope,
method and output contract. A rule pasted by hand into each prompt is missed sooner or later, and
the job that missed it is redone.

### Project rules file

- **Convention:** `<git toplevel of the job's --cwd>/.agents/offload-rules.md`. A linked worktree
  resolves to its own top level (`git rev-parse --show-toplevel` from the cwd), so a job reads the
  copy on its own branch.
- **What the runner does:** when the file exists, `start` and `resume` (Path B) prepend one line to
  the prompt the child receives, followed by a blank line:
  `Before anything else, read <absolute path> in full and follow it; it is this project's contract for every job.`
  The file's content is not pasted; the child reads it. No file: the prompt is sent unchanged, byte
  for byte. `resume` checks again and points at the file's current content.
- **Opt out for one job:** `--no-project-rules` on `start` or `resume` (a resumed job inherits the
  opt-out of the job it continues).
- **Where it shows:** the job record keeps `projectRules: { path, sha256 }` of the content the run
  was pointed at; `status` and the `result` header print it on a `rules` line (`rules  none` or
  `rules  not included (--no-project-rules)` otherwise), and `result --json` carries
  `projectRules`. `doctor [--cwd DIR]` names the file jobs in that directory would read, or none.
- The MCP tool `deepseek_agent` (Path A) sends the prompt as given; name the file in the prompt
  yourself there.

---

## 8. Mandatory rules and safety

- **An investigation job cannot write at all — pass `--read-only`, do not ask.** The flag pins the
  job to the Harness's `read-only` file policy through a `--patch` overlay applied after the profile
  layer, so `fs-sandbox` denies every mutation and the OS sandbox confines shell writes; the result
  carries a `FilePolicy:` line naming the overlay. Without it a job runs `workspace-write`, which
  freely edits anything inside the workspace — a delegated "read-only" investigation has already
  implemented five unrequested fixes under one (2026-09-17, `public/`, later committed as `8a99260`).
  Keep the flag for anything whose deliverable is a diagnosis; it is mutually exclusive with
  `--allow-git-write`, because a commit needs writes.
- **A GPU job needs `--gpu`; without it the job has no GPU at all.** Shell commands in a job run under
  Bubblewrap, whose profile mounts a fresh `/dev`: no `/dev/nvidia*`, no `/dev/dri`, so `nvidia-smi`
  fails with "couldn't communicate with the NVIDIA driver", CUDA (Warp, PyTorch) reports 0 devices,
  and Vulkan or wgpu silently fall back to a software adapter — measurements that differ from the
  owner's machine. `start --gpu` (or `DEEPSEEK_MCP_GPU=1` for the bridge) adds a `--patch` overlay
  on the `sandbox` row that runs `.agents/mcp-deepseek/bwrap-gpu.sh` as the Bubblewrap runner; it
  keeps the profile and file policy unchanged and adds one `--dev-bind` for each of `/dev/nvidia<N>`,
  `/dev/nvidiactl`, `/dev/nvidia-uvm`, `/dev/nvidia-uvm-tools`, `/dev/nvidia-modeset` and `/dev/dri`
  that exists on the host. Nothing else is widened: Vulkan ICD files (`/usr/share/vulkan`,
  `/etc/vulkan`) and the driver libraries are already visible read-only through the profile's host
  root. It composes with `--read-only` and `--allow-git-write`. The job's `FilePolicy:` line ends
  with `; GPU device nodes bound: ...`, and `doctor` has a `gpu passthrough (--gpu)` line. Linux with
  `bwrap` only. A tool that writes a cache under `$HOME` (Warp's kernel cache in `~/.cache/warp`)
  still needs a writable location: in a write job point it at `/tmp` or the workspace
  (`WARP_CACHE_PATH=/tmp/warp-cache`). Under `--read-only` nothing is writable, not even `/tmp`, so
  `wp.init()` fails with EROFS before it counts devices: run Warp jobs without `--read-only`.
- **A delegated job cannot commit or push by default — that is a barrier, not a request.** The
  bridge installs a git write guard before it spawns the job: `core.hooksPath` points at hooks that
  refuse `git commit`, `git commit --amend`, merge commits, and `git push`, and `remote.origin.pushurl`
  points at a per-job bare repository, so a push that bypasses the hooks (`--no-verify`) still cannot
  reach the real remote. The hooks live in `$DSH_HOME/offload-guards/bridge-<pid>/`, nothing is
  written to the repository or to your global git config, and your own global config is still read
  first, so identity and aliases keep working. The job's result carries the state on a `GitWrites:`
  line, and `node "$OFF" guard <jobId>` shows whether it pushed and where. A job that genuinely must
  commit or push needs `--allow-git-write` (or `DEEPSEEK_MCP_ALLOW_GIT_WRITE=1` on a direct
  `deepseek_agent` call) — grant it only with a task that requires it, and still review the diff.
- **Keep personal data out of shared trees.** Point child output at a scratch directory (this
  repository's convention is `scratch/`), never at tracked paths, and never ask a child to commit
  personal data.
- **Never put secrets in a prompt.** No API keys, tokens, `.env` contents. The child can read
  `.env` itself; tell it explicitly not to echo secrets into its report.
- **`DEEPSEEK_MCP_PERMISSION=allow` means the child runs unattended** — every permission prompt is
  auto-accepted, so it can run shell commands and edit files without asking. Use only in trusted
  workspaces; pass `--permission reject` for read-only jobs.
- **Forwarded MCP servers act with your credentials.** Forward the narrowest config that does the
  job — never one with write/billing/deployment authority by accident.
- **Review before you trust.** Run `git status`/`git diff` after any job that wrote files; never
  commit or push a child's work unreviewed, and read it as if a stranger wrote it. A child inherits
  nothing of your rules, so state the project's constraints (gated directories, licensing, publish
  rules) explicitly in the prompt, and scope every write job to the paths it may touch.
- **A child's report is a claim, not evidence — and its commits must not impersonate you.** Verify
  what matters by rerunning the check yourself. Watch for reports that describe verification nobody
  performed ("confirmed against production data" when only a sandbox was touched): ask for the exact
  command and its output instead. When you grant `--allow-git-write`, read the commit you get: the
  author identity, the message, and any `Co-Authored-By` or session trailer must be yours or absent,
  never invented by the child.
- **Delegation isn't a substitute for judgment.** Verify claims that matter; say which parts came
  from a delegated job.
- **Budget.** Default child timeout is 15 minutes. One job = one DSH session = visible to the
  user — don't spam a job per trivial question.

---

## 9. Troubleshooting

| Symptom | Cause and fix |
| :--- | :--- |
| `doctor` FAIL: `bridge supports resume` or `project entries current` | The project runs an older package: `.agents/deepseek-offload/install.sh --update` (see INSTALL.md "Updating an existing project"), then restart the agent so its MCP bridge reloads. |
| `doctor` FAIL: bridge not found | Wrong layout — the runner expects `.agents/mcp-deepseek/server.cjs` beside it, i.e. the submodule checked out whole. |
| Session never appears in the GUI at all | `DSH_HOME` mismatch — GUI and bridge must share `~/.dsh`. |
| Job row is in the GUI but idle, and its transcript never updates | Check that the GUI and the job share `DSH_HOME` and that `$DSH_HOME/offload-workers/<jobId>.json` exists with a live pid; a stale file is ignored, so the row falls back to write recency. Without a GUI, follow the job with `scripts/session-tail.mjs <jobId> --watch`. |
| `dsh --profile acp exited with code …` | `acp` profile not initialized: `cd ~/deepseek-harness && pnpm dsh --profile acp --dump-config`. |
| `ACP request timed out ... initialize (3 of 3 boot attempts)` | `dsh` could not boot while the machine was busy, three times, so no turn ran and no tokens were spent. A boot that times out is repeated by itself, so one failed boot no longer ends a job. Wait for the load to drop and start again, or raise `DEEPSEEK_MCP_INIT_TIMEOUT_MS`. |
| Job `state: error`, worker gone | Worker died (crash/reboot) — read `scratch/dsh-offload/jobs/<jobId>.worker.log`. |
| `wait` times out (exit 2), job still running | Not stuck, and not finished: start a new waiter (drop a short `--timeout-ms`); check `status`, or follow the session log with `scripts/session-tail.mjs <jobId> --watch`. |
| `wait` exits 3, `status` shows `STALLED` | The job made no progress for its `--stall-ms` (or its turn ended without the job settling). Follow the log (`scripts/session-tail.mjs <jobId>`) to see the last activity, then `cancel <jobId>` and `resume <jobId>`; start the next job with `--on-stall resume` to have the runner do that once. |
| Job `state: stalled`, `stopReason: stalled` | `--on-stall cancel` or `resume` stopped it after a stall. Its partial answer is in `result`, its files in the cwd; `resume <jobId>` continues it (with `--on-stall resume` the runner already did, see `resumedBy`). |
| Job `state: timed_out`, `stopReason: wall_timeout` | The job reached its `--timeout-ms` wall-clock cap (boot included). Its partial answer is in `result`, its files in the cwd: `resume <jobId>` continues it, or split the task. |
| Result ends mid-sentence | ACP prompt timeout (`DEEPSEEK_MCP_TIMEOUT_MS`) — split the job or raise it. |
| Job's `FilePolicy:` line says `read-only` and the child reports denied writes | The `--read-only` flag working as intended: the sandbox refused the mutation. Drop the flag only if the job genuinely must change files. |
| `FilePolicy: read-only REQUESTED but its overlay could not be written` | The bridge could not write `$DSH_HOME/offload-read-only.cordis.yml` — treat the job as write-capable and fix the DSH_HOME permissions. |
| `cargo build` in a job fails: `could not create temp file ~/.rustup/tmp/...: Read-only file system (os error 30)`, or `~/.cargo/registry` is read-only | A limit of the Harness sandbox, not of this package, and not a fault: `--read-only` makes everything read-only, and the default `workspace-write` grants writes only under the workspace root (the job's cwd) and `/tmp` (an empty per-command tmpfs under bwrap). `RUSTUP_HOME` and `CARGO_HOME` live in `$HOME`, outside both, and the policy has no setting for extra writable roots (`writableRoots` in the Harness's `dsh-sandbox`). Observed 2026-10-25 with both `--read-only` and plain write jobs in room aa2-rs. Do the build yourself and hand the job the output, or give a write job a self-contained toolchain home inside its workspace (`CARGO_HOME=$PWD/scratch/cargo-home`, which refetches the registry, and `CARGO_TARGET_DIR` under the workspace); a pre-installed `RUSTUP_HOME` cannot be made writable from here. |
| Child reports `fatal: Unable to create '<repo>/.git/worktrees/<name>/index.lock': Read-only file system` in a linked worktree | `workspace-write` grants the job's cwd and `/tmp`, and a linked worktree's git directory is outside its cwd. An `--allow-git-write` job gets it through a `--patch` overlay naming `additionalWritableRoots`, shown on the job's `FilePolicy:` line; that key needs a Harness that has it. Without it, a commit works only if the model retries with `sandbox_permissions`, and it is only offered that retry when the command exits nonzero: `git commit \| head` exits 0 and hides it, so one job commits and the next reports a read-only git dir. Tell the job not to pipe `git commit`. |
| Child reports `git commit refused` / `git push refused` | The guard working as intended. The child must report the change instead; the caller applies it. Pass `--allow-git-write` only when the task genuinely needs to write history. |
| Job report says `GitWrites: UNGUARDED` | The guard could not install (usually `git` missing from the bridge's `PATH`), so nothing was contained — treat the job's git writes as the child's word and check the repository before trusting it. |
| `does not declare image input` on an image job | The pinned id is absent from the `acp` profile's model catalog, which a patch replaces: re-run `install.sh`, then `doctor` (`model accepts images`). |
| `session/new` fails with bare `Internal error` | A forwarded MCP server didn't start — run `mcp-servers --mcp-config <file>` to find which. |
| `references unset environment variable X` | Forwarded config uses `${X}`, bridge's env lacks it — export it in the launching shell. |
| MCP tools missing from the child | No config passed / `DEEPSEEK_MCP_CONFIG` unset, or the server was self-skipped — `mcp-servers` reports both. |

---

## 10. Reference files

- [.agents/skills/deepseek-offload/scripts/dsh-offload.mjs](scripts/dsh-offload.mjs) — background job runner (`scripts/deepseek-offload.mjs` is an alias symlink to it).
- [../../../INSTALL.md](../../../INSTALL.md) — the install runbook: to set this package up in a project, follow it phase by phase instead of assembling the steps from this file.
- [references/prompt-templates.md](references/prompt-templates.md) — copy-paste job prompts.
- [../../mcp-deepseek/server.cjs](../../mcp-deepseek/server.cjs) — the bridge itself.
- [../../mcp-deepseek/git-guard.cjs](../../mcp-deepseek/git-guard.cjs) — the git write guard the bridge installs before spawning a job.
- [../../mcp-deepseek/README.md](../../mcp-deepseek/README.md) — bridge setup and env vars.
- [scripts/lib/](scripts/lib/) — shared helpers the runner imports: `prompt-file.mjs` (read the text of `start`, `resume` and `update` from the arguments, `--prompt-file` or stdin) and `triage.mjs` (the deterministic failure-triage rules).
