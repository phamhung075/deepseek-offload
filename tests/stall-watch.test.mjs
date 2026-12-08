/**
 * A live worker process is not evidence that its job progresses: a job whose
 * session stopped writing (job-20261208-050223-804f: its turn ended "aborted:
 * disposed" while the worker and `wait` stayed up for an hour) is flagged stalled,
 * `wait` exits 3, and `--on-stall` can stop or resume it. A long tool call whose
 * process is alive is not a stall.
 *
 * Run: node --test tests/stall-watch.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assessStall,
  checkJobStall,
  DEFAULT_STALL_MS,
  parseStallMs,
  parseStallPolicy,
  summarizeRecords,
  toolProcesses,
  TURN_END_GRACE_MS,
  WAIT_STALLED_EXIT,
} from '../.agents/skills/deepseek-offload/scripts/lib/stall-watch.mjs'

const RUNNER = fileURLToPath(new URL('../.agents/skills/deepseek-offload/scripts/dsh-offload.mjs', import.meta.url))
const MIN = 60_000

test('summarizes the open tool call and the turn end of a session log', () => {
  const open = summarizeRecords([
    { type: 'step/start', time: 1 },
    { type: 'tool/call', time: 2, data: { name: 'bash' } },
    { type: 'tool/call', time: 3, data: { name: 'read' } },
    { type: 'tool/result', time: 4 },
  ])
  assert.equal(open.openToolSince, 2)
  assert.equal(open.openToolName, 'bash')
  assert.equal(open.turnEnded, false)
  const closed = summarizeRecords([
    { type: 'tool/call', time: 2, data: { name: 'bash' } },
    { type: 'tool/result', time: 4 },
    { type: 'step/end', time: 5 },
    { type: 'turn/end', time: 6, data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } },
  ])
  assert.equal(closed.openToolSince, null)
  assert.equal(closed.lastType, 'turn/end')
  assert.equal(closed.turnEndReason, 'aborted: disposed')
})

test('quiet past the window is a stall; an open tool call with a live process is not', () => {
  const now = 100 * MIN
  const quiet = { now, stallMs: 15 * MIN, activityAt: now - 20 * MIN }
  assert.equal(assessStall({ ...quiet, activityAt: now - 5 * MIN, summary: null, tools: [] }).stalled, false)
  const stalled = assessStall({ ...quiet, summary: summarizeRecords([{ type: 'step/end', time: 1 }]), tools: [] })
  assert.equal(stalled.stalled, true)
  assert.match(stalled.reason, /last record step\/end/)
  const toolSummary = summarizeRecords([{ type: 'tool/call', time: now - 20 * MIN, data: { name: 'bash' } }])
  const running = assessStall({ ...quiet, summary: toolSummary, tools: [{ pid: 7, command: 'cargo' }] })
  assert.equal(running.stalled, false)
  assert.match(running.reason, /bash call running/)
  const orphan = assessStall({ ...quiet, summary: toolSummary, tools: [] })
  assert.equal(orphan.stalled, true)
  assert.match(orphan.reason, /no live process/)
})

test('a turn that ended without the job settling is a stall after the short grace', () => {
  const now = 100 * MIN
  const summary = summarizeRecords([{ type: 'turn/end', time: 1, data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } } }])
  assert.equal(assessStall({ now, stallMs: 15 * MIN, activityAt: now - TURN_END_GRACE_MS + 1, summary, tools: [] }).stalled, false)
  const fired = assessStall({ now, stallMs: 15 * MIN, activityAt: now - TURN_END_GRACE_MS, summary, tools: [] })
  assert.equal(fired.stalled, true)
  assert.match(fired.reason, /turn ended \(aborted: disposed\)/)
})

test('tool processes are the descendants started since the tool call, not session-long servers', () => {
  const table = new Map([
    [10, { ppid: 1, startedAt: 0, command: 'bridge' }],
    [11, { ppid: 10, startedAt: 0, command: 'dsh' }],
    [12, { ppid: 11, startedAt: 0, command: 'mcp-server' }],
    [13, { ppid: 11, startedAt: 50_000, command: 'bash' }],
    [14, { ppid: 13, startedAt: 50_100, command: 'cargo' }],
    [20, { ppid: 1, startedAt: 60_000, command: 'unrelated' }],
  ])
  assert.deepEqual(toolProcesses(10, 50_000, table).map((entry) => entry.pid), [13, 14])
})

test('finds a real child process started after the tool call', async () => {
  const before = Date.now()
  const child = spawn('sleep', ['30'])
  await new Promise((resolve) => setTimeout(resolve, 100))
  try {
    assert.ok(toolProcesses(process.pid, before).some((entry) => entry.pid === child.pid))
    assert.ok(!toolProcesses(process.pid, Date.now() + 10_000).some((entry) => entry.pid === child.pid))
  } finally {
    child.kill()
  }
})

test('checkJobStall reads the session log and its age', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'offload-stall-home-'))
  const dir = path.join(home, 'sessions', 'bucket', 'session-1')
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, 'session.v4.jsonl')
  const now = Date.now()
  fs.writeFileSync(log, `${JSON.stringify({ type: 'step/end', time: now - 30 * MIN })}\n`)
  const old = (now - 30 * MIN) / 1000
  fs.utimesSync(log, old, old)
  const job = { state: 'running', sessionId: 'session-1', startedAt: now - 60 * MIN, pid: 2 ** 30 }
  const stalled = await checkJobStall(job, { now, home })
  assert.equal(stalled.stalled, true)
  assert.equal(stalled.stallMs, DEFAULT_STALL_MS)
  assert.equal(await checkJobStall({ ...job, stallMs: 0 }, { now, home }), null)
  assert.equal(await checkJobStall({ ...job, state: 'done' }, { now, home }), null)
  fs.utimesSync(log, now / 1000, now / 1000)
  assert.equal((await checkJobStall(job, { now, home })).stalled, false)
})

test('flag values are validated', () => {
  assert.equal(parseStallMs('0'), 0)
  assert.throws(() => parseStallMs('-1'))
  assert.throws(() => parseStallMs('15m'))
  assert.equal(parseStallPolicy('resume'), 'resume')
  assert.throws(() => parseStallPolicy('kill'))
})

/**
 * A stand-in for `dsh --profile acp` that accepts the prompt and then hangs.
 * With `STUB_TOOL=1` it first writes a `tool/call` record to the session log and
 * starts a `sleep` for that tool, as a long build would.
 */
const STUB = `#!/usr/bin/env node
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n')
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    const msg = JSON.parse(line)
    if (msg.id === undefined || msg.id === null) continue
    if (msg.method === 'session/prompt') {
      fs.appendFileSync(process.env.STUB_PIDS, process.pid + '\\n')
      if (process.env.STUB_TOOL === '1') {
        const dir = path.join(process.env.STUB_DSH_HOME, 'sessions', 'bucket', 'stall-session')
        fs.mkdirSync(dir, { recursive: true })
        fs.appendFileSync(path.join(dir, 'session.v4.jsonl'), JSON.stringify({ type: 'tool/call', time: Date.now(), data: { name: 'bash' } }) + '\\n')
        spawn('sleep', ['60'], { stdio: 'ignore' })
      }
    } else if (msg.method === 'session/list') {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessions: [] } })
    } else if (msg.method === 'session/new') {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'stall-session' } })
    } else {
      send({ jsonrpc: '2.0', id: msg.id, result: {} })
    }
  }
})
`

function fixture(name, { tool = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-offload-stall-${name}-`))
  const project = path.join(root, 'project')
  fs.mkdirSync(project)
  const stub = path.join(root, 'stub-dsh.cjs')
  fs.writeFileSync(stub, STUB)
  fs.chmodSync(stub, 0o755)
  const jobs = path.join(root, 'jobs-root')
  fs.mkdirSync(path.join(jobs, 'jobs'), { recursive: true })
  const dshHome = path.join(root, 'dsh-home')
  const env = {
    ...process.env,
    HOME: root,
    DSH_HOME: dshHome,
    DSH_BIN: stub,
    DSH_BRIDGE_PROJECT_ROOT: project,
    DSH_OFFLOAD_JOB_DIR: jobs,
    DSH_OFFLOAD_INDEX: path.join(root, 'index.jsonl'),
    DEEPSEEK_OFFLOAD_GUARD_DIR: path.join(root, 'guards'),
    DEEPSEEK_MCP_DEFAULT_CWD: project,
    DEEPSEEK_WORKSPACE_ATTACH: '0',
    DEEPSEEK_MCP_CONFIG: '',
    STUB_PIDS: path.join(root, 'stub.pids'),
    STUB_DSH_HOME: dshHome,
    STUB_TOOL: tool ? '1' : '0',
  }
  return { root, project, env, jobs }
}

function run(fx, args, timeout = 60_000) {
  return spawnSync(process.execPath, [RUNNER, ...args], { cwd: fx.project, encoding: 'utf8', timeout, env: fx.env })
}

function readRecord(fx, jobId) {
  return JSON.parse(fs.readFileSync(path.join(fx.jobs, 'jobs', `${jobId}.json`), 'utf8'))
}

function start(fx, extra) {
  const started = run(fx, ['start', 'a task that hangs', '--timeout-ms', '120000', '--detach', '--no-project-rules', '--json', ...extra])
  assert.equal(started.status, 0, started.stderr)
  return JSON.parse(started.stdout).jobId
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Cancel a job, then make sure its worker and bridge groups are gone. */
function stop(fx, jobId) {
  run(fx, ['cancel', jobId])
  const record = readRecord(fx, jobId)
  for (const pid of [record.bridgePid, record.pid]) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }
}

function stubPids(fx) {
  return fs.readFileSync(fx.env.STUB_PIDS, 'utf8').trim().split('\n').map(Number)
}

test('a hung child: wait exits 3 and status prints the stall while the worker lives', () => {
  const fx = fixture('flag')
  const jobId = start(fx, ['--stall-ms', '3000'])
  try {
    const began = Date.now()
    const waited = run(fx, ['wait', jobId, '--timeout-ms', '60000'])
    assert.equal(waited.status, WAIT_STALLED_EXIT, waited.stderr)
    assert.ok(Date.now() - began < 30_000, 'wait woke within the window plus one check interval')
    assert.match(waited.stdout, /STALLED .*no session activity/)
    assert.match(waited.stderr, /stalled \(exit 3\)/)
    const status = run(fx, ['status', jobId])
    assert.match(status.stdout, /state {5}running/)
    assert.match(status.stdout, /STALLED /)
    assert.match(status.stdout, /--on-stall flag/)
    const record = readRecord(fx, jobId)
    assert.equal(record.state, 'running', 'flag only records the stall')
    assert.equal(record.stalled.policy, 'flag')
  } finally {
    stop(fx, jobId)
  }
})

test('--on-stall cancel stops the hung child and ends the job stalled', () => {
  const fx = fixture('cancel')
  const jobId = start(fx, ['--stall-ms', '2000', '--on-stall', 'cancel'])
  let record
  const deadline = Date.now() + 40_000
  do {
    spawnSync('sleep', ['0.5'])
    record = readRecord(fx, jobId)
  } while (record.state === 'running' && Date.now() < deadline)
  assert.equal(record.state, 'stalled', JSON.stringify(record))
  assert.equal(record.stopReason, 'stalled')
  assert.match(record.error, /stall watchdog \(--stall-ms 2000, --on-stall cancel\)/)
  const waited = run(fx, ['wait', jobId])
  assert.equal(waited.status, WAIT_STALLED_EXIT)
  assert.equal(run(fx, ['result', jobId]).status, 1)
  spawnSync('sleep', ['0.5'])
  assert.equal(alive(stubPids(fx)[0]), false, 'the ACP child was stopped')
})

test('--on-stall resume stops the job and resumes it once with --on-stall cancel', () => {
  const fx = fixture('resume')
  const jobId = start(fx, ['--stall-ms', '2000', '--on-stall', 'resume'])
  let record
  const deadline = Date.now() + 40_000
  do {
    spawnSync('sleep', ['0.5'])
    record = readRecord(fx, jobId)
  } while (typeof record.resumedBy !== 'string' && Date.now() < deadline)
  assert.equal(record.state, 'stalled', JSON.stringify(record))
  assert.equal(typeof record.resumedBy, 'string', JSON.stringify(record))
  const waited = run(fx, ['wait', jobId])
  assert.equal(waited.status, WAIT_STALLED_EXIT)
  assert.match(waited.stdout, new RegExp(`resumed {3}once as ${record.resumedBy}`))
  const resumed = readRecord(fx, record.resumedBy)
  assert.equal(resumed.resumeOf, jobId)
  assert.equal(resumed.onStall, 'cancel')
  assert.equal(resumed.stallMs, 2000)
  assert.equal(run(fx, ['wait', record.resumedBy]).status, WAIT_STALLED_EXIT, 'the second stall stops instead of resuming again')
  assert.equal(readRecord(fx, record.resumedBy).state, 'stalled')
})

test('cancel kills a hung child whose session accepts the cancel but never ends its turn', () => {
  const fx = fixture('kill')
  const jobId = start(fx, ['--stall-ms', '0'])
  const deadline = Date.now() + 20_000
  while ((!fs.existsSync(fx.env.STUB_PIDS) || readRecord(fx, jobId).sessionId === null) && Date.now() < deadline) spawnSync('sleep', ['0.3'])
  const cancelled = run(fx, ['cancel', jobId])
  assert.equal(cancelled.status, 0, cancelled.stderr)
  assert.match(cancelled.stdout, /force-cancelled \(graceful cancel failed: the session accepted the cancel but the job did not settle/)
  const record = readRecord(fx, jobId)
  assert.equal(record.state, 'cancelled')
  spawnSync('sleep', ['0.5'])
  assert.equal(alive(stubPids(fx)[0]), false, 'the ACP child was stopped')
  assert.equal(alive(record.pid), false, 'the worker was stopped')
})

test('a long tool call with a live process and no output is not a stall', () => {
  const fx = fixture('tool', { tool: true })
  const jobId = start(fx, ['--stall-ms', '2000'])
  try {
    const waited = run(fx, ['wait', jobId, '--timeout-ms', '9000'])
    assert.equal(waited.status, 2, `wait gave up instead of reporting a stall: ${waited.stdout}${waited.stderr}`)
    const status = run(fx, ['status', jobId])
    assert.doesNotMatch(status.stdout, /STALLED/)
    assert.match(status.stdout, /quiet .*bash call running/)
  } finally {
    stop(fx, jobId)
  }
})
