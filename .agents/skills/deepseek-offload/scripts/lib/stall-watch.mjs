/**
 * No-progress watchdog: a live worker process is not evidence that its job is
 * progressing. A running job is stalled when its session log and live frame
 * channel stop growing for the job's stall window, unless a tool call is open and
 * a process started for it is still alive (a long build or test prints nothing to
 * the log until it returns). A turn that ended without the job settling is
 * stalled after a short grace, whatever the window.
 */

import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { readSessionRecords } from './session-log.mjs'
import { sessionLogPath } from './worker-liveness.mjs'

/** Default stall window: no new session record for this long flags the job. */
export const DEFAULT_STALL_MS = 15 * 60_000

/** After `turn/end` the job settles within seconds; this long without it is a stall. */
export const TURN_END_GRACE_MS = 2 * 60_000

/** Exit code of `wait` (and `status --check`) for a stalled job. */
export const WAIT_STALLED_EXIT = 3

/** What the worker does when its job stalls; `flag` only records it. */
export const STALL_POLICIES = Object.freeze(['flag', 'cancel', 'resume'])

/** A process started this long before the tool call record still counts as the tool's. */
const TOOL_START_SLACK_MS = 2_000

/**
 * Validate `--stall-ms`.
 * @param value - the flag's text.
 * @returns the window in ms; 0 turns the watchdog off.
 * @throws when the value is not a non-negative integer.
 */
export function parseStallMs(value) {
  const ms = Number(value)
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error(`--stall-ms must be a non-negative integer (0 turns the watchdog off): ${value}`)
  return ms
}

/**
 * Validate `--on-stall`.
 * @param value - the flag's text.
 * @returns one of {@link STALL_POLICIES}.
 * @throws for any other value.
 */
export function parseStallPolicy(value) {
  if (!STALL_POLICIES.includes(value)) throw new Error(`--on-stall must be one of ${STALL_POLICIES.join(', ')}: ${value}`)
  return value
}

/** The job's stall window, the default for a record written before the watchdog. */
export function jobStallMs(job) {
  return typeof job.stallMs === 'number' ? job.stallMs : DEFAULT_STALL_MS
}

/** The job's stall policy, `flag` for a record written before the watchdog. */
export function jobStallPolicy(job) {
  return STALL_POLICIES.includes(job.onStall) ? job.onStall : 'flag'
}

function mtimeMs(file) {
  if (file === null) return 0
  try {
    return fs.statSync(file).mtimeMs
  } catch {
    return 0
  }
}

/** The live frame channel beside one durable log generation. */
function streamChannel(logPath) {
  for (const suffix of ['.jsonl.zstd', '.jsonl']) {
    if (logPath.endsWith(suffix)) return `${logPath.slice(0, -suffix.length)}.stream.jsonl`
  }
  return null
}

/**
 * The tail state of a session log.
 * @param records - every record of the log, oldest first.
 * @returns the last record's type and time, the open tool call (counted from
 *   `tool/call` and `tool/result`), and the `turn/end` reason when the log ends there.
 */
export function summarizeRecords(records) {
  let open = 0
  let openToolSince = null
  let openToolName = null
  for (const record of records) {
    if (record.type === 'tool/call') {
      if (open === 0) {
        openToolSince = record.time
        openToolName = record.data?.name ?? null
      }
      open += 1
    } else if (record.type === 'tool/result' && open > 0) {
      open -= 1
      if (open === 0) {
        openToolSince = null
        openToolName = null
      }
    } else if (record.type === 'step/start' || record.type === 'turn/end') {
      open = 0
      openToolSince = null
      openToolName = null
    }
  }
  const last = records.at(-1)
  const turnEnded = last?.type === 'turn/end'
  const reason = last?.data?.reason
  return {
    lastType: last?.type ?? null,
    lastAt: typeof last?.time === 'number' ? last.time : null,
    openToolSince,
    openToolName,
    turnEnded,
    turnEndReason: turnEnded ? [reason?.kind, reason?.reason?.kind].filter(Boolean).join(': ') || null : null,
  }
}

let clockTicks = null
function clockTicksPerSecond() {
  if (clockTicks === null) {
    const out = spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8' })
    const value = Number(out.stdout)
    clockTicks = out.status === 0 && value > 0 ? value : 100
  }
  return clockTicks
}

function bootTimeMs() {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n').find((row) => row.startsWith('btime '))
    return line === undefined ? null : Number(line.slice(6)) * 1000
  } catch {
    return null
  }
}

/** Every process's parent and start time, from /proc; empty off Linux. */
function processTable() {
  const boot = bootTimeMs()
  const table = new Map()
  let names
  try {
    names = fs.readdirSync('/proc')
  } catch {
    return table
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8')
      const close = stat.lastIndexOf(')')
      const fields = stat.slice(close + 2).trim().split(' ')
      // fields[0] is field 3 (state): ppid is field 4, starttime field 22.
      if (fields[0] === 'Z') continue
      table.set(Number(name), {
        ppid: Number(fields[1]),
        startedAt: boot === null ? null : boot + (Number(fields[19]) / clockTicksPerSecond()) * 1000,
        command: stat.slice(stat.indexOf('(') + 1, close),
      })
    } catch {
      /* the process exited while the table was read */
    }
  }
  return table
}

/**
 * Live descendants of one process started at or after a time: the processes a
 * tool call spawned, as opposed to MCP servers that run for the whole session.
 * @param rootPid - the job's bridge (or worker) pid.
 * @param sinceMs - the tool call's start.
 * @param table - process table, for tests.
 * @returns `{ pid, startedAt, command }` for each such descendant.
 */
export function toolProcesses(rootPid, sinceMs, table = processTable()) {
  const children = new Map()
  for (const [pid, entry] of table) {
    if (!children.has(entry.ppid)) children.set(entry.ppid, [])
    children.get(entry.ppid).push(pid)
  }
  const found = []
  const queue = [...(children.get(rootPid) ?? [])]
  while (queue.length > 0) {
    const pid = queue.shift()
    const entry = table.get(pid)
    if (entry.startedAt !== null && entry.startedAt >= sinceMs - TOOL_START_SLACK_MS) {
      found.push({ pid, startedAt: entry.startedAt, command: entry.command })
    }
    queue.push(...(children.get(pid) ?? []))
  }
  return found
}

/**
 * Decide whether a job is stalled from its last activity.
 * @param input - `now`, `stallMs`, `activityAt` (newest sign of progress),
 *   `summary` from {@link summarizeRecords} or null, and the open tool's `tools`.
 * @returns `stalled`, `quietMs`, and a one-line `reason`.
 */
export function assessStall({ now, stallMs, activityAt, summary, tools }) {
  const quietMs = Math.max(0, now - activityAt)
  if (summary?.turnEnded === true && quietMs >= Math.min(stallMs, TURN_END_GRACE_MS)) {
    return {
      stalled: true,
      quietMs,
      reason: `the session's turn ended (${summary.turnEndReason ?? 'no reason'}) but the job did not settle`,
    }
  }
  if (quietMs < stallMs) return { stalled: false, quietMs, reason: null }
  if (summary?.openToolSince != null && tools.length > 0) {
    const tool = summary.openToolName ?? 'tool'
    return { stalled: false, quietMs, reason: `${tool} call running, ${tools.length} process(es) alive (pid ${tools[0].pid} ${tools[0].command})` }
  }
  const last = summary?.lastType == null ? 'no session record yet' : `last record ${summary.lastType}`
  const open = summary?.openToolSince != null ? `; ${summary.openToolName ?? 'tool'} call open with no live process` : ''
  return { stalled: true, quietMs, reason: `no session activity (${last}${open})` }
}

/**
 * Check one job for loss of progress.
 * @param job - the job record.
 * @param options - `now`, `home` (`$DSH_HOME`).
 * @returns null when the watchdog does not apply (not running, or `--stall-ms 0`),
 *   else `{ stalled, quietMs, reason, lastActivityAt, stallMs }`.
 */
export async function checkJobStall(job, { now = Date.now(), home }) {
  if (job.state !== 'running' && job.state !== 'starting') return null
  const stallMs = jobStallMs(job)
  if (stallMs === 0) return null
  const logPath = typeof job.sessionId === 'string' ? sessionLogPath(job.sessionId, home) : null
  const activityAt = Math.max(
    ...[job.startedAt, job.wokeAt, job.workerStartedAt, job.lastProgressAt, job.lastUpdateAt]
      .filter((value) => typeof value === 'number'),
    mtimeMs(logPath),
    logPath === null ? 0 : mtimeMs(streamChannel(logPath)),
  )
  const quietMs = now - activityAt
  if (quietMs < Math.min(stallMs, TURN_END_GRACE_MS)) return { stalled: false, quietMs, reason: null, lastActivityAt: activityAt, stallMs }
  const summary = logPath === null ? null : summarizeRecords(await readSessionRecords(logPath))
  const root = typeof job.bridgePid === 'number' ? job.bridgePid : job.pid
  const tools = summary?.openToolSince != null && typeof root === 'number' ? toolProcesses(root, summary.openToolSince) : []
  return { ...assessStall({ now, stallMs, activityAt, summary, tools }), lastActivityAt: activityAt, stallMs }
}

/** One status line for a stall, e.g. `17m without progress: no session activity (...)`. */
export function describeStall(stall, humanDuration) {
  return `${humanDuration(stall.quietMs)} without progress since ${new Date(stall.lastActivityAt).toISOString()}: ${stall.reason}`
}
