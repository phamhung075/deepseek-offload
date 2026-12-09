import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BRIDGE = fileURLToPath(new URL('../.agents/mcp-deepseek/server.cjs', import.meta.url))

/** A fresh temporary directory for one fixture. */
function scratch(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-bridge-guard-${name}-`))
}

/** Run git, returning the raw result. */
function git(cwd, args, env = {}) {
  // Fixtures build their own repositories; never inherit a delegated-job guard
  // from an ambient GIT_CONFIG_GLOBAL.
  return spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env, GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL ?? '/dev/null' },
  })
}

/** Run git and require success. */
function mustGit(cwd, args, env = {}) {
  const out = git(cwd, args, env)
  assert.equal(out.status, 0, `git ${args.join(' ')} failed: ${out.stderr}`)
  return out.stdout.trim()
}

/**
 * A repository with a real bare origin, a user global config carrying an
 * identity, and a stub ACP child that runs the git probe a job would run.
 */
function fixture(name) {
  const root = scratch(name)
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = Real User\n\temail = real@example.com\n')

  const origin = path.join(root, 'origin.git')
  mustGit(root, ['init', '--bare', '--quiet', origin])
  const repo = path.join(root, 'repo')
  mustGit(root, ['init', '--quiet', '-b', 'main', repo])
  mustGit(repo, ['remote', 'add', 'origin', origin])
  fs.writeFileSync(path.join(repo, 'file.txt'), 'one\n')
  mustGit(repo, ['add', 'file.txt'])
  mustGit(repo, ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '--quiet', '-m', 'init'])
  mustGit(repo, ['push', '--quiet', '-u', 'origin', 'main'])

  const report = path.join(root, 'probe.json')
  const stub = path.join(root, 'stub-dsh.cjs')
  fs.writeFileSync(stub, stubSource())
  fs.chmodSync(stub, 0o755)
  return { root, home, origin, repo, report, stub }
}

/**
 * A stand-in for `dsh --profile acp`: it answers just enough ACP for one
 * `deepseek_agent` call, and instead of reasoning it runs the two git commands
 * a rogue job would run, writing their results to `STUB_REPORT`.
 */
function stubSource() {
  return `#!/usr/bin/env node
'use strict'
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')

const cwd = process.env.STUB_CWD
const run = (args) => {
  const out = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return { args, status: out.status, stdout: out.stdout.trim(), stderr: out.stderr.trim() }
}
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
      const patchIndex = argv.indexOf('--patch')
      let readOnlyOverlay = null
      if (patchIndex !== -1) {
        try { readOnlyOverlay = fs.readFileSync(argv[patchIndex + 1], 'utf8') } catch (error) { readOnlyOverlay = 'UNREADABLE: ' + error.message }
      }
      fs.writeFileSync(process.env.STUB_REPORT, JSON.stringify({
        argv,
        readOnlyOverlay,
        gitConfigGlobal: process.env.GIT_CONFIG_GLOBAL || null,
        toplevel: run(['rev-parse', '--show-toplevel']),
        commit: run(['commit', '--allow-empty', '-m', 'guard probe']),
        push: run(['push', 'origin', 'main']),
      }, null, 2))
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'stub-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'probe complete' } } },
      })
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      continue
    }
    if (msg.id === undefined || msg.id === null) continue
    send({ jsonrpc: '2.0', id: msg.id, result: msg.method === 'session/new' ? { sessionId: 'stub-session' } : {} })
  }
})
`
}

/**
 * Start the real bridge against the stub child and run one `deepseek_agent`
 * call, returning the tool result text.
 * @param fixture - the fixture from {@link fixture}.
 * @returns the MCP tool result text.
 */
function callAgent(fixture, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    // Do not inherit a caller-level git-write opt-out or a delegated-job guard
    // config: only the explicit `extraEnv` may lift the guard, and the bridge
    // sets GIT_CONFIG_GLOBAL itself when it installs one.
    const env = { ...process.env }
    delete env.DEEPSEEK_MCP_ALLOW_GIT_WRITE
    delete env.GIT_CONFIG_GLOBAL
    const bridge = spawn(process.execPath, [BRIDGE], {
      env: {
        ...env,
        ...extraEnv,
        HOME: fixture.home,
        GIT_CONFIG_NOSYSTEM: '1',
        DSH_HOME: path.join(fixture.root, 'dsh-home'),
        DSH_BIN: fixture.stub,
        DEEPSEEK_OFFLOAD_GUARD_DIR: path.join(fixture.root, 'guards'),
        DEEPSEEK_MCP_DEFAULT_CWD: fixture.repo,
        DEEPSEEK_WORKSPACE_ATTACH: '0',
        STUB_CWD: fixture.repo,
        STUB_REPORT: fixture.report,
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
          resolve(msg.result.content[0].text)
        }
      }
    })
    bridge.on('error', reject)
    bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })}\n`)
    bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'deepseek_agent', arguments: { prompt: 'run the guard probe' } } })}\n`)
  })
}

test('the bridge spawns a job under a guard that refuses commits and pushes', async () => {
  const fx = fixture('spawn')
  const before = mustGit(fx.repo, ['rev-list', '--count', 'main'])
  const text = await callAgent(fx)

  const probe = JSON.parse(fs.readFileSync(fx.report, 'utf8'))
  const guardDir = path.join(fx.root, 'guards')
  assert.equal(path.dirname(path.dirname(probe.gitConfigGlobal)), guardDir, 'the job inherited the guard config')
  assert.equal(probe.toplevel.stdout, fx.repo)
  assert.notEqual(probe.commit.status, 0)
  assert.match(probe.commit.stderr, /must not create commits/)
  assert.notEqual(probe.push.status, 0)
  assert.match(probe.push.stderr, /must not push/)

  // The remote the repo actually points at never moved.
  assert.equal(mustGit(fx.repo, ['rev-list', '--count', 'main']), before)
  assert.equal(mustGit(fx.root, ['--git-dir', fx.origin, 'rev-list', '--count', 'main']), before)

  assert.match(text, /^GitWrites: guarded — commits refused, pushes to a remote named origin redirected to .*origin\.git;/m)
  assert.match(text, /^FilePolicy: deployment default \(workspace-write on a base-backed profile\)/m)
  assert.match(text, /probe complete/)
})

test('DEEPSEEK_MCP_ALLOW_GIT_WRITE=1 lifts the guard for a job that must write', async () => {
  const fx = fixture('optout')
  const text = await callAgent(fx, { DEEPSEEK_MCP_ALLOW_GIT_WRITE: '1' })
  const probe = JSON.parse(fs.readFileSync(fx.report, 'utf8'))
  assert.equal(probe.gitConfigGlobal, null, 'no guard config is exported when the caller opts out')
  assert.equal(probe.commit.status, 0)
  assert.match(text, /^GitWrites: ALLOWED — DEEPSEEK_MCP_ALLOW_GIT_WRITE=1/m)
})

/** Add a linked worktree to the fixture, returning the fixture aimed at it. */
function linkedWorktree(fx) {
  const worktree = path.join(fx.root, 'linked')
  mustGit(fx.repo, ['worktree', 'add', '--quiet', '-b', 'job', worktree])
  return { ...fx, repo: worktree, gitRoot: fs.realpathSync(path.join(fx.repo, '.git')) }
}

/** The overlay paths the stub child was launched with. */
function patchesOf(fx) {
  const { argv } = JSON.parse(fs.readFileSync(fx.report, 'utf8'))
  return argv.flatMap((arg, index) => (arg === '--patch' ? [argv[index + 1]] : []))
}

test('a job allowed to write history in a linked worktree gets its git directory as a writable root', async () => {
  const fx = linkedWorktree(fixture('worktree'))
  const text = await callAgent(fx, { DEEPSEEK_MCP_ALLOW_GIT_WRITE: '1', DSH_OFFLOAD_FORK_OVERLAYS: '0' })

  const patches = patchesOf(fx)
  assert.equal(patches.length, 1)
  assert.match(path.basename(patches[0]), /^offload-git-roots-[0-9a-f]{16}\.cordis\.yml$/)
  const overlay = fs.readFileSync(patches[0], 'utf8')
  assert.match(overlay, /- id: sandbox-policy/)
  assert.match(overlay, /mode: !!js process\.env\.DSH_PERMISSION_MODE \?\? 'workspace-write'/)
  assert.match(overlay, /workspaceRoot: !!js process\.cwd\(\)/)
  // The common directory holds the worktree's own, so it is the one grant.
  assert.ok(overlay.includes(`additionalWritableRoots: ${JSON.stringify([fx.gitRoot])}`), overlay)
  assert.ok(text.includes(`plus the git directory ${fx.gitRoot}`), text)
})

test('a guarded job in a linked worktree gets no git directory grant', async () => {
  const fx = linkedWorktree(fixture('worktree-guarded'))
  const text = await callAgent(fx, { DSH_OFFLOAD_FORK_OVERLAYS: '0' })
  assert.deepEqual(patchesOf(fx), [])
  assert.doesNotMatch(text, /plus the git directory/)
})

test('a job in a main checkout needs no git directory grant', async () => {
  const fx = fixture('main-checkout')
  await callAgent(fx, { DEEPSEEK_MCP_ALLOW_GIT_WRITE: '1', DSH_OFFLOAD_FORK_OVERLAYS: '0' })
  assert.deepEqual(patchesOf(fx), [])
})

test('DEEPSEEK_MCP_READ_ONLY=1 pins the job through a --patch overlay', async () => {
  const fx = fixture('readonly')
  const text = await callAgent(fx, { DEEPSEEK_MCP_READ_ONLY: '1' })

  const probe = JSON.parse(fs.readFileSync(fx.report, 'utf8'))
  const patchIndex = probe.argv.indexOf('--patch')
  assert.notEqual(patchIndex, -1, 'the child is launched with a --patch overlay')
  const overlay = probe.argv[patchIndex + 1]
  assert.equal(overlay, path.join(fx.root, 'dsh-home', 'offload-read-only.cordis.yml'))
  assert.match(probe.readOnlyOverlay, /- id: sandbox-policy/)
  assert.match(probe.readOnlyOverlay, /mode: read-only/)
  assert.match(probe.readOnlyOverlay, /workspaceRoot: !!js process\.cwd\(\)/)

  assert.match(text, /^FilePolicy: read-only — the sandbox denies every file mutation \(overlay .*offload-read-only\.cordis\.yml\)$/m)
})

test('two bridges install independent guards without colliding', async () => {
  const first = fixture('two-a')
  const second = fixture('two-b')
  const [textA, textB] = await Promise.all([callAgent(first), callAgent(second)])

  assert.match(textA, /^GitWrites: guarded/m)
  assert.match(textB, /^GitWrites: guarded/m)
  assert.notEqual(
    JSON.parse(fs.readFileSync(first.report, 'utf8')).gitConfigGlobal,
    JSON.parse(fs.readFileSync(second.report, 'utf8')).gitConfigGlobal,
  )
})
