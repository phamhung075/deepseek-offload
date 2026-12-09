/**
 * `balance` reads the DeepSeek account balance (GET /user/balance) with the key
 * resolved the way the harness resolves DEEPSEEK_API_KEY, and `--snapshot`
 * appends one JSON line per currency so callers difference real spend. The key
 * must never appear in output, errors or snapshot files.
 *
 * Run: node --test tests/balance.test.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  appendSnapshot,
  BALANCE_URL,
  BalanceError,
  credentialsRefValue,
  dotenvValue,
  fetchBalance,
  formatBalance,
  parseBalanceResponse,
  redactKey,
  resolveApiKey,
  snapshotRecords,
} from '../.agents/skills/deepseek-offload/scripts/lib/balance.mjs'

const RUNNER = fileURLToPath(new URL('../.agents/skills/deepseek-offload/scripts/dsh-offload.mjs', import.meta.url))
const KEY = 'sk-test-0123456789abcdef'
const BODY = {
  is_available: true,
  balance_infos: [
    { currency: 'USD', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' },
    { currency: 'CNY', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' },
  ],
}

function mockFetch(status, body, calls = []) {
  return async (url, init) => {
    calls.push({ url, init })
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    return { ok: status >= 200 && status < 300, status, text: async () => text }
  }
}

test('parses the documented response into per-currency balances', () => {
  const parsed = parseBalanceResponse(BODY)
  assert.equal(parsed.isAvailable, true)
  assert.deepEqual(parsed.balances[0], { currency: 'USD', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' })
  assert.equal(parsed.balances.length, 2)
  assert.match(formatBalance(parsed), /USD  total 110\.00  granted 10\.00  topped_up 100\.00/)
})

test('a malformed response is a BalanceError, not a silent zero', () => {
  assert.throws(() => parseBalanceResponse({}), BalanceError)
  assert.throws(() => parseBalanceResponse({ balance_infos: [{ currency: 'USD', total_balance: 'x', granted_balance: '0', topped_up_balance: '0' }] }), /total_balance is not a number/)
})

test('fetchBalance sends the key only as a Bearer header to /user/balance', async () => {
  const calls = []
  const parsed = await fetchBalance({ apiKey: KEY, fetchImpl: mockFetch(200, BODY, calls) })
  assert.equal(calls[0].url, BALANCE_URL)
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`)
  assert.equal(parsed.balances[0].total_balance, '110.00')
})

test('HTTP 401 names the auth failure and never echoes the key', async () => {
  await assert.rejects(
    fetchBalance({ apiKey: KEY, fetchImpl: mockFetch(401, `{"error":{"message":"bad key ${KEY}"}}`) }),
    (error) => error instanceof BalanceError && error.status === 401
      && /HTTP 401 \(authentication failed/.test(error.message) && !error.message.includes(KEY),
  )
  await assert.rejects(
    fetchBalance({ apiKey: KEY, fetchImpl: mockFetch(401, '{"error":{"message":"Your api key: ****cdef is invalid"}}') }),
    (error) => !error.message.includes('cdef'),
  )
  await assert.rejects(
    fetchBalance({ apiKey: KEY, fetchImpl: mockFetch(500, `oops ${KEY} and ****cdef`) }),
    (error) => /HTTP 500: oops <key> and <key>/.test(error.message) && !error.message.includes('cdef'),
  )
  await assert.rejects(fetchBalance({ apiKey: KEY, fetchImpl: mockFetch(200, 'not json') }), /not JSON/)
  await assert.rejects(
    fetchBalance({ apiKey: KEY, fetchImpl: async () => { throw new Error('ENOTFOUND') } }),
    /could not reach .*ENOTFOUND/,
  )
})

test('redactKey removes the full key and the masked suffix echo', () => {
  assert.equal(redactKey(`a ${KEY} b ****cdef c`, KEY), 'a <key> b <key> c')
})

test('snapshot appends one line per currency with an ISO UTC stamp and no key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-snap-'))
  const file = path.join(dir, 'sub', 'balance.jsonl')
  const parsed = parseBalanceResponse(BODY)
  appendSnapshot(file, snapshotRecords(parsed, '2026-12-09T13:00:00.000Z'))
  appendSnapshot(file, snapshotRecords(parsed, '2026-12-09T14:00:00.000Z'))
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(lines.length, 4)
  assert.deepEqual(lines[0], {
    at: '2026-12-09T13:00:00.000Z', is_available: true, currency: 'USD',
    total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00',
  })
  assert.equal(lines[3].at, '2026-12-09T14:00:00.000Z')
  assert.ok(!fs.readFileSync(file, 'utf8').includes(KEY))
  fs.rmSync(dir, { recursive: true, force: true })
})

test('key resolution follows the harness order: store refs, environment, cwd .env, DSH_HOME .env', () => {
  const files = {
    '/h/.credentials.yaml': `version: 1\nrecords:\n  a/b:\n    kind: grant\nrefs:\n  DEEPSEEK_API_KEY: "from-store"\n`,
    '/p/.env': 'DEEPSEEK_API_KEY=from-project # comment\n',
    '/h/.env': "export DEEPSEEK_API_KEY='from-home'\n",
  }
  const readFile = (file) => {
    if (!(file in files)) throw new Error('ENOENT')
    return files[file]
  }
  const base = { dshHome: '/h', cwd: '/p', readFile }
  assert.deepEqual(resolveApiKey({ ...base, env: { DEEPSEEK_API_KEY: 'from-env' } }), { key: 'from-store', source: '/h/.credentials.yaml' })
  delete files['/h/.credentials.yaml']
  assert.deepEqual(resolveApiKey({ ...base, env: { DEEPSEEK_API_KEY: 'from-env' } }), { key: 'from-env', source: 'environment' })
  assert.equal(resolveApiKey({ ...base, env: {} }).key, 'from-project')
  delete files['/p/.env']
  assert.deepEqual(resolveApiKey({ ...base, env: {} }), { key: 'from-home', source: '/h/.env' })
  delete files['/h/.env']
  assert.equal(resolveApiKey({ ...base, env: {} }).key, null)
})

test('credentials parser ignores records and reads the legacy flat layout', () => {
  assert.equal(credentialsRefValue('records:\n  x/y:\n    DEEPSEEK_API_KEY: nope\n', 'DEEPSEEK_API_KEY'), null)
  assert.equal(credentialsRefValue('DEEPSEEK_API_KEY: flat\n', 'DEEPSEEK_API_KEY'), 'flat')
  assert.equal(dotenvValue('DEEPSEEK_API_KEY=\n', 'DEEPSEEK_API_KEY'), null)
})

test('the CLI fails with a clear message when no key is found', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-home-'))
  const env = { PATH: process.env.PATH, HOME: home, DSH_HOME: path.join(home, '.dsh') }
  const result = spawnSync(process.execPath, [RUNNER, 'balance'], { cwd: home, env, encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /no DEEPSEEK_API_KEY found/)
  fs.rmSync(home, { recursive: true, force: true })
})
