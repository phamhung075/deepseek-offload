#!/usr/bin/env node
/**
 * dsh-offload — fire-and-forget background delegation to a DeepSeek Harness agent.
 *
 * This is a thin MCP *client* for the existing bridge at
 * `bridge/server.cjs`. It does not reimplement ACP: it speaks MCP
 * over stdio to that bridge, exactly like an MCP-enabled editor would, so every
 * job it starts is a real DSH session persisted to the shared session store
 * (`DSH_HOME`, default `~/.dsh`) that the DeepSeek web GUI lists — cold: the
 * GUI cannot show a session another process is running.
 *
 * The bridge's `deepseek_agent` tool blocks until the task finishes. This script
 * adds the missing background half: `start` returns a job id immediately,
 * a detached worker process owns the session, and `status` / `result` / `wait`
 * read its job file under `scratch/dsh-offload/`.
 *
 * Zero dependencies. Node >= 18.
 *
 * Usage:
 *   node dsh-offload.mjs doctor
 *   node dsh-offload.mjs window [--tz IANA_NAME]
 *   node dsh-offload.mjs start "<self-contained prompt>" [--cwd DIR] [--label NAME] [--defer-to-off-peak]
 *   node dsh-offload.mjs start --prompt-file FILE|-f FILE   # read the prompt from a file
 *   node dsh-offload.mjs start -                          # read the prompt from stdin
 *   node dsh-offload.mjs resume <jobId> ["<extra instructions>"] | resume --session ID --cwd DIR
 *   node dsh-offload.mjs resume <jobId> --prompt-file FILE|-f FILE|-   # extra instructions from a file or stdin
 *   node dsh-offload.mjs status <jobId>
 *   node dsh-offload.mjs result <jobId>
 *   node dsh-offload.mjs wait   <jobId> [--timeout-ms N]
 *   node dsh-offload.mjs update <jobId> "<new information>"
 *   node dsh-offload.mjs update <jobId> --prompt-file FILE|-f FILE|-   # message from a file or stdin
 *   node dsh-offload.mjs cancel <jobId>
 *   node dsh-offload.mjs list   [--all]
 *   node dsh-offload.mjs sessions [--cwd DIR]
 *   node dsh-offload.mjs sync-workspace [--all] [--dry-run]
 *
 * The GUI groups sessions by Workspace, and only the GUI process may write that
 * account, so every job also queues an adoption request that the
 * `dsh-workspace-attach` web-profile plugin turns into
 * create-Workspace + attachSession. `sync-workspace` replays that request for
 * sessions created before the plugin was installed.
 */

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, specForCommand } from './lib/cli-flags.mjs'
import { readPromptText } from './lib/prompt-file.mjs'
import { resolveModelFlags, describeModelLines, ModelFlagError, isBlockedModel, JOB_MODELS, SAFE_MODEL } from './lib/model-effort.mjs'
import { jobSocketPath } from './lib/job-socket.mjs'
import { jobRunBegin, jobSettleDeadline, jobWallDeadline, stopLeadMs, WAIT_TIMED_OUT_EXIT } from './lib/wait-deadline.mjs'
import { checkJobStall, DEFAULT_STALL_MS, describeStall, jobStallMs, jobStallPolicy, parseStallMs, parseStallPolicy, WAIT_STALLED_EXIT } from './lib/stall-watch.mjs'
import { recordJobStore, lookupJobStore } from './lib/job-index.mjs'
import {
  appendControlLine,
  controlPathForSession,
  publishWorkerLiveness,
  unpublishWorkerLiveness,
} from './lib/worker-liveness.mjs'
import { triageJob, renderTriageBlock } from './lib/triage.mjs'
import { appendSnapshot, BalanceError, fetchBalance, formatBalance, resolveApiKey, snapshotRecords } from './lib/balance.mjs'
import { applyProjectRules, describeProjectRules, findProjectRules, gitTopLevel, PROJECT_RULES_RELATIVE } from './lib/project-rules.mjs'

// ---------------------------------------------------------------------------
// Paths and defaults
// ---------------------------------------------------------------------------
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
// <repo>/.agents/skills/deepseek-offload/scripts -> <repo>/.agents
const AGENTS_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const BRIDGE_SERVER = path.join(AGENTS_ROOT, 'mcp-deepseek', 'server.cjs')
// The project the jobs belong to: the caller's directory. Job records and result
// files live under it, so a project that vendors this repository keeps its own
// job history.
const PROJECT_ROOT = process.env.DSH_BRIDGE_PROJECT_ROOT || process.cwd()
const JOB_ROOT = process.env.DSH_OFFLOAD_JOB_DIR || path.join(PROJECT_ROOT, 'scratch', 'dsh-offload')
const JOBS_DIR = path.join(JOB_ROOT, 'jobs')
const DEFAULT_CWD = process.env.DEEPSEEK_MCP_DEFAULT_CWD || PROJECT_ROOT
const DEFAULT_PERMISSION = process.env.DEEPSEEK_MCP_PERMISSION || 'allow'
const DEFAULT_TIMEOUT_MS = Number(process.env.DEEPSEEK_MCP_TIMEOUT_MS || 15 * 60 * 1000)
const GUI_URL = process.env.DSH_GUI_URL || 'http://127.0.0.1:3080'

/** Fence and sentinel the installer's orchestrator rule carries, so doctor can find it. */
const ORCHESTRATOR_RULE_BEGIN = '<!-- deepseek-offload: orchestrator rule — begin -->'
const ORCHESTRATOR_RULE_SENTINEL = 'THE DEEPSEEK HARNESS IS THE WORKER'

/** Sibling live tailer: the only way to follow a run the GUI cannot stream. */
const SESSION_TAIL = path.join(path.dirname(fileURLToPath(import.meta.url)), 'session-tail.mjs')

/**
 * The command a caller runs to follow one job's session log. A project that
 * links the tailer into its own `.agents/` tree gets the short relative path.
 * @param jobId - job whose session log the caller wants to follow.
 * @returns the shell command to run.
 */
function followCommand(jobId) {
  const linked = path.join(process.cwd(), '.agents', 'skills', 'deepseek-offload', 'scripts', 'session-tail.mjs')
  const shown = fs.existsSync(linked) ? path.relative(process.cwd(), linked) : SESSION_TAIL
  return `node ${shown} ${jobId} --watch`
}
const SESSION_DISCOVERY_TIMEOUT_MS = 90_000
// A bridge call that boots the ACP child may repeat that boot (three attempts of
// 120 s by default), so its deadline here has to outlast them all. This is only the
// watchdog on the bridge call: a job's own bound is its wall-clock deadline (runWorker).
const BRIDGE_BOOT_GRACE_MS = 10 * 60_000
const POLL_INTERVAL_MS = 3_000

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
function fail(message) {
  process.stderr.write(`dsh-offload: ${message}\n`)
  process.exit(1)
}

function isAbsolutePath(value) {
  return typeof value === 'string' && (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value))
}

function ensureDirs() {
  fs.mkdirSync(JOBS_DIR, { recursive: true })
}

function jobFile(jobId) {
  return path.join(JOBS_DIR, `${jobId}.json`)
}

function resultFile(jobId) {
  return path.join(JOBS_DIR, `${jobId}.result.md`)
}

function workerLogFile(jobId) {
  return path.join(JOBS_DIR, `${jobId}.worker.log`)
}

/**
 * The update socket of a job: the path its worker recorded, else the path a
 * worker of this version would pick (next to the job record when it fits
 * `sun_path`, else a short private directory; see lib/job-socket.mjs).
 * @param jobId - the job id.
 * @param job - the job record, when the caller already read it.
 */
function jobSocketFile(jobId, job) {
  if (job && typeof job.socketPath === 'string' && job.socketPath !== '') return job.socketPath
  return jobSocketPath(JOBS_DIR, jobId)
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  fs.renameSync(tmp, file)
}

function readJob(jobId) {
  const file = jobFile(jobId)
  if (!fs.existsSync(file)) {
    fail(`unknown job id: ${jobId}: not in ${JOBS_DIR} nor in any store the job index knows `
      + '(see `list`; run from the directory that started the job, or set DSH_OFFLOAD_JOB_DIR=<that dir>/scratch/dsh-offload)')
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/**
 * Report a job whose worker process died without writing a final state.
 * @param job - job record read from disk.
 * @returns the job record, marked failed when its worker is gone.
 */
function reconcileJob(job) {
  if (!isActiveState(job.state)) return job
  if (typeof job.pid !== 'number') return job
  if (workerAlive(job)) return job
  return updateJob(job.jobId, {
    state: 'error',
    error: `worker process ${job.pid} is gone; see ${path.basename(workerLogFile(job.jobId))}`,
    finishedAt: Date.now(),
  })
}

/**
 * Whether a job's worker process still exists.
 * @param job - job record read from disk.
 * @returns false when the record has no pid or the pid is gone.
 */
function workerAlive(job) {
  if (typeof job.pid !== 'number') return false
  try {
    process.kill(job.pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function updateJob(jobId, patch) {
  const next = { ...readJob(jobId), ...patch }
  writeJsonAtomic(jobFile(jobId), next)
  return next
}

function listJobIds() {
  if (!fs.existsSync(JOBS_DIR)) return []
  return fs
    .readdirSync(JOBS_DIR)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .filter((id) => JOB_ID_RE.test(id))
    .sort()
    .reverse()
}

const JOB_ID_RE = /^job-\d{8}-\d{6}-[0-9a-f]{4}$/

function newJobId() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const rand = Math.random().toString(16).slice(2, 6)
  return `job-${stamp}-${rand}`
}

function humanDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'n/a'
  const totalSeconds = Math.round(ms / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}m`
  return minutes > 0 ? `${minutes}m${String(seconds).padStart(2, '0')}s` : `${seconds}s`
}

// A job in any of these states is still doing something — not yet a final
// result. Kept as one set so every command agrees on what "not finished" means.
const ACTIVE_STATES = new Set(['scheduled', 'starting', 'running'])
function isActiveState(state) {
  return ACTIVE_STATES.has(state)
}

/** A settled job whose result is not a finished answer: `result` and `wait` exit 1. */
function isFailedState(state) {
  return state === 'error' || state === 'timed_out' || state === 'stalled'
}

// ---------------------------------------------------------------------------
// DeepSeek peak/off-peak window math
// ---------------------------------------------------------------------------
// Peak: 01:00-04:00 and 06:00-10:00 UTC, Monday-Friday; everything else
// (including all of Saturday/Sunday) is off-peak at half price.
// Source: https://api-docs.deepseek.com/quick_start/pricing
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 24 * MS_PER_HOUR

function utcMidnight(ms) {
  const d = new Date(ms)
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
}

/** The day's peak windows as `[startMs, endMs)` pairs; `[]` on a weekend. */
function dayPeakWindows(dayMidnightMs, dayOfWeek) {
  if (dayOfWeek === 0 || dayOfWeek === 6) return []
  return [
    [dayMidnightMs + 1 * MS_PER_HOUR, dayMidnightMs + 4 * MS_PER_HOUR],
    [dayMidnightMs + 6 * MS_PER_HOUR, dayMidnightMs + 10 * MS_PER_HOUR],
  ]
}

function isPeakAt(ms) {
  const midnight = utcMidnight(ms)
  const dow = new Date(midnight).getUTCDay()
  for (const [start, end] of dayPeakWindows(midnight, dow)) {
    if (ms >= start && ms < end) return true
  }
  return false
}

/** First instant at or after `ms` where `isPeakAt` equals `wantPeakAfter`, searching up to 9 days out. */
function nextBoundaryAfter(ms, wantPeakAfter) {
  const startMidnight = utcMidnight(ms)
  for (let dayOffset = 0; dayOffset < 9; dayOffset++) {
    const dayStart = startMidnight + dayOffset * MS_PER_DAY
    const dow = new Date(dayStart).getUTCDay()
    const candidates = dayPeakWindows(dayStart, dow).flat().sort((a, b) => a - b)
    for (const c of candidates) {
      if (c <= ms) continue
      if (isPeakAt(c) === wantPeakAfter) return c
    }
  }
  throw new Error(`no ${wantPeakAfter ? 'peak' : 'off-peak'} boundary found within 9 days of ${new Date(ms).toISOString()}`)
}

function nextPeakStart(ms) {
  return isPeakAt(ms) ? ms : nextBoundaryAfter(ms, true)
}

function nextOffPeakStart(ms) {
  return isPeakAt(ms) ? nextBoundaryAfter(ms, false) : ms
}

/** `ms` rendered in `tz` (IANA name) as `YYYY-MM-DD HH:MM:SS`. */
function formatLocal(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(ms))
  const get = (type) => parts.find((p) => p.type === type)?.value
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`
}

function print(value, asJson) {
  if (asJson) process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

// ---------------------------------------------------------------------------
// MCP client over the existing bridge
// ---------------------------------------------------------------------------
class Bridge {
  /**
   * @param options - `ownGroup` puts the bridge and its ACP child in a process group
   *   of their own, so `killTree` stops both without touching this process.
   */
  constructor({ permission = DEFAULT_PERMISSION, timeoutMs = DEFAULT_TIMEOUT_MS, onProgress = null, env = null, ownGroup = false } = {}) {
    this.pending = new Map()
    this.nextId = 1
    this.buffer = ''
    this.exited = false
    this.exitError = null
    this.onProgress = onProgress

    this.child = spawn(process.execPath, [BRIDGE_SERVER], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        DEEPSEEK_MCP_PERMISSION: permission,
        DEEPSEEK_MCP_TIMEOUT_MS: String(timeoutMs),
        ...env,
      },
      stdio: ['pipe', 'pipe', 'inherit'],
      detached: ownGroup,
    })
    this.ownGroup = ownGroup
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => this.#onData(chunk))
    this.child.on('error', (error) => this.#failAll(error))
    this.child.on('exit', (code) => {
      this.exited = true
      if (code !== 0) this.exitError = new Error(`deepseek bridge exited with code ${code}`)
      this.#failAll(this.exitError || new Error('deepseek bridge exited'))
    })
  }

  #failAll(error) {
    this.exited = true
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  #onData(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '')
      this.buffer = this.buffer.slice(index + 1)
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      this.#onMessage(message)
    }
  }

  #onMessage(message) {
    if (message === null || typeof message !== 'object') return
    if (typeof message.method === 'string') {
      if (message.id !== undefined && message.id !== null) {
        // The bridge sends no server->client requests today; never leave one hanging.
        this.#write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `method not found: ${message.method}` } })
      } else if (this.onProgress && message.method === 'notifications/progress') {
        this.onProgress(message.params || {})
      }
      return
    }
    const entry = this.pending.get(String(message.id))
    if (entry === undefined) return
    this.pending.delete(String(message.id))
    clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(message.error.message || 'MCP error'))
    else entry.resolve(message.result)
  }

  #write(message) {
    if (this.exited) return
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`)
    } catch {
      /* the exit handler surfaces the failure to every pending request */
    }
  }

  request(method, params, timeoutMs = 60_000) {
    return new Promise((resolve, reject) => {
      if (this.exited) {
        reject(this.exitError || new Error('deepseek bridge is not running'))
        return
      }
      const id = String(this.nextId++)
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`bridge request timed out after ${timeoutMs}ms: ${method}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.#write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method, params) {
    this.#write({ jsonrpc: '2.0', method, params })
  }

  async initialize() {
    await this.request('initialize', { protocolVersion: '2024-11-05', clientCapabilities: {} }, 60_000)
    this.notify('notifications/initialized', {})
  }

  /** Call one bridge tool and return its text payload. */
  async callTool(name, args, { timeoutMs = 60_000, progressToken = null } = {}) {
    const params = { name, arguments: args }
    if (progressToken !== null) params._meta = { progressToken }
    const result = await this.request('tools/call', params, timeoutMs)
    const content = result && Array.isArray(result.content) ? result.content : []
    const text = content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
    return { text, isError: Boolean(result && result.isError), raw: result }
  }

  /**
   * Call one bridge tool, raising the bridge's own diagnostic on failure.
   * @param name - bridge tool name.
   * @param args - tool arguments.
   * @param options - request timeout and optional progress token.
   * @returns the tool's text payload and raw result.
   */
  async callToolOrThrow(name, args, options) {
    const { text, isError, raw } = await this.callTool(name, args, options)
    if (isError) throw new Error(text.replace(/^Error:\s*/, ''))
    return { text, raw }
  }

  /** SIGKILL the bridge, and its ACP child when the bridge owns its process group. */
  killTree() {
    if (this.exited) return
    try {
      process.kill(this.ownGroup ? -this.child.pid : this.child.pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }

  dispose() {
    return new Promise((resolve) => {
      if (this.exited) {
        resolve()
        return
      }
      let settled = false
      const finish = () => {
        if (!settled) {
          settled = true
          resolve()
        }
      }
      try {
        this.child.stdin.end()
      } catch {
        /* stdin may already be closed */
      }
      const hard = setTimeout(() => {
        try {
          this.child.kill('SIGTERM')
        } catch {
          /* process already gone */
        }
        setTimeout(() => {
          try {
            this.child.kill('SIGKILL')
          } catch {
            /* process already gone */
          }
          finish()
        }, 3_000)
      }, 6_000)
      this.child.once('exit', () => {
        clearTimeout(hard)
        finish()
      })
      this.child.once('error', () => {
        clearTimeout(hard)
        finish()
      })
    })
  }
}

async function withBridge(options, fn) {
  const bridge = new Bridge(options)
  try {
    await bridge.initialize()
    return await fn(bridge)
  } finally {
    await bridge.dispose()
  }
}

// ---------------------------------------------------------------------------
// Bridge result parsing
// ---------------------------------------------------------------------------
const SUMMARY_PATTERN = /stopReason=([^,]+),\s*(\d+)ms,\s*session=([^\s)]+)/
// The bridge reports workspace grouping on its own header line: a fact about the
// GUI's sidebar rather than about the answer, so it never reaches the body.
const WORKSPACE_PATTERN = /^Workspace:\s*(.+)$/m
// The bridge reports the git write guard on its own header line too: whether the
// job could commit or push is a fact about containment, not about the answer.
const GIT_WRITES_PATTERN = /^GitWrites:\s*(.+)$/m
// And the file policy it ran under, so "was this job allowed to write?" is
// answered by the result rather than inferred from the prompt.
const FILE_POLICY_PATTERN = /^FilePolicy:\s*(.+)$/m
// And the model and effort the session actually ran on, as the Harness reported them.
const MODEL_SELECTION_PATTERN = /^ModelSelection:\s*(.+)$/m
// The sandbox a guarded push lands in, when the bridge reported one.
const GIT_SANDBOX_PATTERN = /redirected to (\S+?);/

function parseAgentResult(text) {
  const separator = text.indexOf('\n\n')
  const header = separator === -1 ? text : text.slice(0, separator)
  const body = separator === -1 ? '' : text.slice(separator + 2)
  const workspace = WORKSPACE_PATTERN.exec(text)
  const gitWrites = GIT_WRITES_PATTERN.exec(text)
  const filePolicy = FILE_POLICY_PATTERN.exec(text)
  const modelSelection = MODEL_SELECTION_PATTERN.exec(text)
  const match = SUMMARY_PATTERN.exec(header)
  if (match === null) {
    return {
      sessionId: null, stopReason: null, elapsedMs: null, body: text,
      workspace: workspace === null ? null : workspace[1].trim(),
      gitWrites: gitWrites === null ? null : gitWrites[1].trim(),
      filePolicy: filePolicy === null ? null : filePolicy[1].trim(),
      modelSelection: modelSelection === null ? null : modelSelection[1].trim(),
    }
  }
  return {
    sessionId: match[3],
    stopReason: match[1],
    elapsedMs: Number(match[2]),
    body,
    workspace: workspace === null ? null : workspace[1].trim(),
    gitWrites: gitWrites === null ? null : gitWrites[1].trim(),
    filePolicy: filePolicy === null ? null : filePolicy[1].trim(),
    modelSelection: modelSelection === null ? null : modelSelection[1].trim(),
  }
}

/**
 * The sandbox repository a guarded job's pushes were redirected to.
 * @param job - a job record carrying the bridge's `gitWrites` line.
 * @returns the absolute path, or null when the job was unguarded.
 */
function gitSandbox(job) {
  if (typeof job.gitWrites !== 'string') return null
  const match = GIT_SANDBOX_PATTERN.exec(job.gitWrites)
  return match === null ? null : match[1]
}

/**
 * Session ids as the bridge prints them: the store holds both bare uuids and
 * legacy `session-<uuid>` directory names, so never assume one id form.
 */
const SESSION_LINE_PATTERN = /^-\s+(\S+)\s+cwd=(\S+)/

function parseSessionIds(text) {
  const ids = []
  for (const line of text.split('\n')) {
    const match = SESSION_LINE_PATTERN.exec(line.trim())
    if (match !== null) ids.push(match[1])
  }
  return ids
}

/** Session rows with their recorded directory, for directory-scoped grouping work. */
function parseSessionRows(text) {
  const rows = []
  for (const line of text.split('\n')) {
    const match = SESSION_LINE_PATTERN.exec(line.trim())
    if (match !== null) rows.push({ sessionId: match[1], cwd: match[2] })
  }
  return rows
}

async function fetchSessions(bridge, cwd) {
  const args = cwd === undefined ? {} : { cwd }
  // The bridge prints either "No DeepSeek sessions found." or "<n> session(s):\n- <id>  cwd=..."
  const { text } = await bridge.callToolOrThrow('deepseek_list_sessions', args, { timeoutMs: BRIDGE_BOOT_GRACE_MS })
  return parseSessionIds(text)
}

function claimedSessionIds(exceptJobId) {
  const claimed = new Set()
  for (const jobId of listJobIds()) {
    if (jobId === exceptJobId) continue
    try {
      const job = readJob(jobId)
      if (job.sessionId) claimed.add(job.sessionId)
    } catch {
      /* a job file being rewritten is not a reason to abort discovery */
    }
  }
  return claimed
}

// ---------------------------------------------------------------------------
// Workspace grouping (the same file inbox the bridge writes)
// ---------------------------------------------------------------------------
// The web GUI groups sessions by Workspace and only the GUI process may write
// that account, so grouping is requested through an inbox drained by the
// `dsh-workspace-attach` plugin. `sync-workspace` uses the same
// protocol as the bridge to adopt sessions that were created before the plugin
// existed. See `plugin/dsh-workspace-attach/README.md`.
const DSH_HOME = process.env.DSH_HOME || path.join(process.env.HOME || '', '.dsh')
const WORKSPACE_ATTACH_DIR = process.env.DEEPSEEK_WORKSPACE_ATTACH_DIR
  || process.env.DSH_WORKSPACE_ATTACH_DIR
  || path.join(DSH_HOME, 'workspace-attach')
/** A heartbeat older than this means the GUI or its plugin stopped. */
const WORKSPACE_HEARTBEAT_MS = 30_000

/** Session ids the GUI currently accounts to some Workspace (read-only). */
function accountedSessionIds() {
  const store = path.join(DSH_HOME, 'storages', 'workspace.json')
  const accounted = new Set()
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(store, 'utf8'))
  } catch {
    return accounted
  }
  for (const workspace of Object.values(parsed?.tables?.workspaces ?? {})) {
    for (const id of workspace?.sessionIds ?? []) accounted.add(id)
  }
  return accounted
}

/** The GUI plugin's heartbeat, when it is recent enough to trust. */
function workspaceHeartbeat() {
  try {
    const beat = JSON.parse(fs.readFileSync(path.join(WORKSPACE_ATTACH_DIR, 'heartbeat.json'), 'utf8'))
    const age = Date.now() - Date.parse(beat.at)
    return { ...beat, ageMs: age, fresh: Number.isFinite(age) && age <= WORKSPACE_HEARTBEAT_MS }
  } catch {
    return null
  }
}

/** Whether the web GUI itself answers on its port (any HTTP status means it is up). */
async function guiReachable() {
  try {
    await fetch(GUI_URL, { signal: AbortSignal.timeout(1500) })
    return true
  } catch {
    // Only a transport failure (refused, timed out) reaches here.
    return false
  }
}

/** Queue one adoption request the plugin will drain. */
function queueWorkspaceRequest(sessionId, cwd) {
  fs.mkdirSync(WORKSPACE_ATTACH_DIR, { recursive: true })
  // A result left over from an earlier attempt must not be mistaken for this one.
  fs.rmSync(workspaceAttachResultFile(sessionId), { force: true })
  const file = path.join(WORKSPACE_ATTACH_DIR, `${sessionId}.request.json`)
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify({
    v: 1,
    sessionId,
    path: cwd,
    requestedAt: new Date().toISOString(),
    requestedBy: 'dsh-offload',
  })}\n`)
  fs.renameSync(temp, file)
  return file
}

function workspaceAttachResultFile(sessionId) {
  return path.join(WORKSPACE_ATTACH_DIR, `${sessionId}.result.json`)
}

/** Wait until every requested session has an answer, or the deadline passes. */
async function awaitWorkspaceResults(sessionIds, timeoutMs) {
  const answers = new Map()
  const deadline = Date.now() + timeoutMs
  for (;;) {
    for (const sessionId of sessionIds) {
      if (answers.has(sessionId)) continue
      try {
        answers.set(sessionId, JSON.parse(fs.readFileSync(workspaceAttachResultFile(sessionId), 'utf8')))
      } catch {
        /* no answer yet */
      }
    }
    if (answers.size === sessionIds.length || Date.now() >= deadline) return answers
    await new Promise((resolve) => { setTimeout(resolve, 150) })
  }
}

// ---------------------------------------------------------------------------
// Live steering channel (worker side + CLI client)
// ---------------------------------------------------------------------------
/**
 * Open the worker's Unix-domain-socket channel that `update` connects to.
 * The worker owns the only live Bridge for its job, so a course correction has
 * to arrive here — the job file alone cannot reach the running session.
 * @param jobId - the job whose worker is listening.
 * @param bridge - the worker's initialized bridge holding the session.
 * @returns the listening net.Server once it is ready.
 */
function startUpdateSocket(jobId, bridge) {
  return new Promise((resolve, reject) => {
    let sockPath
    try {
      sockPath = jobSocketFile(jobId)
      // Recorded before listen, so `update` and `cancel` reach a socket that had to move.
      updateJob(jobId, { socketPath: sockPath })
    } catch (error) {
      reject(error)
      return
    }
    const server = net.createServer((socket) => {
      socket.setEncoding('utf8')
      let buffer = ''
      let handled = false

      const reply = (payload) => {
        if (handled) return
        handled = true
        try {
          socket.end(`${JSON.stringify(payload)}\n`)
        } catch {
          socket.destroy()
        }
      }

      socket.on('error', () => socket.destroy())
      socket.on('data', (chunk) => {
        if (handled) return
        buffer += chunk
        const index = buffer.indexOf('\n')
        if (index === -1) return
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)

        let payload
        try {
          payload = JSON.parse(line)
        } catch {
          reply({ ok: false, error: 'invalid request: expected one line of JSON like {"message":"..."}' })
          return
        }
        const message = payload && typeof payload.message === 'string' ? payload.message.trim() : ''
        const cancelOnly = payload && payload.cancel === true
        if (message === '' && !cancelOnly) {
          reply({ ok: false, error: 'request requires a non-empty "message" string, or {"cancel":true} to stop without redirecting' })
          return
        }

        let current
        try {
          current = readJob(jobId)
        } catch (error) {
          reply({ ok: false, error: error && error.message ? error.message : String(error) })
          return
        }
        // Read the session id fresh: the discovery loop writes it asynchronously.
        if (!current.sessionId) {
          reply({ ok: false, error: 'session not discovered yet — retry in a few seconds' })
          return
        }

        // A GUI prompt carries the browser request id. Append it to the Session
        // control inbox so the fork job-control plugin can submit it with that
        // identity: the durable user message then retires the composer echo, which
        // an ACP prompt (no source) could not do. CLI updates have no rpcId and
        // keep using the bridge.
        const rpcId = payload && typeof payload.rpcId === 'string' && payload.rpcId !== '' ? payload.rpcId : undefined
        if (message !== '' && rpcId !== undefined) {
          let control = null
          try {
            control = controlPathForSession(current.sessionId, DSH_HOME)
          } catch {
            /* fall back to the bridge below */
          }
          if (control !== null) {
            try {
              appendControlLine(control, { id: `gui-${Date.now()}`, text: message, rpcId })
              updateJob(jobId, { updateCount: (current.updateCount || 0) + 1, lastUpdateAt: Date.now() })
              reply({ ok: true })
              return
            } catch {
              /* fall back to the bridge below */
            }
          }
        }

        // Omitting message from the forwarded call (not just sending '') is what tells
        // the bridge this is a bare cancel — see deepseek_update_session in server.cjs.
        const toolArgs = message !== ''
          ? { sessionId: current.sessionId, message }
          : { sessionId: current.sessionId }

        bridge
          .callTool('deepseek_update_session', toolArgs, { timeoutMs: 30_000 })
          .then((result) => {
            if (result.isError) {
              reply({ ok: false, error: result.text })
              return
            }
            if (message !== '') updateJob(jobId, { updateCount: (current.updateCount || 0) + 1, lastUpdateAt: Date.now() })
            reply({ ok: true })
          })
          .catch((error) => reply({ ok: false, error: error && error.message ? error.message : String(error) }))
      })
    })

    server.on('error', reject)
    // A socket file left by a crashed worker of the same id must not block listen.
    try {
      fs.unlinkSync(sockPath)
    } catch {
      /* no stale socket */
    }
    server.listen(sockPath, () => resolve(server))
  })
}

/**
 * Send one JSON line to a worker's update socket and read one JSON line back.
 * @param sockPath - the worker's socket path.
 * @param payload - request object, e.g. `{ message }`.
 * @param timeoutMs - how long to wait for the worker's answer.
 * @returns the parsed response object.
 */
function sendSocketRequest(sockPath, payload, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(sockPath)
    let buffer = ''
    let settled = false

    const finish = (error, response) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(response)
    }
    const timer = setTimeout(() => {
      finish(new Error(`timed out after ${timeoutMs}ms waiting for the job worker to answer`))
    }, timeoutMs)

    socket.on('connect', () => socket.write(`${JSON.stringify(payload)}\n`))
    socket.on('data', (chunk) => {
      buffer += chunk
      const index = buffer.indexOf('\n')
      if (index === -1) return
      let response
      try {
        response = JSON.parse(buffer.slice(0, index))
      } catch (error) {
        finish(new Error(`job worker sent an unreadable response: ${error.message}`))
        return
      }
      finish(null, response)
    })
    socket.on('end', () => finish(new Error('job worker closed the connection without answering')))
    socket.on('error', (error) => {
      if (error.code === 'ENOENT') {
        finish(new Error(`no update socket at ${sockPath} — the job worker is not running (or predates \`update\`)`))
      } else if (error.code === 'ECONNREFUSED') {
        finish(new Error(`stale update socket at ${sockPath} — the job worker is gone`))
      } else {
        finish(error)
      }
    })
  })
}

// ---------------------------------------------------------------------------
// Worker: owns one background job
// ---------------------------------------------------------------------------
async function runWorker(jobId) {
  const job = readJob(jobId)
  const startedAt = job.startedAt
  const timeoutMs = typeof job.timeoutMs === 'number' ? job.timeoutMs : DEFAULT_TIMEOUT_MS
  const wall = { deadline: jobWallDeadline(job, Date.now(), DEFAULT_TIMEOUT_MS), lead: stopLeadMs(timeoutMs), expired: false, timer: null, agentCall: null }
  let announced = null
  let bridge
  let updateServer
  let socketPath
  let livenessFile = null
  const stall = { policy: jobStallPolicy(job), timer: null, busy: false, stopped: null }
  try {
    // A --defer-to-off-peak start: sleep here (worker already spawned and cancel-able
    // via forceKillWorkerTree, since no bridge/socket exists yet to accept a graceful
    // one) until the off-peak window begins, then fall through to the normal run.
    if (typeof job.deferredUntil === 'number' && job.deferredUntil > Date.now()) {
      updateJob(jobId, { state: 'scheduled' })
      while (Date.now() < job.deferredUntil) {
        const remaining = job.deferredUntil - Date.now()
        await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 30_000)))
      }
      updateJob(jobId, { state: 'starting', wokeAt: Date.now() })
    }

    // `--timeout-ms` is wall clock from the run's begin, boot included: the stop
    // starts `lead` early so the job has settled by the deadline itself.
    wall.timer = setTimeout(() => {
      wall.expired = true
      stopJobTurn(jobId, wall, bridge, () => announced).catch(() => {})
    }, Math.max(0, wall.deadline - wall.lead - Date.now()))

    // The bridge announces the id of the session it created as a progress
    // message (`session=<id>`). That is the job's own session; diffing session
    // lists cannot tell two jobs started together in one cwd apart.
    bridge = new Bridge({
      ownGroup: true,
      permission: job.permission,
      timeoutMs,
      // The CLI flag is the authority, so the variable is set either way: a
      // caller with DEEPSEEK_MCP_ALLOW_GIT_WRITE=1 exported cannot silently
      // unguard a job started without `--allow-git-write`.
      env: {
        DEEPSEEK_MCP_ALLOW_GIT_WRITE: job.allowGitWrite === true ? '1' : '0',
        DEEPSEEK_MCP_READ_ONLY: job.readOnly === true ? '1' : '0',
        DEEPSEEK_MCP_GPU: job.gpu === true ? '1' : '0',
      },
      onProgress: (params) => {
        const announce = SESSION_ANNOUNCE_PATTERN.exec(typeof params.message === 'string' ? params.message : '')
        if (announce !== null) {
          announced = announce[1]
          return
        }
        try {
          updateJob(jobId, { progressChars: params.progress ?? 0, lastProgressAt: Date.now() })
        } catch {
          /* status updates are best-effort */
        }
      },
    })
    updateJob(jobId, { bridgePid: bridge.child.pid })
    await bridge.initialize()
    updateServer = await startUpdateSocket(jobId, bridge)
    socketPath = updateServer.address()
    updateJob(jobId, { state: 'running', workerStartedAt: Date.now() })
    if (jobStallMs(job) > 0) {
      const every = Math.min(30_000, Math.max(1_000, Math.floor(jobStallMs(job) / 5)))
      stall.timer = setInterval(() => { watchStall(jobId, stall, wall, bridge, () => announced).catch(() => {}) }, every)
    }

    // A resumed job already knows its session, so there is nothing to discover.
    const resumeSessionId = typeof job.resumeSessionId === 'string' ? job.resumeSessionId : null
    if (resumeSessionId !== null && typeof socketPath === 'string') {
      livenessFile = publishWorkerLiveness({ jobId, sessionId: resumeSessionId, socketPath, home: DSH_HOME })
    }
    const before = resumeSessionId === null ? new Set(await fetchSessions(bridge, job.cwd).catch(() => [])) : new Set()
    if (resumeSessionId === null) updateJob(jobId, { knownSessions: before.size })

    const agentArgs = { prompt: job.prompt, cwd: job.cwd }
    if (job.mcpConfig !== null && job.mcpConfig !== undefined) agentArgs.mcpConfig = job.mcpConfig
    if (resumeSessionId !== null) agentArgs.resumeSessionId = resumeSessionId
    if (typeof job.model === 'string') agentArgs.model = job.model
    if (typeof job.effort === 'string') agentArgs.reasoningEffort = job.effort
    const agentCall = bridge
      .callTool('deepseek_agent', agentArgs, { timeoutMs: timeoutMs + BRIDGE_BOOT_GRACE_MS, progressToken: 'dsh-offload' })
      // An MCP-level failure arrives as a successful result carrying isError:
      // without this check a dead job would be recorded as a finished one, with
      // the error text handed back as if it were an answer.
      .then((value) => (value.isError
        ? { error: new Error(value.text.replace(/^Error:\s*/, '')) }
        : { value }))
      .catch((error) => ({ error }))
    wall.agentCall = agentCall

    // Discover the new session id while the agent works, so the caller can be
    // sent to the web GUI before the job finishes.
    const discoveryStartedAt = Date.now()
    const discoveryDeadline = discoveryStartedAt + SESSION_DISCOVERY_TIMEOUT_MS
    let discovered = resumeSessionId
    while (Date.now() < discoveryDeadline) {
      // The poll ends early when the call settles, so a stop is recorded at once.
      await Promise.race([agentCall, new Promise((resolve) => { setTimeout(resolve, POLL_INTERVAL_MS) })])
      if (discovered === null && announced !== null) {
        discovered = announced
        updateJob(jobId, { sessionId: discovered, sessionDiscoveredAt: Date.now() })
      }
      // Listing diff only for a bridge that never announces: it is ambiguous
      // when another job in the same cwd creates a session at the same time.
      if (discovered === null && Date.now() - discoveryStartedAt >= LIST_DISCOVERY_GRACE_MS) {
        try {
          const claimed = claimedSessionIds(jobId)
          const fresh = (await fetchSessions(bridge, job.cwd)).filter((id) => !before.has(id) && !claimed.has(id))
          if (fresh.length > 0) {
            discovered = fresh[0]
            updateJob(jobId, { sessionId: discovered, sessionDiscoveredAt: Date.now() })
            if (livenessFile === null && typeof socketPath === 'string') {
              livenessFile = publishWorkerLiveness({ jobId, sessionId: discovered, socketPath, home: DSH_HOME })
            }
          }
        } catch {
          /* keep polling: the listing may race session materialization */
        }
      }
      // The log directory can appear after the id is listed, so retry until published.
      if (livenessFile === null && discovered !== null && typeof socketPath === 'string') {
        livenessFile = publishWorkerLiveness({ jobId, sessionId: discovered, socketPath, home: DSH_HOME })
      }
      const settled = await Promise.race([agentCall, Promise.resolve(SYMBOL_PENDING)])
      if (settled !== SYMBOL_PENDING) break
    }

    const outcome = await agentCall
    const finishedAt = Date.now()
    if (stall.stopped !== null) {
      const partial = outcome.error ? parseAgentResult(outcome.error.message || String(outcome.error)) : parseAgentResult(outcome.value.text)
      recordStall(jobId, job, stall, {
        sessionId: partial.sessionId ?? announced ?? discovered,
        body: outcome.error ? '' : partial.body,
        finishedAt,
      })
      return 1
    }
    if (wall.expired) {
      const partial = outcome.error ? parseAgentResult(outcome.error.message || String(outcome.error)) : parseAgentResult(outcome.value.text)
      recordWallTimeout(jobId, job, wall, {
        sessionId: partial.sessionId ?? announced ?? discovered,
        body: outcome.error ? '' : partial.body,
        finishedAt,
      })
      return 1
    }
    if (outcome.error) {
      const message = outcome.error.message || String(outcome.error)
      const failure = parseAgentResult(message)
      // The bridge's own report names the session it ran; it outranks discovery.
      const sessionId = failure.sessionId ?? announced ?? discovered
      updateJob(jobId, {
        state: 'error',
        error: message,
        sessionId,
        workspace: failure.workspace,
        gitWrites: failure.gitWrites,
        filePolicy: failure.filePolicy,
        modelSelection: failure.modelSelection,
        finishedAt,
        elapsedMs: finishedAt - startedAt,
      })
      fs.writeFileSync(resultFile(jobId), `${message}\n`)
      return 1
    }

    const parsed = parseAgentResult(outcome.value.text)
    fs.writeFileSync(resultFile(jobId), `${parsed.body}\n`)
    updateJob(jobId, {
      state: parsed.stopReason === 'cancelled' ? 'cancelled' : 'done',
      sessionId: parsed.sessionId ?? announced ?? discovered,
      stopReason: parsed.stopReason,
      bridgeElapsedMs: parsed.elapsedMs,
      resultChars: parsed.body.length,
      workspace: parsed.workspace,
      gitWrites: parsed.gitWrites,
      filePolicy: parsed.filePolicy,
      modelSelection: parsed.modelSelection,
      finishedAt,
      elapsedMs: finishedAt - startedAt,
      resultFile: path.relative(PROJECT_ROOT, resultFile(jobId)),
    })
    return 0
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    try {
      if (stall.stopped !== null) recordStall(jobId, job, stall, { sessionId: announced, body: '', finishedAt: Date.now() })
      else if (wall.expired) recordWallTimeout(jobId, job, wall, { sessionId: announced, body: '', finishedAt: Date.now() })
      else updateJob(jobId, { state: 'error', error: message, finishedAt: Date.now() })
    } catch {
      /* the job file may be unreadable if it was deleted mid-run */
    }
    return 1
  } finally {
    clearTimeout(wall.timer)
    clearInterval(stall.timer)
    unpublishWorkerLiveness(livenessFile)
    let sockPath
    if (updateServer !== undefined) {
      sockPath = updateServer.address()
      updateServer.close()
      updateServer.unref()
    }
    if (bridge !== undefined) await bridge.dispose()
    try {
      if (typeof sockPath === 'string') fs.unlinkSync(sockPath)
    } catch {
      /* the socket file is already gone */
    }
    if (stall.stopped !== null && stall.policy === 'resume') resumeStalledJob(jobId)
  }
}

const SYMBOL_PENDING = Symbol('pending')

/**
 * Stop a job's turn (wall-clock deadline or stall policy): ask its session to cancel,
 * which keeps the partial answer, then kill the bridge and its ACP child if the turn
 * has not ended by half the lead. Files the agent already wrote stay in the job's cwd.
 * @param jobId - the job.
 * @param wall - the worker's deadline state (`lead`, `agentCall`).
 * @param bridge - the job's bridge, or undefined before it spawned.
 * @param announcedSession - the session id the bridge announced, if any.
 */
async function stopJobTurn(jobId, wall, bridge, announcedSession) {
  if (bridge === undefined) return
  let sessionId = announcedSession()
  try {
    sessionId = sessionId ?? readJob(jobId).sessionId ?? null
  } catch {
    /* fall through to the kill */
  }
  const halfLead = Math.max(100, Math.floor(wall.lead / 2))
  if (sessionId !== null && wall.agentCall !== null) {
    bridge.callTool('deepseek_update_session', { sessionId }, { timeoutMs: halfLead }).catch(() => {})
    const settled = await Promise.race([wall.agentCall, new Promise((resolve) => { setTimeout(() => resolve(SYMBOL_PENDING), halfLead) })])
    if (settled !== SYMBOL_PENDING) return
  }
  bridge.killTree()
}

/**
 * Record a job stopped at its wall-clock deadline.
 * @param jobId - the job.
 * @param job - the record the worker started from.
 * @param wall - the worker's deadline state.
 * @param outcome - `sessionId`, the partial answer `body`, and `finishedAt`.
 */
function recordWallTimeout(jobId, job, wall, { sessionId, body, finishedAt }) {
  const begin = typeof job.deferredUntil === 'number' ? 'its off-peak wake' : 'its start'
  const message = `stopped at the --timeout-ms wall-clock limit: ${humanDuration(wall.deadline - jobRunBegin(job, finishedAt))} `
    + `after ${begin}, boot included; files it wrote are left in ${job.cwd}; \`resume ${jobId}\` continues the session`
  fs.writeFileSync(resultFile(jobId), body === '' ? `${message}\n` : `${body}\n\n---\n${message}\n`)
  updateJob(jobId, {
    state: 'timed_out',
    stopReason: 'wall_timeout',
    error: message,
    sessionId: sessionId ?? null,
    finishedAt,
    elapsedMs: finishedAt - job.startedAt,
    resultChars: body.length,
    resultFile: path.relative(PROJECT_ROOT, resultFile(jobId)),
  })
}

/**
 * One watchdog tick: flag a stall on the record (and clear it when progress
 * resumes); under `--on-stall cancel|resume`, stop the turn once.
 * @param jobId - the job.
 * @param stall - the worker's stall state (`policy`, `timer`, `busy`, `stopped`).
 * @param wall - the worker's deadline state, shared with {@link stopJobTurn}.
 * @param bridge - the job's bridge.
 * @param announcedSession - the session id the bridge announced, if any.
 */
async function watchStall(jobId, stall, wall, bridge, announcedSession) {
  if (stall.busy || stall.stopped !== null || wall.expired) return
  stall.busy = true
  try {
    const job = readJob(jobId)
    const check = await checkJobStall(job, { home: DSH_HOME })
    if (check === null) return
    if (!check.stalled) {
      if (job.stalled) {
        updateJob(jobId, { stalled: null })
        process.stderr.write(`stall cleared: progress resumed at ${new Date(check.lastActivityAt).toISOString()}\n`)
      }
      return
    }
    if (!job.stalled) {
      updateJob(jobId, { stalled: { at: Date.now(), lastActivityAt: check.lastActivityAt, reason: check.reason, policy: stall.policy } })
      process.stderr.write(`stalled: ${describeStall(check, humanDuration)} (--on-stall ${stall.policy})\n`)
    }
    if (stall.policy === 'flag') return
    stall.stopped = check
    clearInterval(stall.timer)
    await stopJobTurn(jobId, wall, bridge, announcedSession)
  } finally {
    stall.busy = false
  }
}

/**
 * Record a job stopped by its stall policy.
 * @param jobId - the job.
 * @param job - the record the worker started from.
 * @param stall - the worker's stall state; `stopped` holds the check that fired.
 * @param outcome - `sessionId`, the partial answer `body`, and `finishedAt`.
 */
function recordStall(jobId, job, stall, { sessionId, body, finishedAt }) {
  const next = stall.policy === 'resume'
    ? 'the runner resumes it once, as a job with --on-stall cancel'
    : `\`resume ${jobId}\` continues the session`
  const message = `stopped by the stall watchdog (--stall-ms ${jobStallMs(job)}, --on-stall ${stall.policy}): `
    + `${describeStall(stall.stopped, humanDuration)}; files it wrote are left in ${job.cwd}; ${next}`
  fs.writeFileSync(resultFile(jobId), body === '' ? `${message}\n` : `${body}\n\n---\n${message}\n`)
  updateJob(jobId, {
    state: 'stalled',
    stopReason: 'stalled',
    error: message,
    sessionId: sessionId ?? null,
    finishedAt,
    elapsedMs: finishedAt - job.startedAt,
    resultChars: body.length,
    resultFile: path.relative(PROJECT_ROOT, resultFile(jobId)),
  })
}

/**
 * `--on-stall resume`: continue a stalled job's session once, in a new job whose
 * own policy is `cancel`, so a second stall stops instead of looping.
 * @param jobId - the stalled job, already recorded as `stalled`.
 */
function resumeStalledJob(jobId) {
  if (typeof readJob(jobId).sessionId !== 'string') return
  const out = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'resume', jobId, '--json', '--on-stall', 'cancel'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, DSH_OFFLOAD_JOB_DIR: JOB_ROOT, DSH_BRIDGE_PROJECT_ROOT: PROJECT_ROOT },
    encoding: 'utf8',
  })
  if (out.status !== 0) {
    updateJob(jobId, { autoResumeError: (out.stderr || out.stdout || `exit ${out.status}`).trim().split('\n')[0] })
    return
  }
  process.stderr.write(`stalled job resumed once as ${readJob(jobId).resumedBy}\n`)
}

// The bridge's `session=<id>` progress message (server.cjs onSessionId).
const SESSION_ANNOUNCE_PATTERN = /^session=(\S+)$/
// How long the worker waits for that announcement before it falls back to
// diffing session lists (a bridge from before the announcement existed).
const LIST_DISCOVERY_GRACE_MS = Number(process.env.DSH_OFFLOAD_LIST_DISCOVERY_GRACE_MS || 60_000)

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
/** `--model` / `--effort`, validated before any job record is written. */
function modelFlagsOrFail(flags, base = null) {
  try {
    return resolveModelFlags(flags, base)
  } catch (error) {
    if (error instanceof ModelFlagError) fail(error.message)
    throw error
  }
}

/**
 * `--stall-ms` / `--on-stall`, validated before any job record is written; a
 * resume inherits the source job's values.
 * @param flags - parsed flags.
 * @param base - the job being resumed, or null.
 * @returns `{ stallMs, onStall }` for the record.
 */
function stallFlagsOrFail(flags, base = null) {
  try {
    return {
      stallMs: typeof flags['stall-ms'] === 'string' ? parseStallMs(flags['stall-ms']) : (base === null ? DEFAULT_STALL_MS : jobStallMs(base)),
      onStall: typeof flags['on-stall'] === 'string' ? parseStallPolicy(flags['on-stall']) : (base === null ? 'flag' : jobStallPolicy(base)),
    }
  } catch (error) {
    fail(error.message)
  }
}

/** The live stall check for a status or wait; null when it does not apply or cannot be read. */
async function liveStall(job) {
  try {
    return await checkJobStall(job, { home: DSH_HOME })
  } catch {
    return null
  }
}

function describeJob(job, { full = false, stall = null } = {}) {
  const lines = [
    `job       ${job.jobId}${job.label ? `  (${job.label})` : ''}`,
    `state     ${job.state}`,
    `cwd       ${job.cwd}`,
    `session   ${job.sessionId || '(discovering…)'}`,
    `started   ${new Date(job.startedAt).toISOString()}  elapsed=${humanDuration((job.finishedAt || Date.now()) - job.startedAt)}`,
  ]
  if (job.resumeOf) lines.push(`resumes   ${job.resumeOf} (same session)`)
  if (job.resumedBy) lines.push(`resumed   by ${job.resumedBy}`)
  if (job.updateCount) lines.push(`updates   ${job.updateCount} (last ${new Date(job.lastUpdateAt).toISOString()})`)
  if (typeof job.deferredUntil === 'number' && job.state === 'scheduled') {
    const remaining = job.deferredUntil - Date.now()
    lines.push(`deferred  starts ${new Date(job.deferredUntil).toISOString()} (off-peak)`
      + (remaining > 0 ? `, in ${humanDuration(remaining)}` : ', any moment now'))
  }
  if (stall !== null && stall.stalled) lines.push(`STALLED   ${describeStall(stall, humanDuration)} (--on-stall ${jobStallPolicy(job)})`)
  else if (stall !== null && stall.reason !== null) lines.push(`quiet     ${humanDuration(stall.quietMs)}: ${stall.reason}`)
  if (isActiveState(job.state) && job.state !== 'scheduled') {
    lines.push(`watchdog  ${jobStallMs(job) === 0 ? 'off (--stall-ms 0)' : `stall after ${humanDuration(jobStallMs(job))} without progress, --on-stall ${jobStallPolicy(job)}`}`)
  }
  if (job.stopReason) lines.push(`stop      ${job.stopReason}`)
  if (job.workspace) lines.push(`workspace ${job.workspace}`)
  if (typeof job.gitWrites === 'string') lines.push(`git       ${job.gitWrites}`)
  else if (job.allowGitWrite === true) lines.push('git       writes allowed (--allow-git-write)')
  if (typeof job.filePolicy === 'string') lines.push(`files     ${job.filePolicy}`)
  else if (job.readOnly === true) lines.push('files     read-only requested (--read-only)')
  if (typeof job.filePolicy !== 'string' && job.gpu === true) lines.push('gpu       device nodes requested (--gpu)')
  lines.push(...describeModelLines(job))
  lines.push(describeProjectRules(job))
  if (job.mcpConfig) lines.push(`mcp       ${job.mcpConfig}`)
  else lines.push('mcp       (none)')
  if (job.error) lines.push(`error     ${job.error.split('\n')[0]}`)
  if (job.resultFile) lines.push(`result    ${job.resultFile}`)
  lines.push(`follow    ${followCommand(job.jobId)}`)
  lines.push(`gui       ${GUI_URL}  → session list for ${job.cwd} (row runs live while the worker is alive)`)
  if (!full && job.sessionId) lines.push('', `next      dsh-offload result ${job.jobId}`)
  return lines.join('\n')
}

/**
 * Persist a new job record and spawn its detached worker.
 * @param record - the complete job record, in state `starting`.
 */
function launchWorker(record) {
  const { jobId } = record
  writeJsonAtomic(jobFile(jobId), record)
  recordJobStore(jobId, JOB_ROOT, PROJECT_ROOT)
  const log = fs.openSync(workerLogFile(jobId), 'a')
  const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), '__run', jobId], {
    cwd: PROJECT_ROOT,
    env: process.env,
    detached: true,
    stdio: ['ignore', log, log],
  })
  worker.unref()
  fs.closeSync(log)
  const state = typeof record.deferredUntil === 'number' ? 'scheduled' : 'running'
  writeJsonAtomic(jobFile(jobId), { ...record, state, pid: worker.pid })
}

async function commandStart(positional, flags) {
  ensureDirs()
  // `-` and an empty prompt on a non-interactive stdin both mean "read it from
  // the pipe"; `--prompt-file` reads a file. Both keep a multi-line prompt out
  // of the shell, where backticks would be evaluated as subcommands.
  const prompt = readPromptText(flags, positional, { fail, implicitStdin: true })
  const cwd = typeof flags.cwd === 'string' ? flags.cwd : DEFAULT_CWD
  if (prompt === '') fail('start requires a prompt: dsh-offload start "<self-contained task>" or --prompt-file <path>')
  if (flags['read-only'] === true && flags['allow-git-write'] === true) {
    fail('--read-only and --allow-git-write contradict each other: read-only denies the file writes a commit needs')
  }
  const { model, effort } = modelFlagsOrFail(flags)
  if (!isAbsolutePath(cwd)) fail(`--cwd must be absolute: ${cwd}`)
  if (!fs.existsSync(cwd)) fail(`--cwd does not exist: ${cwd}`)
  if (!fs.existsSync(BRIDGE_SERVER)) fail(`bridge server not found: ${BRIDGE_SERVER}`)

  let mcpConfig = typeof flags['mcp-config'] === 'string' ? flags['mcp-config'] : process.env.DEEPSEEK_MCP_CONFIG || null
  if (mcpConfig !== null && mcpConfig !== '') {
    if (!isAbsolutePath(mcpConfig)) fail(`--mcp-config must be absolute: ${mcpConfig}`)
    if (!fs.existsSync(mcpConfig)) fail(`--mcp-config does not exist: ${mcpConfig}`)
  } else {
    mcpConfig = null
  }

  const now = Date.now()
  const deferredUntil = flags['defer-to-off-peak'] === true && isPeakAt(now) ? nextOffPeakStart(now) : null

  const jobId = newJobId()
  const skipRules = flags['no-project-rules'] === true
  const { prompt: sentPrompt, projectRules } = applyProjectRules(prompt, cwd, { skip: skipRules })

  const record = {
    jobId,
    label: typeof flags.label === 'string' ? flags.label : null,
    state: 'starting',
    // The prompt the child receives: the caller's, behind the rules line when
    // the project has a rules file.
    prompt: sentPrompt,
    projectRules,
    projectRulesSkipped: skipRules,
    cwd,
    mcpConfig,
    permission: typeof flags.permission === 'string' ? flags.permission : DEFAULT_PERMISSION,
    // Git writes are refused unless the caller asks for them: the guard lives in
    // the job's git environment, not in its prompt.
    allowGitWrite: flags['allow-git-write'] === true,
    // Read-only is the whole point of an investigation job, so it is a flag the
    // runner enforces through the job's file policy, not a sentence in a prompt.
    readOnly: flags['read-only'] === true,
    // The sandbox's fresh /dev hides the GPU; --gpu binds its device nodes back.
    gpu: flags.gpu === true,
    // Null keeps the acp profile pin and the provider's default effort (high).
    model,
    effort,
    timeoutMs: typeof flags['timeout-ms'] === 'string' ? Number(flags['timeout-ms']) : DEFAULT_TIMEOUT_MS,
    ...stallFlagsOrFail(flags),
    sessionId: null,
    startedAt: now,
    finishedAt: null,
    elapsedMs: null,
    stopReason: null,
    error: null,
    progressChars: 0,
    host: `${process.platform} ${process.arch}`,
    bridge: path.relative(PROJECT_ROOT, BRIDGE_SERVER),
    ...(deferredUntil === null ? {} : { deferredUntil }),
  }
  launchWorker(record)

  if (deferredUntil !== null) {
    const job = readJob(jobId)
    if (flags.json === true) {
      print({ ...job, resultFile: null, followUrl: `${GUI_URL}/#sessions`, followCommand: followCommand(job.jobId) }, true)
      return 0
    }
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    process.stdout.write(`${describeJob(job)}\n`)
    process.stdout.write(
      `\nnote      currently peak pricing — deferred to off-peak, starts `
      + `${formatLocal(deferredUntil, tz)} (${tz}) = ${new Date(deferredUntil).toISOString()} `
      + `(in ${humanDuration(deferredUntil - now)}). \`cancel ${jobId}\` drops it before then.\n`,
    )
    return 0
  }

  // Hand the caller a followable session id as soon as the worker discovers it.
  const waitMs = flags.detach === true ? 0 : Number(typeof flags['wait-session-ms'] === 'string' ? flags['wait-session-ms'] : 25_000)
  const deadline = Date.now() + Math.max(0, waitMs)
  let job = readJob(jobId)
  while (job.sessionId === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    job = readJob(jobId)
    if (!isActiveState(job.state)) break
  }

  if (flags.json === true) {
    print({ ...job, resultFile: job.resultFile ?? null, followUrl: `${GUI_URL}/#sessions`, followCommand: followCommand(job.jobId) }, true)
    return 0
  }
  process.stdout.write(`${describeJob(job)}\n`)
  if (job.sessionId === null) {
    process.stdout.write(
      `\nnote      session id not discovered yet; re-run \`status ${jobId}\` in ~15s.\n`
      + `          the job keeps running in the background regardless.\n`,
    )
  }
  return 0
}

/**
 * The first turn of a resumed session. The session log restores the earlier
 * conversation, but not what the interruption cut off, so the agent has to
 * re-check the workspace before continuing.
 */
const RESUME_PROMPT = [
  'Your previous run in this session was interrupted before it finished (the controlling process stopped).',
  'The conversation above is intact, but the last tool call may not have completed and files may be partially edited.',
  'First inspect the current state of the workspace for the files you were working on, then continue the original task from where it stopped.',
  'Do not redo steps that are already complete. When the task is done, give the final report the original task asked for, covering the whole task, not only this continuation.',
].join('\n')

/**
 * Continue an interrupted job's DeepSeek session in a new background job.
 * The new job reuses the original job's cwd and policies, so ACP's cwd check
 * and the git/file guards match the first run.
 * @param positional - `[jobId, ...extraInstructionWords]`, or only the extra
 *   instructions when `--session` names the session directly.
 * @param flags - `--session ID --cwd DIR` for a session with no job record,
 *   plus `--label`, `--timeout-ms`, `--read-only`, `--allow-git-write`, `--gpu`, `--mcp-config`, `--json`.
 * @returns process exit code.
 */
async function commandResume(positional, flags) {
  ensureDirs()
  if (!fs.existsSync(BRIDGE_SERVER)) fail(`bridge server not found: ${BRIDGE_SERVER}`)
  let source = null
  let extra
  let sessionId
  let base
  if (typeof flags.session === 'string') {
    const cwd = typeof flags.cwd === 'string' ? flags.cwd : DEFAULT_CWD
    if (!isAbsolutePath(cwd)) fail(`--cwd must be absolute: ${cwd}`)
    if (!fs.existsSync(cwd)) fail(`--cwd does not exist: ${cwd}`)
    sessionId = flags.session
    extra = readPromptText(flags, positional, { fail })
    base = {
      label: null,
      cwd,
      mcpConfig: process.env.DEEPSEEK_MCP_CONFIG || null,
      permission: DEFAULT_PERMISSION,
      allowGitWrite: false,
      readOnly: false,
      gpu: false,
      projectRulesSkipped: false,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    }
  } else {
    const jobId = positional[0]
    if (jobId === undefined) fail('resume requires a job id: dsh-offload resume <jobId> ["<extra instructions>"] (or --session ID --cwd DIR)')
    source = reconcileJob(readJob(jobId))
    if (isActiveState(source.state)) {
      fail(`job ${jobId} is still ${source.state} — steer it with \`update\`, or \`cancel\` it before resuming`)
    }
    if (!source.sessionId) {
      fail(`job ${jobId} never recorded a session id, so there is nothing to resume — `
        + `find it with \`sessions --cwd ${source.cwd}\`, then \`resume --session <id> --cwd ${source.cwd}\``)
    }
    sessionId = source.sessionId
    extra = readPromptText(flags, positional.slice(1), { fail })
    base = source
  }

  // Two processes holding one session would interleave writes to its log.
  for (const id of listJobIds()) {
    let other
    try {
      other = readJob(id)
    } catch {
      continue
    }
    if (other.sessionId === sessionId && isActiveState(reconcileJob(other).state)) {
      fail(`session ${sessionId} is still held by job ${id} (worker pid ${other.pid}) — \`cancel ${id}\` first`)
    }
  }

  if (flags['read-only'] === true && flags['allow-git-write'] === true) {
    fail('--read-only and --allow-git-write contradict each other: read-only denies the file writes a commit needs')
  }
  const readOnly = flags['read-only'] === true || (base.readOnly === true && flags['allow-git-write'] !== true)
  const { model, effort, notice: modelNotice } = modelFlagsOrFail(flags, base)
  if (modelNotice !== null) process.stderr.write(`dsh-offload: ${modelNotice}\n`)
  const allowGitWrite = flags['allow-git-write'] === true || (base.allowGitWrite === true && flags['read-only'] !== true)
  let mcpConfig = typeof flags['mcp-config'] === 'string' ? flags['mcp-config'] : base.mcpConfig
  if (mcpConfig !== null && mcpConfig !== undefined && mcpConfig !== '') {
    if (!isAbsolutePath(mcpConfig) || !fs.existsSync(mcpConfig)) fail(`--mcp-config must be an existing absolute path: ${mcpConfig}`)
  } else {
    mcpConfig = null
  }

  const now = Date.now()
  const jobId = newJobId()
  const baseLabel = typeof flags.label === 'string' ? flags.label : base.label
  // Read again on every resume: the file may have changed since the first run,
  // and the record keeps the sha of the content this run was pointed at.
  const skipRules = flags['no-project-rules'] === true || base.projectRulesSkipped === true
  const resumePrompt = extra === '' ? RESUME_PROMPT : `${RESUME_PROMPT}\n\nAdditional instructions for this continuation:\n${extra}`
  const { prompt: sentPrompt, projectRules } = applyProjectRules(resumePrompt, base.cwd, { skip: skipRules })
  const record = {
    jobId,
    label: baseLabel ? `${baseLabel} (resumed)` : null,
    state: 'starting',
    prompt: sentPrompt,
    projectRules,
    projectRulesSkipped: skipRules,
    cwd: base.cwd,
    mcpConfig,
    permission: base.permission ?? DEFAULT_PERMISSION,
    allowGitWrite,
    readOnly,
    gpu: flags.gpu === true || base.gpu === true,
    model,
    effort,
    timeoutMs: typeof flags['timeout-ms'] === 'string' ? Number(flags['timeout-ms']) : (base.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    ...stallFlagsOrFail(flags, base),
    resumeOf: source === null ? null : source.jobId,
    resumeSessionId: sessionId,
    sessionId,
    startedAt: now,
    finishedAt: null,
    elapsedMs: null,
    stopReason: null,
    error: null,
    progressChars: 0,
    host: `${process.platform} ${process.arch}`,
    bridge: path.relative(PROJECT_ROOT, BRIDGE_SERVER),
  }
  launchWorker(record)
  if (source !== null) updateJob(source.jobId, { resumedBy: jobId })

  const job = readJob(jobId)
  if (flags.json === true) {
    print({ ...job, resultFile: null, followCommand: followCommand(jobId) }, true)
    return 0
  }
  process.stdout.write(`${describeJob(job)}\n`)
  return 0
}

async function commandStatus(positional, flags) {
  ensureDirs()
  const jobId = positional[0]
  if (jobId === undefined) fail('status requires a job id')
  const job = reconcileJob(readJob(jobId))
  const stall = await liveStall(job)
  if (flags.json === true) {
    print({ ...job, stall }, true)
    return 0
  }
  process.stdout.write(`${describeJob(job, { stall })}\n`)
  if (job.state === 'running') {
    process.stdout.write(`progress  ${job.progressChars} chars streamed at last notification\n`)
    process.stdout.write('\nThe GUI lists this session but cannot show it running; follow it with:\n')
    process.stdout.write(`  ${followCommand(jobId)}\n`)
  }
  if (flags.log === true && fs.existsSync(workerLogFile(jobId))) {
    process.stdout.write(`\n--- worker log ---\n${fs.readFileSync(workerLogFile(jobId), 'utf8')}`)
  }
  return 0
}

/**
 * Print a job's final result. A failed job also gets the deterministic failure
 * triage appended; it never changes the result.
 * @param positional - `[jobId]`.
 * @param flags - `--json`.
 * @returns process exit code.
 */
async function commandResult(positional, flags) {
  ensureDirs()
  const jobId = positional[0]
  if (jobId === undefined) fail('result requires a job id')
  const job = reconcileJob(readJob(jobId))
  const file = resultFile(jobId)
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  if (flags.json === true) {
    const payload = { jobId, state: job.state, sessionId: job.sessionId, stopReason: job.stopReason ?? null, elapsedMs: job.elapsedMs ?? null, model: job.model ?? null, effort: job.effort ?? null, modelSelection: job.modelSelection ?? null, projectRules: job.projectRules ?? null, result: text }
    print(payload, true)
    return isFailedState(job.state) ? 1 : 0
  }
  if (isActiveState(job.state)) {
    process.stdout.write(`job ${jobId} is still ${job.state}; no result yet.\n${describeJob(job)}\n`)
    return 2
  }
  process.stdout.write(`${describeJob(job)}\n\n--- result ---\n${text === '' ? '(no output captured)\n' : text}`)
  if (job.state === 'error') {
    try {
      const triage = triageJob(jobId, job, { env: process.env })
      if (triage !== null) process.stdout.write(`\n${renderTriageBlock(jobId, triage)}\n`)
    } catch {
      /* triage is advisory; it never changes the result */
    }
  }
  return isFailedState(job.state) ? 1 : 0
}

/**
 * Report what the git write guard did with one job's git writes: whether it was
 * guarded, and the refs a guarded push landed in the sandbox instead of the
 * real remote.
 * @param positional - `[jobId]`.
 * @param flags - `--json` prints the same facts as an object.
 * @returns process exit code: always 0, since "no sandbox" is a state, not a failure.
 */
function commandGuard(positional, flags) {
  ensureDirs()
  const jobId = positional[0]
  if (jobId === undefined) fail('guard requires a job id: dsh-offload guard <jobId>')
  const job = reconcileJob(readJob(jobId))
  const sandbox = gitSandbox(job)
  const refs = sandbox === null ? [] : readSandboxRefs(sandbox)
  if (flags.json === true) {
    print({ jobId, state: job.state, allowGitWrite: job.allowGitWrite === true, gitWrites: job.gitWrites ?? null, sandbox, refs }, true)
    return 0
  }
  process.stdout.write(`job       ${jobId}\n`)
  process.stdout.write(`git       ${job.gitWrites
    ?? (job.allowGitWrite === true ? 'writes allowed (--allow-git-write)' : 'not reported yet (the job has not reached the bridge)')}\n`)
  if (sandbox === null) {
    process.stdout.write('\nNo sandbox to inspect: this job was not guarded, or it has not reported yet.\n')
    return 0
  }
  process.stdout.write(`sandbox   ${sandbox}\n`)
  process.stdout.write(refs.length === 0
    ? '\nEmpty sandbox: the job never pushed, or its push was refused by the pre-push hook.\n'
    : `\n${refs.length} ref(s) the job pushed into the sandbox:\n${refs.map((ref) => `  ${ref}\n`).join('')}`)
  process.stdout.write(`\ninspect   git --git-dir=${sandbox} log --oneline --all\n`)
  process.stdout.write(`          git --git-dir=${sandbox} show <sha>\n`)
  return 0
}

/**
 * Refs a sandbox bare repository received, newest-agnostic `<sha> <refname>` lines.
 * @param sandbox - absolute path of the guard's bare repository.
 * @returns one trimmed line per ref, empty when the sandbox is unreadable.
 */
function readSandboxRefs(sandbox) {
  const out = spawnSync('git', ['--git-dir', sandbox, 'for-each-ref', '--format=%(objectname:short) %(refname)'], { encoding: 'utf8' })
  if (out.error !== undefined || out.status !== 0) return []
  return out.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '')
}

/**
 * Deliver new information / a course correction to a still-running job by
 * relaying it over the worker's socket to the live DeepSeek session.
 * @param positional - `[jobId, ...messageWords]`.
 * @param flags - `--json` prints the response object.
 * @returns process exit code: 0 delivered, 1 failed or rejected.
 */
async function commandUpdate(positional, flags) {
  ensureDirs()
  const jobId = positional[0]
  if (jobId === undefined) fail('update requires a job id: dsh-offload update <jobId> "<new information>" (or --prompt-file FILE, or - for stdin)')
  const message = readPromptText(flags, positional.slice(1), { fail })
  if (message === '') fail(`update requires a message: dsh-offload update ${jobId} "<new information>" (or --prompt-file FILE, or - for stdin)`)
  const job = reconcileJob(readJob(jobId))
  if (job.state !== 'running') {
    const hint = job.state === 'scheduled' ? ' (still waiting for its off-peak window — use `cancel` to drop it instead)' : ''
    fail(`job ${jobId} is not running (state=${job.state}) — nothing to steer${hint}`)
  }

  let response
  try {
    response = await sendSocketRequest(jobSocketFile(jobId, job), { message })
  } catch (error) {
    const detail = error && error.message ? error.message : String(error)
    if (flags.json === true) {
      print({ jobId, ok: false, error: detail }, true)
      return 1
    }
    process.stderr.write(`dsh-offload: update failed: ${detail}\n`)
    return 1
  }
  if (!response.ok) {
    const detail = response.error || 'unknown error'
    if (flags.json === true) {
      print({ jobId, ok: false, error: detail }, true)
      return 1
    }
    process.stderr.write(`dsh-offload: update rejected: ${detail}\n`)
    return 1
  }
  if (flags.json === true) {
    print({ jobId, ok: true, sessionId: job.sessionId, message }, true)
    return 0
  }
  process.stdout.write(`update delivered to job ${jobId} (session ${job.sessionId}).\n`)
  return 0
}

/**
 * Escalating stop for a worker that didn't respond to the graceful cancel: SIGTERM the
 * whole process group first (the worker is a detached group leader, so this also reaches
 * its private bridge child and that bridge's `dsh --profile acp` grandchild), then SIGKILL
 * after a short grace period if anything is still alive.
 * @param pid - the worker's own pid (its process-group id, since it was spawned detached).
 */
async function forceKillWorkerTree(pid) {
  const alive = () => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const tryKill = (target, signal) => {
    try {
      process.kill(target, signal)
    } catch {
      /* already gone, or this platform/pid has no such process group */
    }
  }
  tryKill(-pid, 'SIGTERM')
  tryKill(pid, 'SIGTERM')
  const deadline = Date.now() + 3_000
  while (alive() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200))
  if (alive()) {
    tryKill(-pid, 'SIGKILL')
    tryKill(pid, 'SIGKILL')
  }
}

/**
 * Stop a running job outright — no redirect message, unlike `update`. Tries a graceful
 * cancel through the worker's socket first (interrupts the live session cleanly, the
 * worker settles to `state: cancelled` on its own); falls back to killing the worker's
 * process tree directly if the socket is unreachable or rejects, or if the job has not
 * settled `CANCEL_SETTLE_MS` after the session accepted the cancel (a hung session).
 * @param positional - `[jobId]`.
 * @param flags - `--json` prints the response object.
 * @returns process exit code: 0 cancelled (or already finished), 1 on failure.
 */
/** How long `cancel` waits for a gracefully cancelled job to settle before killing it. */
const CANCEL_SETTLE_MS = 15_000

async function commandCancel(positional, flags) {
  ensureDirs()
  const jobId = positional[0]
  if (jobId === undefined) fail('cancel requires a job id: dsh-offload cancel <jobId>')
  let job = reconcileJob(readJob(jobId))

  if (!isActiveState(job.state)) {
    if (flags.json === true) {
      print({ jobId, ok: true, alreadyState: job.state }, true)
      return 0
    }
    process.stdout.write(`job ${jobId} is already ${job.state} — nothing to cancel.\n`)
    return 0
  }

  let graceful = false
  let gracefulError = null
  try {
    const response = await sendSocketRequest(jobSocketFile(jobId, job), { cancel: true })
    graceful = response.ok === true
    if (!graceful) gracefulError = response.error || 'unknown error'
  } catch (error) {
    gracefulError = error && error.message ? error.message : String(error)
  }

  if (graceful) {
    // Give the worker a moment to settle to a terminal state on disk before reporting.
    const deadline = Date.now() + CANCEL_SETTLE_MS
    while (Date.now() < deadline) {
      job = reconcileJob(readJob(jobId))
      if (!isActiveState(job.state)) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    if (!isActiveState(job.state)) {
      if (flags.json === true) {
        print({ jobId, ok: true, mode: 'graceful', state: job.state }, true)
        return 0
      }
      process.stdout.write(`job ${jobId} cancelled gracefully (state=${job.state}).\n`)
      return 0
    }
    gracefulError = `the session accepted the cancel but the job did not settle within ${humanDuration(CANCEL_SETTLE_MS)}`
  }

  // The graceful path failed (no live socket, the bridge rejected it, or a hung
  // session never ended its turn) — force-stop.
  if (typeof job.pid === 'number') await forceKillWorkerTree(job.pid)
  if (typeof job.bridgePid === 'number') await forceKillWorkerTree(job.bridgePid)
  updateJob(jobId, { state: 'cancelled', error: null, finishedAt: Date.now() })
  try {
    fs.unlinkSync(jobSocketFile(jobId, job))
  } catch {
    /* already gone */
  }
  if (flags.json === true) {
    print({ jobId, ok: true, mode: 'force-killed', gracefulError }, true)
    return 0
  }
  process.stdout.write(
    `job ${jobId} force-cancelled (graceful cancel failed: ${gracefulError}).\n`,
  )
  return 0
}

async function commandWait(positional, flags) {
  ensureDirs()
  const jobId = positional[0]
  if (jobId === undefined) fail('wait requires a job id')
  let job = reconcileJob(readJob(jobId))
  const deadline = typeof flags['timeout-ms'] === 'string'
    ? Date.now() + Number(flags['timeout-ms'])
    : jobSettleDeadline(job, Date.now(), { defaultTimeoutMs: DEFAULT_TIMEOUT_MS })
  const timeoutMs = deadline - Date.now()
  // A wait can last as long as the job does, and a caller watching this
  // process (a terminal, an agent's shell panel) sees nothing until it exits.
  // Print the header at once — the session id and follow link are the point of
  // waiting — then one line per state change and a heartbeat every 15s.
  const human = flags.json !== true
  if (human) {
    process.stdout.write(`${describeJob(job, { full: true })}\n\nwaiting   for the job to settle, up to ${humanDuration(timeoutMs)} `
      + `(until ${new Date(deadline).toISOString()}, then exit ${WAIT_TIMED_OUT_EXIT}); Ctrl-C stops waiting, not the job\n`)
  }

  let lastState = job.state
  let lastLine = Date.now()
  let lastStallCheck = 0
  while (isActiveState(job.state)) {
    if (Date.now() > deadline) {
      process.stderr.write(`dsh-offload: wait timed out after ${timeoutMs}ms; job ${jobId} is still ${job.state} (exit ${WAIT_TIMED_OUT_EXIT}).\n`)
      return WAIT_TIMED_OUT_EXIT
    }
    if (Date.now() - lastStallCheck >= WAIT_STALL_CHECK_MS) {
      lastStallCheck = Date.now()
      const stall = await liveStall(job)
      if (stall !== null && stall.stalled) return reportStalledWait(job, stall, flags)
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    job = reconcileJob(readJob(jobId))
    if (!human) continue
    const now = Date.now()
    if (job.state !== lastState) {
      process.stdout.write(`state     ${lastState} → ${job.state}  (${humanDuration(now - job.startedAt)})\n`)
      lastState = job.state
      lastLine = now
    } else if (now - lastLine >= 15_000) {
      const progress = job.progressChars ? `, progress ${job.progressChars} chars` : ''
      process.stdout.write(`waiting   ${job.state} ${humanDuration(now - job.startedAt)}${progress}\n`)
      lastLine = now
    }
  }
  if (human) process.stdout.write('\n')
  const code = await commandResult([jobId], flags)
  if (job.state !== 'stalled') return code
  if (human && typeof job.resumedBy === 'string') process.stdout.write(`\nresumed   once as ${job.resumedBy}: wait ${job.resumedBy}\n`)
  return WAIT_STALLED_EXIT
}

/** How often `wait` runs the stall check while the job is active. */
const WAIT_STALL_CHECK_MS = 10_000

/**
 * End a `wait` on a job that is still active but no longer progressing, so the
 * orchestrator is woken; the job itself keeps its `--on-stall` policy.
 * @param job - the job record.
 * @param stall - the live check that found the stall.
 * @param flags - `--json`.
 * @returns {@link WAIT_STALLED_EXIT}.
 */
function reportStalledWait(job, stall, flags) {
  if (flags.json === true) {
    print({ jobId: job.jobId, state: job.state, stalled: true, stall, sessionId: job.sessionId ?? null }, true)
  } else {
    process.stdout.write(`STALLED   ${describeStall(stall, humanDuration)}\n`)
  }
  const policy = jobStallPolicy(job)
  const next = policy === 'flag'
    ? `\`cancel ${job.jobId}\` then \`resume ${job.jobId}\`, or keep waiting`
    : `the runner applies --on-stall ${policy}; \`status ${job.jobId}\``
  process.stderr.write(`dsh-offload: job ${job.jobId} is ${job.state} but stalled (exit ${WAIT_STALLED_EXIT}); ${next}.\n`)
  return WAIT_STALLED_EXIT
}

function commandList(positional, flags) {
  ensureDirs()
  const ids = listJobIds()
  const jobs = ids.map((id) => reconcileJob(readJob(id)))
  const shown = flags.all === true ? jobs : jobs.slice(0, 15)
  if (flags.json === true) {
    print(shown, true)
    return 0
  }
  if (shown.length === 0) {
    process.stdout.write('No background jobs recorded.\n')
    return 0
  }
  const rows = shown.map((job) => [
    job.jobId,
    job.state.padEnd(9),
    (job.sessionId || '-').slice(0, 8).padEnd(9),
    humanDuration((job.finishedAt || Date.now()) - job.startedAt).padEnd(7),
    (job.label || job.prompt.split('\n')[0]).slice(0, 60),
  ])
  const header = ['JOB', 'STATE'.padEnd(9), 'SESSION'.padEnd(9), 'AGE'.padEnd(7), 'TASK']
  process.stdout.write(`${[header, ...rows].map((row) => row.join('  ')).join('\n')}\n`)
  return 0
}

async function commandSessions(positional, flags) {
  const cwd = typeof flags.cwd === 'string' ? flags.cwd : undefined
  if (cwd !== undefined && !isAbsolutePath(cwd)) fail(`--cwd must be absolute: ${cwd}`)
  const text = await withBridge({}, async (bridge) => {
    const { text: output } = await bridge.callToolOrThrow('deepseek_list_sessions', cwd === undefined ? {} : { cwd }, { timeoutMs: BRIDGE_BOOT_GRACE_MS })
    return output
  })
  if (flags.json === true) {
    print({ sessions: parseSessionIds(text), raw: text }, true)
    return 0
  }
  process.stdout.write(`${text}\n\nGUI session list (cold — it cannot stream a running job): ${GUI_URL}\n`)
  return 0
}

/**
 * Report which MCP servers a delegation would receive, without running an agent.
 * @param positional - unused; the config path comes from the flag.
 * @param flags - `--mcp-config PATH`, defaulting to DEEPSEEK_MCP_CONFIG.
 * @returns process exit code.
 */
async function commandMcpServers(positional, flags) {
  const configPath = typeof flags['mcp-config'] === 'string'
    ? flags['mcp-config']
    : process.env.DEEPSEEK_MCP_CONFIG || ''
  if (configPath === '') {
    process.stdout.write('No MCP config given and DEEPSEEK_MCP_CONFIG is unset, so delegated sessions get no MCP tools.\n')
    return 0
  }
  if (!isAbsolutePath(configPath)) fail(`--mcp-config must be absolute: ${configPath}`)
  const text = await withBridge({}, async (bridge) => {
    const { text: output } = await bridge.callToolOrThrow('deepseek_mcp_servers', { mcpConfig: configPath }, { timeoutMs: 60_000 })
    return output
  })
  if (flags.json === true) {
    print({ mcpConfig: configPath, report: text }, true)
    return 0
  }
  process.stdout.write(`${text}\n`)
  return 0
}

/**
 * Adopt sessions the GUI never accounted into a Workspace named after the
 * directory each one ran in: the backfill for jobs created before the
 * workspace-attach plugin existed, and the repair path for a run whose
 * grouping request was queued while the GUI was down.
 *
 * Candidates are the sessions this tool recorded job files for (default) or
 * every session in the DSH store with `--all`; anything already accounted for
 * by a Workspace is skipped. Requests go through the same inbox the bridge
 * writes, using the session's recorded directory as the Workspace path — the
 * registry only accepts a session whose stored cwd IS the Workspace path.
 *
 * @param positional - unused.
 * @param flags - `--all`, `--wait-ms N`, `--dry-run`, `--json`.
 * @returns process exit code.
 */
async function commandSyncWorkspace(_positional, flags) {
  const waitMs = positiveFlag(flags['wait-ms'], 15_000)
  const accounted = accountedSessionIds()

  let candidates = []
  if (flags.all === true) {
    const text = await withBridge({}, async (bridge) => {
      const { text: output } = await bridge.callToolOrThrow('deepseek_list_sessions', {}, { timeoutMs: BRIDGE_BOOT_GRACE_MS })
      return output
    })
    candidates = parseSessionRows(text).map((row) => ({ ...row, source: 'store' }))
  } else {
    for (const jobId of listJobIds()) {
      try {
        const job = readJob(jobId)
        if (job.sessionId && job.cwd) candidates.push({ sessionId: job.sessionId, cwd: job.cwd, source: jobId })
      } catch {
        /* a job file being rewritten is not a reason to abort the sweep */
      }
    }
  }

  const seen = new Set()
  const pending = []
  for (const candidate of candidates) {
    if (seen.has(candidate.sessionId) || accounted.has(candidate.sessionId)) continue
    seen.add(candidate.sessionId)
    pending.push(candidate)
  }

  const heartbeat = workspaceHeartbeat()
  const guiUp = await guiReachable()

  if (flags.json !== true) {
    process.stdout.write(`inbox      ${WORKSPACE_ATTACH_DIR}\n`)
    process.stdout.write(`gui        ${guiUp ? 'running' : 'not running'} at ${GUI_URL}`
      + `, plugin ${heartbeat?.fresh === true ? `alive (pid ${heartbeat.pid})` : 'not answering'}\n`)
    process.stdout.write(`accounted  ${accounted.size} session(s) already in a workspace\n`)
  }

  if (pending.length === 0) {
    if (flags.json === true) print({ candidates: candidates.length, pending: 0, results: [] }, true)
    else process.stdout.write('nothing to adopt — every known session is already in a workspace\n')
    return 0
  }
  if (flags.json !== true) {
    process.stdout.write(`pending    ${pending.length} session(s) to adopt\n`)
    for (const candidate of pending) process.stdout.write(`  - ${candidate.sessionId}  ${candidate.cwd}\n`)
  }

  if (flags['dry-run'] === true) {
    if (flags.json === true) print({ pending, results: [], dryRun: true }, true)
    else process.stdout.write('dry run — no requests written\n')
    return 0
  }
  if (heartbeat?.fresh !== true) {
    process.stderr.write(
      `dsh-offload: the GUI plugin is not answering, so nothing will be adopted yet — `
      + `start \`dsh web\` (or activate the workspace-attach row in ${path.join(DSH_HOME, 'profiles', 'web', 'cordis.patch.yml')})\n`,
    )
  }

  for (const candidate of pending) queueWorkspaceRequest(candidate.sessionId, candidate.cwd)
  const answers = await awaitWorkspaceResults(pending.map((candidate) => candidate.sessionId), waitMs)

  const results = pending.map((candidate) => {
    const answer = answers.get(candidate.sessionId)
    if (answer === undefined) return { ...candidate, ok: null, detail: 'no answer yet — the request stays queued' }
    return answer.ok === true
      ? { ...candidate, ok: true, workspace: answer.title, detail: `${answer.created === true ? 'created' : 'joined'} "${answer.title}"` }
      : { ...candidate, ok: false, detail: answer.error }
  })

  if (flags.json === true) {
    print({ pending: pending.length, results }, true)
  } else {
    for (const result of results) {
      const icon = result.ok === true ? 'ok  ' : result.ok === false ? 'FAIL' : 'wait'
      process.stdout.write(`${icon}  ${result.sessionId}  ${result.detail}\n`)
    }
    const adopted = results.filter((result) => result.ok === true).length
    const failed = results.filter((result) => result.ok === false).length
    process.stdout.write(`${adopted} adopted, ${failed} failed, ${results.length - adopted - failed} still queued\n`)
  }
  return results.some((result) => result.ok === false) ? 1 : 0
}

/**
 * Read a positive numeric flag.
 * @param value - raw flag value.
 * @param fallback - value used when absent or unusable.
 * @returns the parsed number or the fallback.
 */
function positiveFlag(value, fallback) {
  const parsed = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Whether a profile patch declares image input for one catalog model id.
 * @param patchText - contents of the profile's patch file.
 * @param id - the catalog model id to look for.
 * @returns true when that model's own entry lists `image`.
 */
function catalogDeclaresImage(patchText, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const lines = patchText.split('\n')
  const index = lines.findIndex(line => new RegExp(`^\\s*- id: ${escaped}\\s*$`).test(line))
  if (index < 0) return false
  const entry = []
  for (let line = index + 1; line < lines.length; line += 1) {
    if (/^\s*- id: /.test(lines[line])) break
    entry.push(lines[line])
  }
  return /inputModalities\s*:\s*\[[^\]]*image/.test(entry.join('\n'))
}

/**
 * The real project instruction files the orchestrator rule lives in. CLAUDE.md
 * is commonly a symlink to AGENTS.md, so candidates are resolved and
 * de-duplicated; a project with neither reports the CLAUDE.md it would gain.
 * @param project - absolute project directory.
 * @returns absolute paths to check, at least one.
 */
function orchestratorRuleFiles(project) {
  const candidates = [path.join(project, 'CLAUDE.md'), path.join(project, 'AGENTS.md')]
  const files = []
  const seen = new Set()
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue
    const real = fs.realpathSync(candidate)
    if (seen.has(real)) continue
    seen.add(real)
    files.push(real)
  }
  return files.length > 0 ? files : [candidates[0]]
}

/**
 * Whether instruction text carries the managed rule block or a hand-written rule.
 * @param text - file contents.
 * @returns true when either form is present.
 */
function hasOrchestratorRule(text) {
  return text.split('\n').some(line => line.trim() === ORCHESTRATOR_RULE_BEGIN)
    || text.includes(ORCHESTRATOR_RULE_SENTINEL)
}

/**
 * Run a bridge's `--probe` mode.
 * @param serverPath - the bridge's `server.cjs`.
 * @returns the probe report, or null when that bridge has no `--probe` (it then
 *   starts its stdio server, sees stdin closed, and exits without a report).
 */
function probeBridge(serverPath) {
  const out = spawnSync(process.execPath, [serverPath, '--probe'], {
    cwd: PROJECT_ROOT,
    // One boot is enough for a health check, and its limit must end before this one
    // does: a killed probe prints no report and reads as a bridge without `--probe`.
    env: { ...process.env, DEEPSEEK_MCP_INIT_ATTEMPTS: '1' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 150_000,
  })
  const line = (out.stdout || '').trim().split('\n').pop()
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

/**
 * Doctor verdict for `start --gpu`: the bridge's Bubblewrap runner must be
 * executable, `bwrap` must be on PATH, and the detail names the GPU device
 * nodes a job would see. A host with no GPU node passes: --gpu binds nothing there.
 * @returns `[ok, detail]` for the doctor's push.
 */
function describeGpuPassthrough() {
  const runner = path.join(fs.realpathSync(path.dirname(BRIDGE_SERVER)), 'bwrap-gpu.sh')
  try {
    fs.accessSync(runner, fs.constants.X_OK)
  } catch {
    return [false, `${runner} is missing or not executable — update the package: install.sh --update`]
  }
  if (spawnSync('bwrap', ['--version'], { stdio: 'ignore' }).status !== 0) {
    return [false, 'bwrap is not on PATH — --gpu jobs would fail to start their sandboxed commands']
  }
  let nodes = []
  try {
    nodes = fs.readdirSync('/dev').filter((name) => /^nvidia(\d+|ctl|-uvm|-uvm-tools|-modeset)$/.test(name) || name === 'dri').sort()
  } catch {
    /* no /dev to read: no nodes */
  }
  return [true, nodes.length === 0
    ? 'runner ready, but this host has no GPU device node — --gpu binds nothing here'
    : `runner ready — --gpu binds /dev/${nodes.join(' /dev/')} into the job's sandbox (default: none)`]
}

/** Package files the installer links into a project, relative to both roots. */
const PROJECT_CODE_ENTRIES = [
  path.join('.agents', 'mcp-deepseek', 'server.cjs'),
  path.join('.agents', 'mcp-deepseek', 'git-guard.cjs'),
  path.join('.agents', 'mcp-deepseek', 'model-policy.cjs'),
  path.join('.agents', 'skills', 'deepseek-offload', 'scripts', 'dsh-offload.mjs'),
  path.join('.agents', 'skills', 'deepseek-offload', 'scripts', 'session-tail.mjs'),
]

/**
 * Project entries whose contents differ from this package's files: the project
 * entries the installer created, plus the bridge path each agent MCP config names.
 * A missing entry is not stale; `--no-project-links` leaves entries absent.
 * @param project - absolute project directory.
 * @returns project-relative (or absolute, outside the project) paths that are stale.
 */
function staleProjectEntries(project) {
  const packageRoot = path.dirname(AGENTS_ROOT)
  const same = (a, b) => {
    try {
      return fs.realpathSync(a) === fs.realpathSync(b) || fs.readFileSync(a).equals(fs.readFileSync(b))
    } catch {
      return true
    }
  }
  const pairs = path.resolve(project) === path.resolve(packageRoot)
    ? []
    : PROJECT_CODE_ENTRIES.map((rel) => [path.join(project, rel), path.join(packageRoot, rel)])
  for (const config of [path.join(project, '.mcp.json'), path.join(project, '.agents', 'mcp_config.json')]) {
    let server
    try {
      server = JSON.parse(fs.readFileSync(config, 'utf8'))?.mcpServers?.deepseek
    } catch {
      continue
    }
    const script = (server?.args ?? []).find((arg) => typeof arg === 'string' && arg.endsWith('server.cjs'))
    if (script !== undefined) pairs.push([path.resolve(project, script), BRIDGE_SERVER])
  }
  const stale = []
  for (const [entry, source] of pairs) {
    if (!fs.existsSync(entry) || same(entry, source)) continue
    const relative = path.relative(project, entry)
    const shown = relative.startsWith('..') || path.isAbsolute(relative) ? entry : relative
    if (!stale.includes(shown)) stale.push(shown)
  }
  return stale
}

/**
 * Verify the toolchain prerequisites and the two facts that decide whether a
 * delegated session will be grouped under its project folder: the workspace
 * plugin must be answering, and the GUI must be running to answer at all.
 * @param _positional - unused.
 * @param flags - `--json`.
 * @returns process exit code; 1 when a check fails.
 */
async function commandDoctor(_positional, flags) {
  const checks = []
  const push = (name, ok, detail) => checks.push({ name, ok, detail })

  const major = Number(process.versions.node.split('.')[0])
  push('node >= 18', major >= 18, `node ${process.versions.node}`)
  push('bridge server', fs.existsSync(BRIDGE_SERVER), BRIDGE_SERVER)

  const dshHome = process.env.DSH_HOME || path.join(process.env.HOME || '', '.dsh')
  push('DSH_HOME exists', fs.existsSync(dshHome), dshHome)

  const patchFile = path.join(dshHome, 'profiles', 'acp', 'cordis.patch.yml')
  let model = null
  let patchText = ''
  if (fs.existsSync(patchFile)) {
    patchText = fs.readFileSync(patchFile, 'utf8')
    const match = /^\s*model:\s*(\S+)\s*$/m.exec(patchText)
    model = match === null ? null : match[1]
  }
  push('acp profile patch', model !== null, model === null ? `no model override in ${patchFile}` : `model=${model} (${patchFile})`)
  // Owner ruling 2026-11-07: pro models are blocked in code. The check proves
  // the refusal is live (the policy refuses deepseek-v4-pro) and that the
  // profile pin does not name a pro id the bridge would have to refuse.
  const proRefused = (() => {
    try {
      resolveModelFlags({ model: 'deepseek-v4-pro' })
      return false
    } catch (error) {
      return error instanceof ModelFlagError
    }
  })()
  const pinBlocked = model !== null && isBlockedModel(model)
  push('pro model block', proRefused && !pinBlocked, !proRefused
    ? '--model deepseek-v4-pro is NOT refused — the model policy is broken'
    : pinBlocked
      ? `acp profile pins ${model}, a blocked pro model; jobs would be refused — re-run install.sh (pins ${SAFE_MODEL}) or edit ${patchFile}`
      : `deepseek-v4-pro and every pro id refused (owner ruling 2026-11-07); allowed: ${JOB_MODELS.join(', ')}`)
  // A pin that names a model the provider's catalog does not carry still runs,
  // but text-only: image jobs under it are refused at the first read. The
  // provider declares the vision model itself; every other id must be declared
  // by the profile, which is what the installer's catalog row does.
  const declaredVision = new Set(['deepseek-v4-flash-vision-exp'])
  push('model accepts images', model === null || declaredVision.has(model) || catalogDeclaresImage(patchText, model), model === null
    ? 'no pinned model to check'
    : declaredVision.has(model)
      ? `model=${model} (provider catalog)`
      : catalogDeclaresImage(patchText, model)
        ? `model=${model} (declared in ${patchFile})`
        : `model=${model} does not declare image input — image jobs would be refused; add it to the llm-deepseek catalog in ${patchFile}`)
  push('job store writable', (() => {
    try {
      ensureDirs()
      const probe = path.join(JOBS_DIR, `.probe-${process.pid}`)
      fs.writeFileSync(probe, 'ok')
      fs.unlinkSync(probe)
      return true
    } catch {
      return false
    }
  })(), JOBS_DIR)

  // Read-only delegation rides a late `--patch` overlay that targets the
  // sandbox-policy row, so the profile must actually compose the bundle that
  // declares it; a profile without the base bundle would ignore the overlay.
  const acpManifest = path.join(dshHome, 'profiles', 'acp', 'package.json')
  let acpBundles = []
  try {
    acpBundles = JSON.parse(fs.readFileSync(acpManifest, 'utf8'))?.dsh?.profile?.bundles ?? []
  } catch {
    /* a missing or unreadable manifest is reported by the check itself */
  }
  const hasBase = acpBundles.includes('@deepseek-ai/dsh-base')
  push('read-only delegation', hasBase, hasBase
    ? 'acp composes @deepseek-ai/dsh-base — --read-only pins sandbox-policy to read-only through a --patch overlay'
    : `acp bundles (${acpBundles.join(', ') || 'none'}) omit @deepseek-ai/dsh-base — verify the overlay still targets a sandbox-policy row before trusting --read-only`)

  push('gpu passthrough (--gpu)', ...describeGpuPassthrough())

  const mcpConfig = process.env.DEEPSEEK_MCP_CONFIG || ''
  if (mcpConfig === '') {
    push('MCP config', true, 'DEEPSEEK_MCP_CONFIG unset — delegated jobs get no MCP tools')
  } else if (fs.existsSync(mcpConfig)) {
    push('MCP config', true, `${mcpConfig} (forwarded into every session)`)
  } else {
    push('MCP config', false, `DEEPSEEK_MCP_CONFIG points at a missing file: ${mcpConfig}`)
  }

  // Grouping: a GUI that runs without the plugin cannot file sessions under
  // their project, which is the failure this check exists to name.
  const heartbeat = workspaceHeartbeat()
  const guiUp = await guiReachable()
  if (heartbeat?.fresh === true) {
    push('workspace grouping', true, `plugin alive (pid ${heartbeat.pid}, ${Math.round(heartbeat.ageMs / 1000)}s ago) — sessions join their project folder`)
  } else if (guiUp) {
    push('workspace grouping', false, `${GUI_URL} is running but the workspace-attach plugin is not answering — `
      + `activate it in ${path.join(DSH_HOME, 'profiles', 'web', 'cordis.patch.yml')}, or delegated sessions stay Ungrouped`)
  } else {
    push('workspace grouping', true, `GUI not running — adoption requests queue in ${WORKSPACE_ATTACH_DIR} and are applied when \`dsh web\` starts`)
  }

  // `resume` needs a bridge that forwards resumeSessionId and a Harness whose
  // ACP agent advertises session/resume; the probe answers both without a model turn.
  const probe = probeBridge(BRIDGE_SERVER)
  const bridgeResume = probe?.tools?.find((tool) => tool.name === 'deepseek_agent')?.inputs?.includes('resumeSessionId') === true
  push('bridge supports resume', bridgeResume, probe === null
    ? `${BRIDGE_SERVER} predates --probe — update the package: install.sh --update`
    : bridgeResume
      ? `${probe.name} v${probe.version}`
      : `${probe.name} v${probe.version} has no resumeSessionId — update the package: install.sh --update`)
  const acpResume = probe?.acp?.agentCapabilities?.sessionCapabilities?.resume !== undefined
  push('dsh acp session/resume', acpResume, probe === null
    ? 'not probed (bridge predates --probe)'
    : probe.acpError !== null
      ? `dsh --profile acp did not initialize: ${probe.acpError}`
      : acpResume
        ? `${probe.acp.agentInfo?.name ?? 'acp agent'} ${probe.acp.agentInfo?.version ?? ''} advertises resume`.trim()
        : 'the Harness ACP agent does not advertise session/resume — update the DeepSeek Harness checkout')

  // A project entry that is a copy (or a link into another, older checkout)
  // keeps running old code after the package is updated.
  const stale = staleProjectEntries(PROJECT_ROOT)
  push('project entries current', stale.length === 0, stale.length === 0
    ? 'every project entry and MCP bridge path matches this package'
    : `${stale.join(', ')} differ from this package — re-run install.sh --update`)

  // The orchestrator rule lives in the project's own instruction files; a
  // hand-written rule counts, so this only fails when the project has neither.
  // Informational: a project without a rules file is valid, its jobs simply
  // get the prompt as written.
  const rulesCwd = typeof flags.cwd === 'string' ? flags.cwd : DEFAULT_CWD
  const rulesTop = fs.existsSync(rulesCwd) ? gitTopLevel(rulesCwd) : null
  const projectRules = rulesTop === null ? null : findProjectRules(rulesCwd)
  push('project rules file', true, projectRules !== null
    ? `${projectRules.path} sha256=${projectRules.sha256} — start and resume in ${rulesCwd} tell the job to read it first`
    : rulesTop === null
      ? `none — ${rulesCwd} is not inside a git work tree`
      : `none — no ${path.join(rulesTop, PROJECT_RULES_RELATIVE)}; jobs get the prompt as written`)

  const ruleFiles = orchestratorRuleFiles(PROJECT_ROOT)
  const ruleFile = ruleFiles.find(file => fs.existsSync(file) && hasOrchestratorRule(fs.readFileSync(file, 'utf8')))
  push('orchestrator rule', ruleFile !== undefined, ruleFile
    ?? `${ruleFiles.join(' or ')} has no managed orchestrator rule — re-run install.sh to insert it`)

  if (flags.json === true) {
    print({ checks, ok: checks.every((check) => check.ok) }, true)
    return checks.every((check) => check.ok) ? 0 : 1
  }
  for (const check of checks) process.stdout.write(`${check.ok ? 'ok  ' : 'FAIL'}  ${check.name} — ${check.detail}\n`)
  return checks.every((check) => check.ok) ? 0 : 1
}

/**
 * Report DeepSeek's current peak/off-peak pricing window and when it next flips —
 * the planning primitive `start --defer-to-off-peak` uses internally, exposed
 * directly so a caller can decide up front whether deferring is worth it.
 * @param positional - unused.
 * @param flags - `--tz IANA_NAME` (default: system timezone), `--json`.
 * @returns 0 always.
 */
function commandWindow(_positional, flags) {
  const tz = typeof flags.tz === 'string' ? flags.tz : Intl.DateTimeFormat().resolvedOptions().timeZone
  const now = Date.now()
  const peak = isPeakAt(now)
  const info = { nowUtc: new Date(now).toISOString(), nowLocal: formatLocal(now, tz), tz, status: peak ? 'peak' : 'off-peak' }
  if (peak) {
    const boundary = nextOffPeakStart(now)
    Object.assign(info, {
      offPeakStartsUtc: new Date(boundary).toISOString(),
      offPeakStartsLocal: formatLocal(boundary, tz),
      msUntilOffPeak: boundary - now,
    })
  } else {
    const boundary = nextPeakStart(now)
    Object.assign(info, {
      peakStartsUtc: new Date(boundary).toISOString(),
      peakStartsLocal: formatLocal(boundary, tz),
      msUntilPeak: boundary - now,
    })
  }
  if (flags.json === true) {
    print(info, true)
    return 0
  }
  process.stdout.write(`now       ${info.nowLocal} (${tz})  =  ${info.nowUtc}\n`)
  process.stdout.write(`status    ${info.status}  (peak = full price, off-peak = half price)\n`)
  if (peak) {
    process.stdout.write(
      `off-peak  starts ${info.offPeakStartsLocal} (${tz})  =  ${info.offPeakStartsUtc}  (in ${humanDuration(info.msUntilOffPeak)})\n`,
    )
  } else {
    process.stdout.write(
      `peak      starts ${info.peakStartsLocal} (${tz})  =  ${info.peakStartsUtc}  (in ${humanDuration(info.msUntilPeak)})\n`,
    )
  }
  process.stdout.write('\nDeepSeek peak = 01:00-04:00 & 06:00-10:00 UTC, Mon-Fri (source: api-docs.deepseek.com/quick_start/pricing).\n')
  return 0
}

async function commandBalance(_positional, flags) {
  const resolved = resolveApiKey()
  if (resolved.key === null) {
    fail(`no DEEPSEEK_API_KEY found (looked in: ${resolved.tried.join(', ')})`)
  }
  let parsed
  try {
    parsed = await fetchBalance({ apiKey: resolved.key })
  } catch (error) {
    fail(error instanceof BalanceError ? error.message : `balance failed: ${error && error.message ? error.message : String(error)}`)
  }
  if (typeof flags.snapshot === 'string') {
    const records = snapshotRecords(parsed, new Date().toISOString())
    appendSnapshot(flags.snapshot, records)
    process.stderr.write(`dsh-offload: appended ${records.length} snapshot line(s) to ${flags.snapshot}\n`)
  }
  if (flags.json === true) {
    print({ is_available: parsed.isAvailable, balance_infos: parsed.balances }, true)
  } else {
    process.stdout.write(formatBalance(parsed))
  }
  return parsed.isAvailable ? 0 : 4
}

function usage() {
  process.stdout.write(`dsh-offload — background DeepSeek delegation through the MCP bridge

  doctor [--cwd DIR] [--json]  verify bridge, DSH_HOME, acp model, MCP config and job store,
                               and name the project rules file jobs in DIR would read
  window [--tz IANA] [--json]  DeepSeek peak/off-peak status now, and when it next flips
  balance [--json] [--snapshot FILE.jsonl]
                               DeepSeek account balance per currency (GET /user/balance);
                               --snapshot appends one JSON line per currency, stamped
                               "at" (UTC), so two snapshots difference to the spend.
                               Exit 1 on HTTP/auth failure, 4 when is_available is false
  start "<prompt>" [flags]     launch a background job; prints job id + session id
                                 --prompt-file FILE, -f FILE   read the prompt from FILE
                                   (use this for multi-line prompts: backticks and
                                   code blocks in a quoted argument are evaluated by
                                   the shell as command substitution)
                                 -   read the prompt from stdin (or pipe it: no
                                   prompt argument and stdin is not a TTY)
                                 --cwd DIR (absolute, default ${DEFAULT_CWD})
                                 --mcp-config FILE (Claude .mcp.json / Gemini mcp_config.json)
                                 --label NAME  --permission allow|reject
                                 --allow-git-write  lift the git write guard, so the job
                                   may commit and push (default: both are refused
                                   and pushes to origin land in a sandbox)
                                 --read-only  pin the job to the read-only file policy,
                                   so it cannot modify a file at all (default:
                                   workspace-write, mutations inside the workspace)
                                 --gpu  bind the host's GPU device nodes (/dev/nvidia*,
                                   /dev/dri) into the job's bwrap sandbox, for CUDA,
                                   Vulkan or wgpu compute (default: no GPU in the sandbox)
                                 --model deepseek-flash  model for this job (default:
                                   the acp profile pin). deepseek-v4-pro and every
                                   other "pro" id are refused (owner ruling 2026-11-07)
                                 --effort none|low|high|max  thinking effort (default
                                   high; none disables thinking). Higher effort costs
                                   more: see the skill's model table
                                 --timeout-ms N  wall-clock cap from the start (from the
                                   off-peak wake when deferred), boot included; the job is
                                   stopped and ends timed_out, its files left in the cwd
                                 --stall-ms N  no-progress watchdog (default 900000 = 15 min,
                                   0 = off): no new session record or live frame for N ms
                                   flags the job stalled; an open tool call whose process
                                   is still alive is not a stall
                                 --on-stall flag|cancel|resume  what the worker does on a
                                   stall (default flag: status/wait report it; cancel: stop,
                                   ends stalled; resume: stop, then resume once)
                                 --detach  --wait-session-ms N  --json
                                 --defer-to-off-peak   if pricing is peak now, wait for
                                   off-peak before running (half price); no-op if already off-peak
                                 --no-project-rules  do not point the job at the
                                   project rules file (default: when <git toplevel of
                                   --cwd>/${PROJECT_RULES_RELATIVE} exists, the prompt
                                   starts with one line telling the job to read it first)
  resume <jobId> ["<extra>"]   continue an interrupted job's session in a new job
                                 (same cwd, guards and history; the agent re-checks
                                 the workspace first). --prompt-file FILE, -f FILE
                                 or - (stdin) give the extra text without the shell
                                 (use it for any text with backticks). --session ID --cwd DIR resumes
                                 a session with no job record; --label --timeout-ms
                                   (the same wall-clock cap, from the resume)
                                 --read-only --allow-git-write --gpu (a --gpu job
                                   resumes with the GPU) --mcp-config
                                 --no-project-rules (the rules line is added again,
                                   from the file's current content)
                                 --stall-ms --on-stall (default: the original job's)
                                 --model --effort (default: the original job's; a
                                   job that ran on v4-pro resumes on deepseek-flash) --json
  status <jobId> [--json] [--log]   job state, session id and GUI follow-up
  result <jobId> [--json]      final report text, plus the deterministic failure
                               triage when the job ended in error; exit 1 for
                               error, timed_out and stalled
  guard  <jobId> [--json]      git write guard state, and any refs the job pushed
                               into its sandbox instead of the real remote
  wait   <jobId> [--timeout-ms N] [--json]
                               block until the job settles, then print the result;
                               default limit is the job's own timeout + 2 min;
                               exit 2 when it gives up with the job still running,
                               exit 3 when the job is stalled (still running with no
                               progress for its --stall-ms, or stopped by --on-stall)
  update <jobId> "<new info>" [--json]  steer a running job onto the right track
                                 --prompt-file FILE, -f FILE, or - (stdin) give the
                                 message without the shell (use it for backticks)
  cancel <jobId> [--json]      stop a running job outright, no redirect
  list   [--all] [--json]      recent jobs
  sessions [--cwd DIR] [--json]     sessions in the shared DSH store (what the GUI shows)
  sync-workspace [--all] [--dry-run] [--wait-ms N] [--json]
                               file sessions under a workspace named after the
                               directory each ran in (backfill for jobs that
                               landed in the GUI's Ungrouped bucket when
                               --all covers every session in the store)
  mcp-servers [--mcp-config FILE] [--json]   which MCP servers a job would receive

Environment: DSH_HOME, DEEPSEEK_MCP_DEFAULT_CWD, DEEPSEEK_MCP_PERMISSION,
             DEEPSEEK_MCP_TIMEOUT_MS, DEEPSEEK_MCP_CONFIG, DEEPSEEK_MCP_SKIP,
             DEEPSEEK_MCP_ALLOW_GIT_WRITE (=1 lifts the git write guard for a job
             whose task genuinely must commit or push; --allow-git-write sets it),
             DEEPSEEK_MCP_READ_ONLY (=1 pins a job to the read-only file policy;
             --read-only sets it),
             DEEPSEEK_MCP_GPU (=1 binds the GPU device nodes into the sandbox;
             --gpu sets it),
             DEEPSEEK_WORKSPACE_ATTACH (=0 to stop asking the GUI to group jobs),
             DEEPSEEK_WORKSPACE_ATTACH_DIR, DEEPSEEK_WORKSPACE_ATTACH_WAIT_MS,
             DSH_OFFLOAD_JOB_DIR, DSH_GUI_URL
`)
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
/** Commands whose first positional argument is a job id. */
const JOB_ID_COMMANDS = new Set(['status', 'result', 'update', 'cancel', 'wait', 'resume'])

/**
 * Re-run this command against the store that holds `jobId`, when the local
 * store does not. The child gets that store's job root and project root, so
 * every path (record, result, socket, bridge cwd) is the one the job uses.
 * @param command - the subcommand.
 * @param jobId - its first positional argument.
 * @returns the child's exit code, or null when no redirect applies.
 */
function redirectToJobStore(command, jobId) {
  if (!JOB_ID_COMMANDS.has(command) || typeof jobId !== 'string' || jobId === '') return null
  if (process.env.DSH_OFFLOAD_REDIRECTED === '1' || fs.existsSync(jobFile(jobId))) return null
  const store = lookupJobStore(jobId, JOB_ROOT)
  if (store === null) return null
  process.stderr.write(`dsh-offload: job ${jobId} is stored in ${store.jobRoot}; reading it there\n`)
  const child = spawnSync(process.execPath, process.argv.slice(1), {
    stdio: 'inherit',
    env: { ...process.env, DSH_OFFLOAD_JOB_DIR: store.jobRoot, DSH_BRIDGE_PROJECT_ROOT: store.projectRoot, DSH_OFFLOAD_REDIRECTED: '1' },
  })
  if (child.error) fail(`could not follow job ${jobId} to ${store.jobRoot}: ${child.error.message}`)
  return typeof child.status === 'number' ? child.status : 1
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  // The command's own flag spec gates every token before any side effect: an
  // unknown or malformed flag calls `fail` here, not inside the command.
  const { positional, flags } = parseArgs(rest, specForCommand(command), fail)

  // A job id this directory's store does not hold may live in another
  // project's store (the one `start` ran from): follow the job index there.
  const redirected = redirectToJobStore(command, positional[0])
  if (redirected !== null) {
    process.exitCode = redirected
    return
  }

  switch (command) {
    case '__run': {
      const jobId = positional[0]
      if (jobId === undefined) fail('internal worker mode requires a job id')
      // A worker that dies without a trace must not leave the job "running" forever.
      const crash = (error) => {
        try {
          updateJob(jobId, { state: 'error', error: `worker crashed: ${error && error.message ? error.message : String(error)}`, finishedAt: Date.now() })
        } catch {
          /* the job file may be gone */
        }
        process.exit(1)
      }
      process.on('uncaughtException', crash)
      process.on('unhandledRejection', crash)
      process.exitCode = await runWorker(jobId)
      return
    }
    case 'start':
      process.exitCode = await commandStart(positional, flags)
      return
    case 'resume':
      process.exitCode = await commandResume(positional, flags)
      return
    case 'status':
      process.exitCode = await commandStatus(positional, flags)
      return
    case 'result':
      process.exitCode = await commandResult(positional, flags)
      return
    case 'guard':
      process.exitCode = commandGuard(positional, flags)
      return
    case 'update':
      process.exitCode = await commandUpdate(positional, flags)
      return
    case 'cancel':
      process.exitCode = await commandCancel(positional, flags)
      return
    case 'wait':
      process.exitCode = await commandWait(positional, flags)
      return
    case 'list':
      process.exitCode = commandList(positional, flags)
      return
    case 'sessions':
      process.exitCode = await commandSessions(positional, flags)
      return
    case 'mcp-servers':
      process.exitCode = await commandMcpServers(positional, flags)
      return
    case 'sync-workspace':
      process.exitCode = await commandSyncWorkspace(positional, flags)
      return
    case 'doctor':
      process.exitCode = await commandDoctor(positional, flags)
      return
    case 'window':
      process.exitCode = commandWindow(positional, flags)
      return
    case 'balance':
      process.exitCode = await commandBalance(positional, flags)
      return
    case undefined:
    case 'help':
    case '--help':
      usage()
      return
    default:
      fail(`unknown command: ${command} (run \`dsh-offload help\`)`)
  }
}

try {
  await main()
} catch (error) {
  // Bridge-side failures (bad MCP config, unresolvable command) arrive with the
  // failing field already named; a stack trace here would only bury it.
  fail(error && error.message ? error.message : String(error))
}
