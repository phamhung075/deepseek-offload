/**
 * `balance`: the DeepSeek account balance from `GET /user/balance`, the only
 * account endpoint DeepSeek documents (https://api-docs.deepseek.com/api/get-user-balance).
 * There is no usage or cost endpoint, so real spend is the drop in balance
 * between two snapshots, account-wide.
 *
 * The API key is resolved under the reference `DEEPSEEK_API_KEY` in the order
 * the harness's local credential store uses (dsh-credentials-local):
 * `$DSH_HOME/.credentials.yaml` `refs`, the launch environment, `<cwd>/.env`,
 * `$DSH_HOME/.env`. The key is only ever placed in the Authorization header;
 * no message, return value or file written here contains it.
 */

import fs from 'node:fs'
import path from 'node:path'

export const BALANCE_URL = 'https://api.deepseek.com/user/balance'
export const KEY_REF = 'DEEPSEEK_API_KEY'
export const BALANCE_FIELDS = Object.freeze(['total_balance', 'granted_balance', 'topped_up_balance'])

/** A balance failure whose message is safe to print: it never holds the key. */
export class BalanceError extends Error {
  constructor(message, status = null) {
    super(message)
    this.name = 'BalanceError'
    this.status = status
  }
}

function unquote(raw) {
  const value = raw.trim()
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
    return value.slice(1, -1)
  }
  const hash = value.search(/\s#/)
  return (hash === -1 ? value : value.slice(0, hash)).trim()
}

/**
 * The value of `name` in a dotenv text (`NAME=value`, optional `export`, quotes),
 * or null. The last assignment wins, as in a shell.
 */
export function dotenvValue(text, name) {
  let found = null
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line)
    if (match && match[1] === name) {
      const value = unquote(match[2])
      found = value.length > 0 ? value : null
    }
  }
  return found
}

/**
 * The value of `name` in a `.credentials.yaml` text: an entry of the top-level
 * `refs:` mapping, or a flat top-level entry (the store's pre-`refs` layout).
 * Returns null when absent.
 */
export function credentialsRefValue(text, name) {
  let section = null
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue
    const top = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$/.exec(line)
    if (top) {
      section = top[1]
      if (top[1] === name && top[2].trim().length > 0) return unquote(top[2]) || null
      continue
    }
    const nested = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:(.*)$/.exec(line)
    if (section === 'refs' && nested && nested[1] === name) return unquote(nested[2]) || null
  }
  return null
}

function readIfPresent(readFile, file) {
  try {
    return readFile(file)
  } catch {
    return null
  }
}

/**
 * Resolve the DeepSeek API key the way the harness does.
 * @returns `{ key, source }`, where `source` names where it came from (a path or
 *   `environment`), or `{ key: null, tried }` listing the places looked at.
 */
export function resolveApiKey({
  env = process.env,
  dshHome = env.DSH_HOME || path.join(env.HOME || '', '.dsh'),
  cwd = process.cwd(),
  readFile = (file) => fs.readFileSync(file, 'utf8'),
} = {}) {
  const store = path.join(dshHome, '.credentials.yaml')
  const projectEnv = path.join(cwd, '.env')
  const homeEnv = path.join(dshHome, '.env')
  const storeText = readIfPresent(readFile, store)
  const fromStore = storeText === null ? null : credentialsRefValue(storeText, KEY_REF)
  if (fromStore) return { key: fromStore, source: store }
  if (typeof env[KEY_REF] === 'string' && env[KEY_REF].length > 0) return { key: env[KEY_REF], source: 'environment' }
  for (const file of projectEnv === homeEnv ? [homeEnv] : [projectEnv, homeEnv]) {
    const text = readIfPresent(readFile, file)
    const value = text === null ? null : dotenvValue(text, KEY_REF)
    if (value) return { key: value, source: file }
  }
  return { key: null, tried: [store, 'environment', projectEnv, homeEnv] }
}

/**
 * Validate a `/user/balance` body.
 * @returns `{ isAvailable, balances: [{ currency, total_balance, granted_balance, topped_up_balance }] }`.
 */
export function parseBalanceResponse(body) {
  if (body === null || typeof body !== 'object' || !Array.isArray(body.balance_infos)) {
    throw new BalanceError('unexpected /user/balance response: no balance_infos array')
  }
  const balances = body.balance_infos.map((info, index) => {
    if (info === null || typeof info !== 'object' || typeof info.currency !== 'string') {
      throw new BalanceError(`unexpected /user/balance response: balance_infos[${index}] has no currency`)
    }
    const entry = { currency: info.currency }
    for (const field of BALANCE_FIELDS) {
      const value = info[field]
      if ((typeof value !== 'string' && typeof value !== 'number') || !Number.isFinite(Number(value))) {
        throw new BalanceError(`unexpected /user/balance response: balance_infos[${index}].${field} is not a number`)
      }
      entry[field] = String(value)
    }
    return entry
  })
  return { isAvailable: body.is_available === true, balances }
}

/** The body with the key and DeepSeek's masked key echo (`****abcd`, its last characters) removed. */
export function redactKey(text, apiKey) {
  return text.replaceAll(apiKey, '<key>').replace(/\*{2,}[A-Za-z0-9_-]+/g, '<key>')
}

/**
 * Call `GET /user/balance`.
 * @throws BalanceError naming the HTTP status (401 reads as a rejected key).
 */
export async function fetchBalance({ apiKey, fetchImpl = globalThis.fetch, url = BALANCE_URL, timeoutMs = 20_000 }) {
  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new BalanceError(`could not reach ${url}: ${error && error.message ? error.message : String(error)}`)
  }
  const text = await response.text()
  if (!response.ok) {
    const authFailed = response.status === 401 || response.status === 403
    const hint = authFailed ? ' (authentication failed: the DEEPSEEK_API_KEY was rejected)' : ''
    const detail = authFailed ? '' : redactKey(text, apiKey).replace(/\s+/g, ' ').trim().slice(0, 200)
    throw new BalanceError(`GET ${url} returned HTTP ${response.status}${hint}${detail ? `: ${detail}` : ''}`, response.status)
  }
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new BalanceError(`GET ${url} returned a body that is not JSON`)
  }
  return parseBalanceResponse(body)
}

/** One snapshot record per currency, stamped `at` (ISO UTC). */
export function snapshotRecords(parsed, at) {
  return parsed.balances.map((entry) => ({ at, is_available: parsed.isAvailable, ...entry }))
}

/** Append the records to a JSON-lines file, one line each; creates the file and its directory. */
export function appendSnapshot(file, records, { appendFile = fs.appendFileSync, mkdir = fs.mkdirSync } = {}) {
  mkdir(path.dirname(path.resolve(file)), { recursive: true })
  appendFile(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''))
}

/** Human-readable lines, one per currency. */
export function formatBalance(parsed) {
  const lines = [`available ${parsed.isAvailable ? 'yes' : 'no'}`]
  for (const entry of parsed.balances) {
    lines.push(
      `${entry.currency.padEnd(4)} total ${entry.total_balance}  granted ${entry.granted_balance}  topped_up ${entry.topped_up_balance}`,
    )
  }
  return `${lines.join('\n')}\n`
}
