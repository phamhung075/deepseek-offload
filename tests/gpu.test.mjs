import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const RUNNER = fileURLToPath(new URL('../.agents/skills/deepseek-offload/scripts/dsh-offload.mjs', import.meta.url))
const BRIDGE = fileURLToPath(new URL('../.agents/mcp-deepseek/server.cjs', import.meta.url))
const GPU_RUNNER = fileURLToPath(new URL('../.agents/mcp-deepseek/bwrap-gpu.sh', import.meta.url))

function scratch(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-gpu-${name}-`))
}

/** A job store and DSH home of the test's own, and no real Harness. */
function runnerEnv(root) {
  return {
    ...process.env,
    DSH_OFFLOAD_JOB_DIR: root,
    DSH_HOME: path.join(root, 'dsh-home'),
    DSH_BIN: '/bin/false',
    DEEPSEEK_MCP_SKIP: 'deepseek',
  }
}

function runner(args, env) {
  return spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8', env })
}

test('--gpu is recorded on the job; a plain start records no GPU', () => {
  const root = scratch('record')
  const env = runnerEnv(root)
  const gpu = runner(['start', 'measure the kernel', '--gpu', '--detach', '--json'], env)
  assert.equal(gpu.status, 0, gpu.stderr)
  const gpuJob = JSON.parse(gpu.stdout)
  assert.equal(gpuJob.gpu, true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'jobs', `${gpuJob.jobId}.json`), 'utf8')).gpu, true)
  assert.equal(runner(['cancel', gpuJob.jobId], env).status, 0)

  const plain = runner(['start', 'measure the kernel', '--detach', '--json'], env)
  assert.equal(plain.status, 0, plain.stderr)
  const plainJob = JSON.parse(plain.stdout)
  assert.equal(plainJob.gpu, false)
  assert.equal(runner(['cancel', plainJob.jobId], env).status, 0)
})

test('the GPU runner adds each existing device bind after the profile and before --', () => {
  const root = scratch('runner')
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, 'bwrap'), '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n')
  fs.chmodSync(path.join(bin, 'bwrap'), 0o755)
  const profile = ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc']
  const command = ['sh', '-c', 'echo -- x']
  const out = spawnSync(GPU_RUNNER, [...profile, '--', ...command], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  })
  assert.equal(out.status, 0, out.stderr)
  const argv = out.stdout.split('\n').slice(0, -1)

  const separator = argv.indexOf('--')
  assert.deepEqual(argv.slice(0, profile.length), profile, 'the profile is passed unchanged and first')
  assert.deepEqual(argv.slice(separator + 1), command, 'the command, including its own --, follows the first --')
  const binds = argv.slice(profile.length, separator)
  const present = ['/dev/nvidiactl', '/dev/nvidia-uvm', '/dev/nvidia-uvm-tools', '/dev/nvidia-modeset', '/dev/dri']
    .filter((node) => fs.existsSync(node))
  const numbered = fs.readdirSync('/dev').filter((name) => /^nvidia\d+$/.test(name)).map((name) => `/dev/${name}`)
  const expected = [...numbered.sort(), ...present].flatMap((node) => ['--dev-bind', node, node])
  assert.deepEqual(binds, expected, 'one --dev-bind per existing GPU node, nothing else')
})

/** A stand-in for `dsh --profile acp` that records its argv and every --patch file it was given. */
function stubSource() {
  return `#!/usr/bin/env node
'use strict'
const fs = require('node:fs')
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
    if (msg.method === 'session/prompt') {
      const argv = process.argv.slice(2)
      const patches = argv.flatMap((arg, i) => arg === '--patch' ? [fs.readFileSync(argv[i + 1], 'utf8')] : [])
      fs.writeFileSync(process.env.STUB_REPORT, JSON.stringify({ argv, patches }))
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      continue
    }
    if (msg.id === undefined || msg.id === null) continue
    send({ jsonrpc: '2.0', id: msg.id, result: msg.method === 'session/new' ? { sessionId: 'stub-session' } : {} })
  }
})
`
}

/** Run one deepseek_agent call through the real bridge against the stub; resolve the result text and stub report. */
function callAgent(name, extraEnv) {
  const root = scratch(name)
  const stub = path.join(root, 'stub-dsh.cjs')
  fs.writeFileSync(stub, stubSource())
  fs.chmodSync(stub, 0o755)
  const report = path.join(root, 'report.json')
  const env = { ...process.env }
  delete env.DEEPSEEK_MCP_GPU
  delete env.DEEPSEEK_MCP_READ_ONLY
  return new Promise((resolve, reject) => {
    const bridge = spawn(process.execPath, [BRIDGE], {
      env: {
        ...env,
        ...extraEnv,
        DSH_HOME: path.join(root, 'dsh-home'),
        DSH_BIN: stub,
        DSH_OFFLOAD_FORK_OVERLAYS: '0',
        DEEPSEEK_OFFLOAD_GUARD_DIR: path.join(root, 'guards'),
        DEEPSEEK_MCP_DEFAULT_CWD: root,
        DEEPSEEK_WORKSPACE_ATTACH: '0',
        STUB_REPORT: report,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let buffer = ''
    let stderr = ''
    const timer = setTimeout(() => {
      bridge.kill('SIGKILL')
      reject(new Error(`bridge did not answer in time; stderr:\n${stderr}`))
    }, 30_000)
    bridge.stderr.setEncoding('utf8')
    bridge.stderr.on('data', (chunk) => { stderr += chunk })
    bridge.stdout.setEncoding('utf8')
    bridge.stdout.on('data', (chunk) => {
      buffer += chunk
      let index
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        const msg = JSON.parse(line)
        if (msg.id === 2 && msg.result) {
          clearTimeout(timer)
          bridge.kill('SIGTERM')
          resolve({ text: msg.result.content[0].text, report: JSON.parse(fs.readFileSync(report, 'utf8')) })
        }
      }
    })
    bridge.on('error', reject)
    bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })}\n`)
    bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'deepseek_agent', arguments: { prompt: 'probe' } } })}\n`)
  })
}

const isGpuOverlay = (patch) => /^- id: sandbox\n/m.test(patch) && patch.includes('bwrap-gpu.sh')

test('DEEPSEEK_MCP_GPU=1 swaps the sandbox runner and reports the bound nodes', async () => {
  const { text, report } = await callAgent('bridge-gpu', { DEEPSEEK_MCP_GPU: '1' })
  const overlays = report.patches.filter(isGpuOverlay)
  assert.equal(overlays.length, 1, 'exactly one GPU overlay reaches the ACP child')
  assert.match(overlays[0], new RegExp(`runnerCommand: \\["${GPU_RUNNER.replaceAll('/', '\\/')}"\\]`))
  assert.match(overlays[0], /runnerFailureSignatures: \["bwrap: "\]/)
  assert.doesNotMatch(overlays[0], /sandbox-policy/, 'the file policy row is left to the other overlays')
  assert.match(text, /^FilePolicy: .*; GPU (device nodes bound|requested but this host has no GPU device node)/m)
})

test('without DEEPSEEK_MCP_GPU the sandbox runner is untouched', async () => {
  const { text, report } = await callAgent('bridge-plain', {})
  assert.equal(report.patches.filter(isGpuOverlay).length, 0)
  assert.doesNotMatch(text, /GPU/)
})

test('GPU composes with read-only: both overlays reach the child', async () => {
  const { text, report } = await callAgent('bridge-ro', { DEEPSEEK_MCP_GPU: '1', DEEPSEEK_MCP_READ_ONLY: '1' })
  assert.equal(report.patches.filter(isGpuOverlay).length, 1)
  assert.equal(report.patches.filter((patch) => /mode: read-only/.test(patch)).length, 1)
  assert.match(text, /^FilePolicy: read-only .*; GPU /m)
})
