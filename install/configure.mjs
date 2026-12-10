#!/usr/bin/env node
/**
 * deepseek-offload installer.
 *
 * Wires this package into a DeepSeek Harness installation and into the project
 * that vendors it. Every step is idempotent: re-running after a package update,
 * or from a second project, converges instead of duplicating rows.
 *
 * Steps
 * 1. Locate the Harness checkout and the two profiles this package touches.
 * 2. `acp` profile — pin the delegation model, so every background job runs on
 *    the same model regardless of the GUI's own default.
 * 3. Web profile — point one loader row at this package's workspace-attach
 *    plugin, through a stable symlink under `$DSH_HOME/plugins/`, so several
 *    projects can each install from their own copy without competing for the row.
 * 4. Project — inject the orchestrator rule into the project's `CLAUDE.md`/
 *    `AGENTS.md`, inside managed comment fences, so delegation is the project's
 *    default instead of something the human has to ask for.
 * 5. Project — optionally register the bridge as a stdio MCP server for Claude
 *    Code (`.mcp.json`) and Gemini/Antigravity (`.agents/mcp_config.json`).
 * 6. Harness checkout — optionally add the `read_image_vision` subagent to the
 *    `standard` preset, so a session on a text-only model can still read images
 *    by delegating to the vision model.
 * 7. Verify — run the runner's `doctor`, which reports whether the workspace
 *    plugin is answering, where the GUI is, whether the bridge and Harness
 *    support `resume`, and whether every project entry matches this package.
 *
 * `--update` first fast-forwards this package's git checkout to its upstream and
 * re-runs the new installer, which then replaces stale project entries: links
 * into another checkout of this package, and copied scripts.
 *
 * Usage (normally through `install.sh`):
 *   node install/configure.mjs [--project DIR] [--dsh-root DIR] [--dsh-home DIR]
 *                              [--with-mcp-config] [--with-vision-subagent]
 *                              [--no-agent-rule] [--rule-file PATH]
 *                              [--update [--no-fetch]] [--dry-run] [--uninstall] [--json]
 *
 * The profile patches are user-owned files: this script edits their text and
 * never parses/re-emits YAML, so comments, `!!js` expressions, and unrelated
 * rows survive byte for byte. Managed rows are fenced by marker comments and
 * are the only text it rewrites.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_SOURCE = path.join(PACKAGE_ROOT, '.agents', 'dsh-workspace-attach')
const RUNNER = path.join(PACKAGE_ROOT, '.agents', 'skills', 'deepseek-offload', 'scripts', 'dsh-offload.mjs')
const BRIDGE = path.join(PACKAGE_ROOT, '.agents', 'mcp-deepseek', 'server.cjs')
const MODEL_POLICY = createRequire(import.meta.url)(path.join(PACKAGE_ROOT, '.agents', 'mcp-deepseek', 'model-policy.cjs'))

/**
 * Model every delegated session runs on: `--model`, then `$DEEPSEEK_OFFLOAD_MODEL`,
 * then the default. It is configurable because a provider route only accepts the
 * ids it knows — an unknown id fails at the first turn with the API's own list of
 * valid names.
 * @returns the model id to pin.
 */
function acpModel() {
  const flag = typeof args.model === 'string' ? args.model.trim() : ''
  const model = flag !== '' ? flag : process.env.DEEPSEEK_OFFLOAD_MODEL || MODEL_POLICY.SAFE_MODEL
  // Owner ruling 2026-11-07: no pin, flag or environment variable may name a pro model.
  if (MODEL_POLICY.isBlockedModel(model)) {
    fail(`${flag !== '' ? '--model' : 'DEEPSEEK_OFFLOAD_MODEL'} ${model} refused: ${MODEL_POLICY.PRO_RULING}. Use ${MODEL_POLICY.SAFE_MODEL}.`)
  }
  return model
}
/** Provider route that model id belongs to. */
const ACP_PROVIDER = 'deepseek-official'
/** Marker comments fence the rows this installer owns. */
const ACP_BEGIN = '# deepseek-offload: acp delegation model pin — begin'
const ACP_END = '# deepseek-offload: acp delegation model pin — end'
const CATALOG_BEGIN = '# deepseek-offload: acp model catalog — begin'
const CATALOG_END = '# deepseek-offload: acp model catalog — end'

/**
 * Model-request failure codes the `acp` provider retries inside the turn.
 *
 * The Harness default retries only EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT
 * and TRANSPORT. DeepSeek's Messages stream also breaks mid-response: a stalled
 * generation closed with truncated tool JSON (`tool input is invalid JSON`), or a
 * second `message_start` spliced into the same stream (`duplicate message_start`),
 * both MALFORMED_RESPONSE, and a stream cut before `message_stop` (STREAM_CLOSED).
 * A failed attempt is never durable, so repeating the request is safe; without
 * these codes one broken stream ends the whole job.
 */
const ACP_RETRYABLE_CODES = Object.freeze([
  'EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'MALFORMED_RESPONSE',
])

const PLUGIN_BEGIN = '# deepseek-offload: workspace grouping plugin — begin'
const PLUGIN_END = '# deepseek-offload: workspace grouping plugin — end'

/** Canonical rule body injected into a project's instruction files. */
const RULE_TEMPLATE = path.join(PACKAGE_ROOT, 'install', 'templates', 'orchestrator-rule.md')
/** Markdown comment fences around that rule; `stripFencedBlock` matches trimmed lines. */
const RULE_BEGIN = '<!-- deepseek-offload: orchestrator rule — begin -->'
const RULE_END = '<!-- deepseek-offload: orchestrator rule — end -->'
/** Text a hand-written rule carries; it means the installer must not touch the file. */
const RULE_SENTINEL = 'THE DEEPSEEK HARNESS IS THE WORKER'

/** Model ids the provider's own catalog declares as accepting image input. */
const VISION_MODEL_IDS = new Set(['deepseek-flash', 'deepseek-v4-flash-vision-exp'])

const args = parseArgs(process.argv.slice(2))
const log = (...parts) => process.stdout.write(`${parts.join(' ')}\n`)
const warn = (...parts) => process.stderr.write(`deepseek-offload: ${parts.join(' ')}\n`)

/** Text-surgery and project-wiring helpers, exported for tests; `main` is the only entry point. */
export {
  ACP_RETRYABLE_CODES, acpCatalogBlock, acpCatalogRows, applyOrchestratorRule, hasRows, linkEntry, projectLinks,
  removeOrchestratorRule, ruleInjection, RULE_BEGIN, RULE_END, RULE_SENTINEL,
  stripFencedBlock, stripLoaderRow,
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}

/** Resolve targets, apply the steps, then verify. */
function main() {
  const home = args['dsh-home'] || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const dshRoot = args['dsh-root'] || process.env.DSH_ROOT || defaultDshRoot()
  const project = path.resolve(args.project || process.cwd())

  log(`package    ${PACKAGE_ROOT}`)
  log(`project    ${project}`)
  log(`dsh home   ${home}`)
  const launchKind = dshCommand(['--version'], dshRoot).kind
  log(`dsh        ${launchKind}${launchKind === 'source checkout' ? ` (${dshRoot})` : ''}`)
  log(`mode       ${args.uninstall ? 'uninstall' : args['dry-run'] ? 'dry run' : args.update === true ? 'update' : 'install'}`)

  // The running process still holds the old installer, so a moved checkout
  // re-runs itself once, from the new code, without fetching again.
  if (args.update === true && args['no-fetch'] !== true && !args.uninstall && updatePackage()) {
    const rerun = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2), '--no-fetch'], { stdio: 'inherit' })
    process.exit(rerun.status ?? 1)
  }

  if (!fs.existsSync(BRIDGE) && !args.uninstall) {
    fail(`the package looks incomplete: ${BRIDGE} is missing`)
  }

  const acpPatch = path.join(home, 'profiles', 'acp', 'cordis.patch.yml')
  const webPatch = path.join(home, 'profiles', 'web', 'cordis.patch.yml')
  const pluginDir = path.join(home, 'plugins', 'dsh-workspace-attach')
  const mcpFiles = mcpTargets(project)

  if (args.uninstall) {
    uninstall({ acpPatch, webPatch, pluginDir, mcpFiles: mcpFiles.map(t => t.file), project })
    return
  }

  ensureProfile(home, 'acp', dshRoot)
  ensureAcpPin(acpPatch)
  ensureAcpCatalog(acpPatch)

  ensureProfile(home, 'web', dshRoot)
  installPlugin(pluginDir)
  ensurePluginRow(webPatch, path.join(pluginDir, 'index.js'))

  // The project side is what makes the toolchain reachable for the calling
  // agent: the bridge path its MCP config names, and the skill its agent reads.
  if (args['no-project-links'] === true) {
    log('note       project entries untouched (--no-project-links)')
  } else {
    wireProject(project)
    wireGeminiSkills()
  }

  // The orchestrator rule is what makes delegation automatic; it is the one
  // project instruction file this installer owns.
  let ruleResults = []
  if (args['no-agent-rule'] === true) {
    log('note       project instruction files untouched (--no-agent-rule)')
  } else {
    ruleResults = applyOrchestratorRule(project, { dryRun: args['dry-run'] === true, ruleFiles: ruleFileList() })
  }

  if (args['with-mcp-config']) {
    for (const { file, isWindowsHost } of mcpFiles) registerMcpServer(file, project, isWindowsHost)
  } else {
    log('note       project MCP configs untouched — add --with-mcp-config to register the bridge')
  }

  if (args['with-vision-subagent']) addVisionSubagent(dshRoot)

  verify(project, home)
  summarise(project, ruleResults)
}

/**
 * Put the workspace plugin where the profile row expects it.
 *
 * A copy is the default: the row then survives this package being moved,
 * deleted, or upgraded, and two projects installing from their own copies
 * cannot fight over the row. `--link-plugin` symlinks instead, which is what
 * someone editing the plugin wants.
 *
 * @param destination - the plugin directory under `$DSH_HOME/plugins`.
 */
function installPlugin(destination) {
  const wantLink = args['link-plugin'] === true
  const isLink = readlinkOrNull(destination) !== null
  const present = fs.existsSync(destination)
  if (present && wantLink && isLink && fs.realpathSync(destination) === fs.realpathSync(PLUGIN_SOURCE)) {
    log(`unchanged  ${destination} -> the package's plugin`)
    return
  }
  if (present && !wantLink && !isLink && treeDigest(destination) === treeDigest(PLUGIN_SOURCE)) {
    log(`unchanged  ${destination} (copy is current)`)
    return
  }
  if (args['dry-run']) {
    log(`would install the workspace plugin to ${destination}${wantLink ? ' as a link' : ' as a copy'}`)
    return
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  if (present) fs.rmSync(destination, { recursive: true, force: true })
  if (wantLink) {
    try {
      fs.symlinkSync(PLUGIN_SOURCE, destination, 'dir')
      log(`linked     ${destination} -> the package's plugin`)
      return
    } catch (error) {
      warn(`symlink unavailable (${error.message}); installing a copy instead`)
    }
  }
  fs.cpSync(PLUGIN_SOURCE, destination, { recursive: true })
  log(`installed  ${destination} (copy of the package's plugin)`)
}

/**
 * A content digest of a directory tree, so an unchanged copy is recognised.
 * @param root - directory to hash.
 * @returns a stable digest over relative paths and file contents.
 */
function treeDigest(root) {
  const hash = createHash('sha256')
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      hash.update(path.relative(root, full))
      hash.update(fs.readFileSync(full))
    }
  }
  walk(root)
  return hash.digest('hex')
}

/**
 * Wire the project so its agent can reach the toolchain without reading docs.
 *
 * Each entry is created only when the project does not already have one, and a
 * project file is never overwritten: a repository that keeps its own skill,
 * bridge README, or MCP config only gains the missing piece. Links are relative
 * so the checkout stays portable, and each one is verified to resolve before
 * the step reports success.
 *
 * @param project - absolute project directory.
 */
function wireProject(project) {
  if (path.resolve(project) === path.resolve(PACKAGE_ROOT)) {
    log('note       project entries skipped: the project is this package')
    return
  }
  for (const { link, target } of projectLinks(project)) linkEntry(project, link, target)
}

/**
 * Create one symlink into the package, unless the project already has that path.
 * @param project - absolute project directory the link lives in.
 * @param link - absolute path inside the project.
 * @param target - absolute path inside the package.
 * @param options - `update` replaces a stale link or copied script (default: `--update`).
 */
function linkEntry(project, link, target, { update = args.update === true } = {}) {
  if (fs.existsSync(link) || isDanglingLink(link)) {
    const suffix = path.relative(PACKAGE_ROOT, target)
    const samePackage = fs.existsSync(link)
      && (fs.realpathSync(link) === fs.realpathSync(target)
        || fs.realpathSync(link).endsWith(`${path.sep}${suffix}`))
    if (samePackage && sameContent(link, target)) {
      log(`unchanged  ${link}`)
      return
    }
    // A link into another checkout of this package, or a copied script, keeps
    // running old code once the package moves on; only `--update` replaces it.
    // A regular SKILL.md or directory at that path may be the project's own.
    const isLink = readlinkOrNull(link) !== null
    const replaceable = samePackage && (isLink || /\.(c|m)?js$/.test(link))
    if (!replaceable || !update) {
      log(!samePackage
        ? `kept       ${link} (already present; not overwritten)`
        : replaceable
          ? `stale      ${link} (differs from this package; re-run with --update to replace it)`
          : `stale      ${link} (differs from this package; replace it by hand if it is not the project's own)`)
      return
    }
    if (args['dry-run']) {
      log(`would replace ${link} -> package`)
      return
    }
    if (isLink) {
      fs.rmSync(link, { force: true })
    } else {
      fs.renameSync(link, `${link}.pre-update`)
      log(`moved      ${link} -> ${path.basename(link)}.pre-update`)
    }
  }
  if (args['dry-run']) {
    log(`would link ${link} -> package`)
    return
  }
  fs.mkdirSync(path.dirname(link), { recursive: true })
  // A target inside the project takes a relative link, which stays correct
  // wherever the checkout is moved. A package installed outside it is clearer
  // as an absolute path: the relative one exists, but reads as a climb through
  // directories the link has nothing to do with.
  const linked = isInside(project, target) ? path.relative(path.dirname(link), target) : target
  try {
    fs.symlinkSync(linked, link)
    if (!fs.existsSync(link)) throw new Error('the new link does not resolve')
    log(`linked     ${link} -> ${linked}`)
  } catch (error) {
    fs.rmSync(link, { force: true })
    // A filesystem without symlinks (Windows without developer mode) gets a
    // copy: correct, just not updated when the package is.
    fs.cpSync(target, link, { recursive: true })
    log(`copied     ${link} (symlink unavailable: ${error.message})`)
  }
}

/**
 * Whether two files or directory trees hold the same bytes.
 * @param a - absolute path.
 * @param b - absolute path.
 * @returns true when both resolve to the same path or identical content.
 */
function sameContent(a, b) {
  const realA = fs.realpathSync(a)
  const realB = fs.realpathSync(b)
  if (realA === realB) return true
  const dirA = fs.statSync(realA).isDirectory()
  if (dirA !== fs.statSync(realB).isDirectory()) return false
  return dirA ? treeDigest(realA) === treeDigest(realB) : fs.readFileSync(realA).equals(fs.readFileSync(realB))
}

/**
 * Fast-forward this package's own git checkout to its upstream, so `--update`
 * installs the newest runner, bridge, and plugin.
 * @returns true when the checkout moved and the installer must re-run from the new code.
 */
function updatePackage() {
  const git = (...gitArgs) => spawnSync('git', ['-C', PACKAGE_ROOT, ...gitArgs], { encoding: 'utf8' })
  const text = (out) => (out.status === 0 ? out.stdout.trim() : '')
  if (text(git('rev-parse', '--is-inside-work-tree')) !== 'true') {
    log('note       the package is not a git checkout; nothing to fetch')
    return false
  }
  if (text(git('status', '--porcelain')) !== '') {
    fail(`the package checkout ${PACKAGE_ROOT} has local changes; commit or stash them, or pass --no-fetch`)
  }
  const fetched = git('fetch', '--quiet', 'origin')
  if (fetched.status !== 0) fail(`git fetch in ${PACKAGE_ROOT} failed: ${fetched.stderr.trim()}`)
  const branch = text(git('symbolic-ref', '--quiet', '--short', 'HEAD'))
  const candidates = [
    branch === '' ? '' : text(git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}')),
    text(git('symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')),
    'origin/main',
    'origin/master',
  ]
  const upstream = candidates.find((ref) => ref !== '' && git('rev-parse', '--verify', '--quiet', ref).status === 0)
  if (upstream === undefined) fail(`no upstream branch found for ${PACKAGE_ROOT}`)
  const before = text(git('rev-parse', 'HEAD'))
  const after = text(git('rev-parse', upstream))
  if (before === after) {
    log(`unchanged  package is current with ${upstream} (${before.slice(0, 7)})`)
    return false
  }
  if (git('merge-base', '--is-ancestor', 'HEAD', upstream).status !== 0) {
    fail(`the package checkout has commits ${upstream} lacks; update it by hand`)
  }
  if (args['dry-run']) {
    log(`would fast-forward the package ${before.slice(0, 7)} -> ${after.slice(0, 7)} (${upstream})`)
    return false
  }
  const moved = branch === ''
    ? git('checkout', '--quiet', '--detach', upstream)
    : git('merge', '--quiet', '--ff-only', upstream)
  if (moved.status !== 0) fail(`could not fast-forward ${PACKAGE_ROOT}: ${moved.stderr.trim()}`)
  log(`updated    package ${before.slice(0, 7)} -> ${after.slice(0, 7)} (${upstream})`)
  log('note       a submodule checkout now differs from the project\'s recorded pointer; commit it in the project')
  return true
}

/**
 * Whether a path is the root itself or lies below it.
 * @param root - absolute directory path.
 * @param target - absolute path to test.
 * @returns true when `target` resolves inside `root`.
 */
function isInside(root, target) {
  const relative = path.relative(root, target)
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
}

/** Whether a path is a symlink whose target is missing. */
function isDanglingLink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink() && !fs.existsSync(fs.realpathSync(file))
  } catch {
    return false
  }
}

/** Read a symlink target, or null when the path is not a symlink. */
function readlinkOrNull(file) {
  try {
    return fs.readlinkSync(file)
  } catch {
    return null
  }
}

/**
 * Close with the two facts a caller needs and cannot guess: how a job is
 * started here, and that a running GUI has to reload.
 */
function summarise(project, ruleResults = []) {
  if (args['dry-run'] || args.json) return
  const runner = path.join(PACKAGE_ROOT, '.agents', 'skills', 'deepseek-offload', 'scripts', 'dsh-offload.mjs')
  const relative = path.relative(project, runner)
  const shown = relative === '' || relative.startsWith('..') ? runner : relative
  log('')
  for (const { file, status } of ruleResults) {
    const ruleRelative = path.relative(project, file)
    log(`rule       ${ruleRelative === '' || ruleRelative.startsWith('..') ? file : ruleRelative} — ${status}`)
  }
  if (ruleResults.length > 0) log('')
  log('next steps')
  const tailer = path.join(PACKAGE_ROOT, '.agents', 'skills', 'deepseek-offload', 'scripts', 'session-tail.mjs')
  const tailRelative = path.relative(project, tailer)
  const tailShown = tailRelative === '' || tailRelative.startsWith('..') ? tailer : tailRelative
  log(`  1. start a job:  cd ${project} && node ${shown} start "<task>" --label my-job`)
  log(`  2. follow it:    node ${tailShown} <jobId> --watch`)
  log('                   (the GUI files the job under the project folder, but cannot show it live)')
  log('  3. if the GUI was already running, reload the page so the new profile row activates')
  log('  4. restart any agent that already runs the deepseek MCP server; it keeps the old bridge until then')
}

/** Parse `--flag value`, `--flag=value`, and bare `--flag` arguments. */
function parseArgs(argv) {
  const parsed = {}
  // `--rule-file` names one target per occurrence, so repeats accumulate.
  const repeatable = new Set(['rule-file'])
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    const [flag, inline] = token.slice(2).split('=')
    const store = (value) => {
      parsed[flag] = repeatable.has(flag) ? [...(Array.isArray(parsed[flag]) ? parsed[flag] : []), value] : value
    }
    if (inline !== undefined) {
      store(inline)
      continue
    }
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      store(next)
      index += 1
    } else {
      store(true)
    }
  }
  return parsed
}

/**
 * Locate a DeepSeek Harness source checkout: `--dsh-root`, then `$DSH_ROOT`,
 * then the conventional locations. A `dsh` on PATH makes this unnecessary.
 * @returns the first existing candidate, or the primary convention.
 */
function defaultDshRoot() {
  const candidates = [
    process.env.DSH_ROOT,
    path.join(os.homedir(), 'deepseek-harness'),
    path.join(os.homedir(), 'projects', 'deepseek-harness'),
    path.join(os.homedir(), 'src', 'deepseek-harness'),
    path.join(os.homedir(), '__projects__', 'deepseek-harness'),
  ]
  for (const candidate of candidates) {
    if (candidate !== undefined && fs.existsSync(candidate)) return candidate
  }
  return path.join(os.homedir(), 'deepseek-harness')
}

/**
 * The command that runs one `dsh` invocation.
 *
 * A `dsh` on PATH (an installed Harness) is preferred; otherwise a source
 * checkout is driven through its own launcher, which is what the profiles of a
 * development checkout expect.
 * @param args - argv after the binary.
 * @returns command, argv, and working directory.
 */
function dshCommand(args, dshRoot) {
  if (process.env.DSH_BIN !== undefined && process.env.DSH_BIN !== '') {
    return { command: process.env.DSH_BIN, args, cwd: process.cwd(), kind: 'DSH_BIN' }
  }
  const onPath = whichSync('dsh')
  if (onPath !== null) return { command: onPath, args, cwd: process.cwd(), kind: 'PATH' }
  const launcher = path.join(dshRoot, 'apps', 'cli', 'src', 'bin.ts')
  if (!fs.existsSync(launcher)) {
    fail(`no dsh found: no \`dsh\` on PATH and no source checkout at ${dshRoot}.\n`
      + '  Pass --dsh-root DIR, set DSH_ROOT, set DSH_BIN, or install the Harness CLI on PATH.')
  }
  return {
    command: process.execPath,
    args: ['--import', 'tsx/esm', launcher, ...args],
    cwd: dshRoot,
    kind: 'source checkout',
  }
}

/**
 * Resolve an executable name against PATH.
 * @param name - executable name.
 * @returns its absolute path, or null.
 */
function whichSync(name) {
  const pathValue = process.env.PATH ?? ''
  const extensions = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : ['']
  for (const dir of pathValue.split(path.delimiter)) {
    if (dir === '') continue
    for (const extension of extensions) {
      const candidate = path.join(dir, `${name}${extension}`)
      try {
        fs.accessSync(candidate, fs.constants.X_OK)
        return candidate
      } catch {
        /* not here */
      }
    }
  }
  return null
}

/**
 * Materialize a profile directory by asking the Harness to dump its config —
 * the supported bootstrap, which also proves the checkout runs.
 */
function ensureProfile(home, profile, dshRoot) {
  const patch = path.join(home, 'profiles', profile, 'cordis.patch.yml')
  if (fs.existsSync(patch)) return
  const launch = dshCommand(['--profile', profile, '--dump-config'], dshRoot)
  if (args['dry-run']) {
    log(`would create the ${profile} profile via \`${path.basename(launch.command)} --profile ${profile} --dump-config\``)
    return
  }
  log(`creating   the ${profile} profile`)
  const result = spawnSync(launch.command, launch.args, {
    cwd: launch.cwd,
    env: { ...process.env, DSH_HOME: home },
    stdio: 'ignore',
  })
  if (result.status !== 0 || !fs.existsSync(patch)) {
    fail(`bootstrapping the ${profile} profile failed (exit ${result.status})`)
  }
}

/** Ensure the acp profile pins the delegation model. */
function ensureAcpPin(file) {
  const source = readText(file)
  const wanted = `    model: ${acpModel()}`
  if (source.includes(ACP_BEGIN)) {
    const current = stripFencedBlock(source, ACP_BEGIN, ACP_END).block
    if (current.includes(wanted)) {
      log(`unchanged  ${file} (managed model pin)`)
      return
    }
  } else {
    const existing = /^\s*model:\s*(\S+)\s*$/m.exec(source)
    if (existing !== null && existing[1] === acpModel() && source.includes('- id: acp')) {
      log(`unchanged  ${file} (already pins ${acpModel()})`)
      return
    }
    if (existing !== null && source.includes('- id: acp')) {
      warn(`${file} pins ${existing[1]}; the managed row is appended after it and wins — `
        + 'delete the hand-written pin if you want one source of truth')
    }
  }
  const block = [
    ACP_BEGIN,
    `# model: ${acpModel()} (change with --model or DEEPSEEK_OFFLOAD_MODEL)`,
    '- id: acp',
    '  config:',
    `    provider: ${ACP_PROVIDER}`,
    `    model: ${acpModel()}`,
    ACP_END,
  ].join('\n')
  writeBlock(file, ACP_BEGIN, ACP_END, block)
}

/**
 * The single provider catalog entry the `acp` profile needs.
 *
 * A profile patch **replaces** the provider's own model catalog, so the catalog
 * lists only the pinned id: the id must be present for its image capability to
 * resolve (an absent model resolves as text-only, and an image job under it is
 * refused with `model "…" does not declare image input`), and no other model is
 * offered.
 * @param model - the pinned model id.
 * @returns exactly one catalog entry, the pinned id.
 */
function acpCatalogRows(model) {
  const known = [
    ['deepseek-flash', 'DeepSeek-V4.1-Flash'],
    ['deepseek-v4-flash', 'DeepSeek-V4-Flash'],
    ['deepseek-v4-flash-vision-exp', 'DeepSeek-V4-Flash-Vision-Exp'],
  ]
  return [{
    id: model,
    name: known.find(([id]) => id === model)?.[1] ?? model,
    inputModalities: VISION_MODEL_IDS.has(model) ? ['text', 'image'] : ['text'],
  }]
}

/**
 * The fenced `llm-deepseek` row the installer owns in the `acp` profile: the
 * pinned model's catalog entry and the provider retry policy.
 * @param model - the pinned model id.
 * @returns the block text, fence lines included.
 */
function acpCatalogBlock(model) {
  return [
    CATALOG_BEGIN,
    '- id: llm-deepseek',
    '  config:',
    '    models:',
    ...acpCatalogRows(model).flatMap(row => [
      `      - id: ${row.id}`,
      `        name: ${row.name}`,
      `        inputModalities: [${row.inputModalities.map(modality => `'${modality}'`).join(', ')}]`,
    ]),
    '    retryPolicy:',
    '      mode: normal',
    '      maxRetries: 5',
    `      retryableCodes: [${ACP_RETRYABLE_CODES.map(code => `'${code}'`).join(', ')}]`,
    CATALOG_END,
  ].join('\n')
}

/**
 * Keys a hand-edited catalog carries besides the ones the installer writes.
 *
 * The catalog belongs to the profile's author: an unknown key is configuration
 * this installer does not understand (a token budget, a sampling default), so a
 * rewrite keeps it rather than dropping it.
 * @param block - the fenced block currently in the file, fences included.
 * @param model - the pinned model id whose entry is read.
 * @returns the kept model-entry keys and config keys, each with its own lines.
 */
function catalogKeptKeys(block, model) {
  const lines = block.split('\n')
  const indentOf = line => line.length - line.trimStart().length
  const keyOf = line => /^([A-Za-z0-9_.-]+):/.exec(line.trim())?.[1]
  const keysBetween = (from, to, keyIndent, generated) => {
    const kept = []
    for (let index = from; index < to; index += 1) {
      const line = lines[index]
      if (line.trim() === '' || indentOf(line) !== keyIndent) continue
      const name = keyOf(line)
      if (name === undefined || generated.has(name)) continue
      const captured = [line]
      for (let next = index + 1; next < to; next += 1) {
        if (lines[next].trim() !== '' && indentOf(lines[next]) <= keyIndent) break
        captured.push(lines[next])
      }
      while (captured.length > 1 && captured.at(-1).trim() === '') captured.pop()
      kept.push({ name, lines: captured })
    }
    return kept
  }

  const modelRow = lines.findIndex(line => /^\s*-\s+id:\s*(\S+)\s*$/.exec(line)?.[1] === model)
  if (modelRow === -1) return { model: [], config: [] }
  const rowIndent = indentOf(lines[modelRow])
  let modelEnd = modelRow + 1
  while (modelEnd < lines.length && (lines[modelEnd].trim() === '' || indentOf(lines[modelEnd]) > rowIndent)) modelEnd += 1
  const modelKeys = keysBetween(modelRow + 1, modelEnd, rowIndent + 2, new Set(['id', 'name', 'inputModalities']))

  const providerRow = lines.findIndex(line => line.trim() === '- id: llm-deepseek')
  let configKeys = []
  if (providerRow !== -1) {
    let providerEnd = providerRow + 1
    while (providerEnd < lines.length && (lines[providerEnd].trim() === '' || indentOf(lines[providerEnd]) > 0)) providerEnd += 1
    const config = lines.findIndex((line, index) => index > providerRow && index < providerEnd
      && indentOf(line) === 2 && line.trim() === 'config:')
    if (config !== -1) {
      let configEnd = config + 1
      while (configEnd < providerEnd && (lines[configEnd].trim() === '' || indentOf(lines[configEnd]) > 2)) configEnd += 1
      configKeys = keysBetween(config + 1, configEnd, 4, new Set(['models', 'retryPolicy']))
    }
  }
  return { model: modelKeys, config: configKeys }
}

/**
 * The managed catalog block with the author's unknown keys carried over.
 * @param block - the fenced block currently in the file, fences included.
 * @param model - the pinned model id.
 * @returns the block to write and the `kept` log lines for its keys.
 */
function mergeCatalogBlock(block, model) {
  const kept = catalogKeptKeys(block, model)
  const lines = acpCatalogBlock(model).split('\n')
  const nameIndex = lines.findIndex((line, index) => index > 0 && /^\s*name:/.test(line))
  if (nameIndex !== -1) lines.splice(nameIndex + 1, 0, ...kept.model.flatMap(key => key.lines))
  lines.splice(-1, 0, ...kept.config.flatMap(key => key.lines))
  return {
    block: lines.join('\n'),
    log: [
      ...kept.model.map(key => `kept ${key.name} on ${model}`),
      ...kept.config.map(key => `kept ${key.name} on llm-deepseek`),
    ],
  }
}

/**
 * Ensure the `acp` profile's catalog declares the pinned model and its retry policy.
 *
 * Without this row the pin still works but is text-only: it names an id the
 * provider's own catalog does not carry, and every image job under it fails.
 * A catalog the file declares by hand is left alone.
 * @param file - absolute path to the profile's patch file.
 */
function ensureAcpCatalog(file) {
  const source = readText(file)
  const pinned = acpModel()
  if (source.includes(CATALOG_BEGIN)) {
    const current = stripFencedBlock(source, CATALOG_BEGIN, CATALOG_END).block
    const merged = mergeCatalogBlock(current, pinned)
    if (merged.block === current) {
      log(`unchanged  ${file} (managed model catalog)`)
      return
    }
    for (const line of merged.log) log(line)
    writeBlock(file, CATALOG_BEGIN, CATALOG_END, merged.block)
    return
  } else if (new RegExp(`^\\s*- id: ${pinned}\\s*$`, 'm').test(source)) {
    log(`unchanged  ${file} (a catalog entry already declares ${pinned})`)
    return
  }
  writeBlock(file, CATALOG_BEGIN, CATALOG_END, acpCatalogBlock(pinned))
}

/** Ensure the web profile loads this package's workspace plugin. */
function ensurePluginRow(file, pluginEntry) {
  const source = readText(file)
  if (source.includes(PLUGIN_BEGIN)) {
    const current = stripFencedBlock(source, PLUGIN_BEGIN, PLUGIN_END).block
    if (current.includes(`name: '${pluginEntry}'`)) {
      log(`unchanged  ${file} (managed plugin row)`)
      return
    }
  }
  const block = [
    PLUGIN_BEGIN,
    '- insert:',
    '    - id: workspace-attach',
    `      name: '${pluginEntry}'`,
    '      config:',
    '        intervalMs: 1000',
    PLUGIN_END,
  ].join('\n')
  writeBlock(file, PLUGIN_BEGIN, PLUGIN_END, block, { replaceRowId: 'workspace-attach' })
}

/**
 * Replace the fenced block, or append one; optionally drop an unfenced row with
 * the same loader id first, so a previous hand-written row cannot collide.
 */
function writeBlock(file, begin, end, block, { replaceRowId } = {}) {
  const source = readText(file)
  let next = stripFencedBlock(source, begin, end).text
  if (replaceRowId !== undefined) {
    const stripped = stripLoaderRow(next, replaceRowId)
    if (stripped.removed) {
      warn(`${file} carried an unmanaged "${replaceRowId}" row; it was replaced by the managed one`)
      next = stripped.text
    }
  }
  const body = next.split('\n').filter(line => line.trim() !== '[]').join('\n').trimEnd()
  next = `${hasRows(body) ? `${body}\n\n` : ''}${block}\n`
  if (next === source) {
    log(`unchanged  ${file}`)
    return
  }
  if (args['dry-run']) {
    log(`would write ${file}`)
    return
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, next)
  log(`wrote      ${file}`)
}

/** Remove a marker-fenced block, returning the text around it and the block. */
function stripFencedBlock(source, begin, end) {
  const lines = source.split('\n')
  const start = lines.findIndex(line => line.trim() === begin)
  if (start === -1) return { text: source, block: '' }
  const stop = lines.findIndex((line, index) => index > start && line.trim() === end)
  const blockEnd = stop === -1 ? start : stop
  const block = lines.slice(start, blockEnd + 1).join('\n')
  const text = [...lines.slice(0, start), ...lines.slice(blockEnd + 1)].join('\n')
  return { text, block }
}

/**
 * The rule block as it is written: the fence lines around the template body.
 * @param template - template file contents.
 * @returns the fenced block, without surrounding blank lines.
 */
function renderRuleBlock(template) {
  return [RULE_BEGIN, template.trim(), RULE_END].join('\n')
}

/**
 * Insert the block after the first level-1 heading and any blockquote or blank
 * lines that follow it, or at the top when there is no H1, with one blank line
 * on each side.
 * @param source - file contents.
 * @param block - the fenced rule block.
 * @returns the new file contents.
 */
function insertRuleBlock(source, block) {
  const lines = source.split('\n')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  let at = lines.findIndex(line => /^#\s/.test(line))
  if (at === -1) {
    at = 0
  } else {
    at += 1
    while (at < lines.length && (lines[at].trim() === '' || lines[at].trimStart().startsWith('>'))) at += 1
  }
  const head = lines.slice(0, at)
  while (head.length > 0 && head[head.length - 1].trim() === '') head.pop()
  const tail = lines.slice(at)
  while (tail.length > 0 && tail[0].trim() === '') tail.shift()
  const parts = []
  if (head.length > 0) parts.push(head.join('\n'))
  parts.push(block)
  if (tail.length > 0) parts.push(tail.join('\n'))
  return `${parts.join('\n\n')}\n`
}

/**
 * Insert, replace in place, or leave alone the fenced rule in one file's text.
 * A file that already has the fence is updated where the fence sits; a file that
 * carries the sentinel without a fence has a hand-written rule and is kept.
 * @param source - file contents.
 * @param block - the fenced rule block to write.
 * @returns the new contents and what happened: inserted, updated, unchanged or kept.
 */
function ruleInjection(source, block) {
  const { block: current } = stripFencedBlock(source, RULE_BEGIN, RULE_END)
  if (current !== '') {
    if (current === block) return { text: source, status: 'unchanged' }
    const at = source.indexOf(current)
    return { text: `${source.slice(0, at)}${block}${source.slice(at + current.length)}`, status: 'updated' }
  }
  if (source.includes(RULE_SENTINEL)) return { text: source, status: 'kept' }
  return { text: insertRuleBlock(source, block), status: 'inserted' }
}

/**
 * Remove the fenced rule and the blank line that surrounded it, restoring the
 * rest of the file as the installer found it.
 * @param source - file contents.
 * @returns the new contents and whether a fence was removed.
 */
function removeRuleBlock(source) {
  const { block } = stripFencedBlock(source, RULE_BEGIN, RULE_END)
  if (block === '') return { text: source, removed: false }
  const at = source.indexOf(block)
  let before = source.slice(0, at)
  let after = source.slice(at + block.length)
  if (before === '' && after === '\n') return { text: '', removed: true }
  if (after.startsWith('\n\n')) after = after.slice(2)
  else if (before.endsWith('\n\n')) before = before.slice(0, -2)
  return { text: before + after, removed: true }
}

/**
 * The real instruction files the rule belongs in. CLAUDE.md is commonly a
 * symlink to AGENTS.md (or both point at `.agents/AGENTS.md`), so candidates are
 * resolved and de-duplicated; a project with neither gets a new CLAUDE.md.
 * @param project - absolute project directory.
 * @param ruleFiles - explicit candidates from `--rule-file`, replacing the default.
 * @returns absolute paths to write, each real file once.
 */
function orchestratorRuleFiles(project, ruleFiles) {
  const candidates = ruleFiles !== undefined && ruleFiles.length > 0
    ? ruleFiles.map(file => (path.isAbsolute(file) ? file : path.join(project, file)))
    : [path.join(project, 'CLAUDE.md'), path.join(project, 'AGENTS.md'), path.join(project, 'GEMINI.md')]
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

/** `--rule-file` values, or undefined for the default CLAUDE.md/AGENTS.md candidates. */
function ruleFileList() {
  const raw = args['rule-file']
  if (!Array.isArray(raw)) return undefined
  const files = raw.filter(file => typeof file === 'string' && file !== '')
  return files.length > 0 ? files : undefined
}

/**
 * Inject the orchestrator rule into the project's instruction files, so
 * delegation is the project's default without the human asking for it.
 * @param project - absolute project directory.
 * @param options - `dryRun`, `ruleFiles` (candidate override), `templatePath`.
 * @returns one `{ file, status }` per target, status inserted|updated|unchanged|kept.
 */
function applyOrchestratorRule(project, { dryRun = false, ruleFiles, templatePath = RULE_TEMPLATE } = {}) {
  if (path.resolve(project) === path.resolve(PACKAGE_ROOT)) {
    log('note       orchestrator rule skipped: the project is this package')
    return []
  }
  const template = readText(templatePath)
  if (template.trim() === '') {
    warn(`no orchestrator rule template at ${templatePath}; skipping`)
    return []
  }
  const block = renderRuleBlock(template)
  const results = []
  for (const file of orchestratorRuleFiles(project, ruleFiles)) {
    const { text, status } = ruleInjection(readText(file), block)
    results.push({ file, status })
    if (status === 'kept') {
      log(`kept       ${file} (already carries a hand-written orchestrator rule; not overwritten)`)
      continue
    }
    if (status === 'unchanged') {
      log(`unchanged  ${file} (orchestrator rule)`)
      continue
    }
    if (dryRun) {
      log(`would write ${file} (orchestrator rule)`)
      continue
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
    log(`wrote      ${file} (orchestrator rule)`)
  }
  return results
}

/**
 * Remove the managed orchestrator rule from the project's instruction files.
 * @param project - absolute project directory.
 * @param options - `dryRun`, `ruleFiles`.
 * @returns one `{ file, status }` per removed file.
 */
function removeOrchestratorRule(project, { dryRun = false, ruleFiles } = {}) {
  if (path.resolve(project) === path.resolve(PACKAGE_ROOT)) return []
  const results = []
  for (const file of orchestratorRuleFiles(project, ruleFiles)) {
    if (!fs.existsSync(file)) continue
    const { text, removed } = removeRuleBlock(readText(file))
    if (!removed) {
      log(`skipped    ${file} (no managed orchestrator rule)`)
      continue
    }
    results.push({ file, status: 'removed' })
    if (dryRun) {
      log(`would clean ${file} (orchestrator rule)`)
      continue
    }
    fs.writeFileSync(file, text)
    log(`cleaned    ${file} (orchestrator rule)`)
  }
  return results
}

/**
 * Remove one `- id: <id>` row from a patch layer, including the `- insert:`
 * parent when this was its only child.
 */
function stripLoaderRow(source, id) {
  const lines = source.split('\n')
  const rowStart = lines.findIndex(line => new RegExp(`^\\s*- id: ${id}\\s*$`).test(line))
  if (rowStart === -1) return { text: source, removed: false }
  const rowIndent = lines[rowStart].length - lines[rowStart].trimStart().length
  let rowEnd = rowStart + 1
  while (rowEnd < lines.length) {
    const line = lines[rowEnd]
    if (line.trim() === '') {
      rowEnd += 1
      continue
    }
    const indent = line.length - line.trimStart().length
    if (indent <= rowIndent && line.trimStart().startsWith('- ')) break
    if (indent < rowIndent) break
    rowEnd += 1
  }
  let from = rowStart
  let to = rowEnd
  // Drop the enclosing `- insert:` when no sibling rows remain under it.
  let parent = rowStart - 1
  while (parent >= 0 && lines[parent].trim() === '') parent -= 1
  if (parent >= 0 && /^-\s+insert:\s*$/.test(lines[parent])) {
    const parentIndent = lines[parent].length - lines[parent].trimStart().length
    const children = lines.slice(rowEnd).some((line) => {
      if (line.trim() === '') return false
      const indent = line.length - line.trimStart().length
      return indent > parentIndent && line.trimStart().startsWith('- ')
    })
    if (!children) {
      from = parent
      to = rowEnd
    }
  }
  while (to > from && lines[to - 1]?.trim() === '') to -= 1
  const text = [...lines.slice(0, from), ...lines.slice(to)].join('\n')
  return { text, removed: true }
}

/** Point the stable plugin path at this package's plugin directory. */
function linkPlugin(link) {
  const target = fs.existsSync(link) ? fs.realpathSync(link) : null
  if (target === PLUGIN_SOURCE) {
    log(`unchanged  ${link} -> plugin/dsh-workspace-attach`)
    return
  }
  if (args['dry-run']) {
    log(`would link ${link} -> ${PLUGIN_SOURCE}`)
    return
  }
  fs.mkdirSync(path.dirname(link), { recursive: true })
  if (target !== null) fs.rmSync(link, { recursive: true, force: true })
  try {
    fs.symlinkSync(PLUGIN_SOURCE, link, 'dir')
    log(`linked     ${link} -> ${PLUGIN_SOURCE}`)
  } catch (error) {
    // Windows without developer mode, or a filesystem without symlinks: a copy
    // works too, it just has to be refreshed after a package update.
    fs.cpSync(PLUGIN_SOURCE, link, { recursive: true })
    log(`copied     ${link} (symlink unavailable: ${error.message})`)
  }
}

/**
 * Permission policy written into the generated MCP entry.
 *
 * `allow` is the default because delegated work is meant to run unattended;
 * `--permission reject` makes the entry deny every prompt instead, which is what
 * a read-only or untrusted workspace wants. Writing it explicitly means the
 * choice is visible in the config rather than inherited from a default.
 * @returns `allow` or `reject`.
 */
function permissionPolicy() {
  return args.permission === 'reject' ? 'reject' : 'allow'
}

/** Resolve a Node.js binary >= 22 (required by the Harness). */
function resolveNodeBinary() {
  if (process.env.DSH_NODE && fs.existsSync(process.env.DSH_NODE)) return process.env.DSH_NODE
  const major = parseInt(process.versions.node.split('.')[0], 10)
  if (major >= 22) return process.execPath
  const nvmBase = path.join(os.homedir(), '.nvm', 'versions', 'node')
  if (fs.existsSync(nvmBase)) {
    try {
      const versions = fs.readdirSync(nvmBase).filter(v => /^v(2[2-9]|[3-9]\d)/.test(v)).sort().reverse()
      if (versions.length > 0) {
        const candidate = path.join(nvmBase, versions[0], 'bin', 'node')
        if (fs.existsSync(candidate)) return candidate
      }
    } catch {}
  }
  return process.execPath
}

/** All candidate MCP configuration files (Claude Code, Gemini project & global, Windows WSL). */
function mcpTargets(project) {
  const targets = [
    { file: path.join(project, '.mcp.json'), isWindowsHost: false },
    { file: path.join(project, '.agents', 'mcp_config.json'), isWindowsHost: false },
  ]
  const userGemini = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json')
  if (fs.existsSync(path.dirname(userGemini))) {
    targets.push({ file: userGemini, isWindowsHost: false })
  }
  if (process.platform === 'linux' && fs.existsSync('/mnt/c/Users')) {
    try {
      for (const user of fs.readdirSync('/mnt/c/Users')) {
        const winGemini = path.join('/mnt/c/Users', user, '.gemini', 'config', 'mcp_config.json')
        if (fs.existsSync(path.dirname(winGemini))) {
          targets.push({ file: winGemini, isWindowsHost: true })
        }
      }
    } catch {}
  }
  return targets
}

/** Wire the deepseek-offload skill into Gemini/Antigravity global skills directories if present. */
function wireGeminiSkills() {
  const skillSource = path.join(PACKAGE_ROOT, '.agents', 'skills', 'deepseek-offload')
  const geminiRoots = []
  const userGemini = path.join(os.homedir(), '.gemini', 'config', 'skills')
  if (fs.existsSync(path.dirname(userGemini))) geminiRoots.push({ path: userGemini, isWindows: false })
  if (process.platform === 'linux' && fs.existsSync('/mnt/c/Users')) {
    try {
      for (const user of fs.readdirSync('/mnt/c/Users')) {
        const winGemini = path.join('/mnt/c/Users', user, '.gemini', 'config', 'skills')
        if (fs.existsSync(path.dirname(winGemini))) geminiRoots.push({ path: winGemini, isWindows: true })
      }
    } catch {}
  }
  for (const root of geminiRoots) {
    const dest = path.join(root.path, 'deepseek-offload')
    if (fs.existsSync(dest)) {
      log(`unchanged  ${dest} (gemini skill)`)
      continue
    }
    if (args['dry-run']) {
      log(`would install gemini skill to ${dest}`)
      continue
    }
    fs.mkdirSync(root.path, { recursive: true })
    if (root.isWindows) {
      fs.cpSync(skillSource, dest, { recursive: true })
      log(`installed  ${dest} (copy for windows gemini)`)
    } else {
      try {
        fs.symlinkSync(skillSource, dest, 'dir')
        log(`linked     ${dest} -> ${skillSource}`)
      } catch {
        fs.cpSync(skillSource, dest, { recursive: true })
        log(`installed  ${dest} (copy for gemini)`)
      }
    }
  }
}

/** Register the bridge as a stdio MCP server in one agent config file. */
function registerMcpServer(file, project, isWindowsHost = false) {
  let config = {}
  if (fs.existsSync(file)) {
    try {
      config = JSON.parse(readText(file))
    } catch (error) {
      warn(`not touching ${file}: it is not valid JSON (${error.message})`)
      return
    }
  }
  let entry
  if (isWindowsHost) {
    const distro = process.env.WSL_DISTRO_NAME || 'Ubuntu'
    const nodeBin = resolveNodeBinary()
    entry = {
      command: 'wsl.exe',
      args: [
        '-d',
        distro,
        '--cd',
        project,
        '--',
        nodeBin,
        BRIDGE,
      ],
      env: {
        DEEPSEEK_MCP_DEFAULT_CWD: project,
        DEEPSEEK_WORKSPACE_ATTACH: '1',
        DEEPSEEK_MCP_PERMISSION: permissionPolicy(),
      },
    }
  } else {
    entry = {
      command: 'node',
      args: [BRIDGE],
      env: {
        DEEPSEEK_MCP_DEFAULT_CWD: project,
        DEEPSEEK_WORKSPACE_ATTACH: '1',
        DEEPSEEK_MCP_PERMISSION: permissionPolicy(),
      },
    }
  }
  const servers = config.mcpServers ?? {}
  if (JSON.stringify(servers.deepseek) === JSON.stringify(entry)) {
    log(`unchanged  ${file} (deepseek server)`)
    return
  }
  if (args['dry-run']) {
    log(`would register the deepseek server in ${file}`)
    return
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify({ ...config, mcpServers: { ...servers, deepseek: entry } }, null, 2)}\n`)
  log(`registered ${file} (deepseek server)`)
}

/**
 * Add the vision subagent row to the standard preset when it is absent.
 *
 * The preset carries `!!js` expressions and comments that a parse/re-emit round
 * trip would destroy, so the row is inserted as text before a stable anchor.
 */
function addVisionSubagent(dshRoot) {
  const preset = path.join(dshRoot, 'packages', 'preset', 'agent-presets', 'presets', 'standard', 'agent.cordis.yml')
  if (!fs.existsSync(preset)) {
    warn(`no standard preset at ${preset}; skipping the vision subagent`)
    return
  }
  const source = readText(preset)
  if (source.includes('toolName: read_image_vision')) {
    log(`unchanged  ${preset} (read_image_vision already present)`)
    return
  }
  const anchor = '    # Production dsh does not install these optional providers.'
  if (!source.includes(anchor)) {
    warn(`${preset} has no insertion anchor; add the read_image_vision row by hand`)
    return
  }
  const row = [
    '    # A dedicated image reader: a child pinned to the DeepSeek vision model so a',
    '    # session can stay on a text-only model (v4-flash) and still read',
    '    # image files. Fork cannot do this — it inherits the parent\'s model — so this',
    '    # stays on the `spawn` backend with a fixed route. `one-shot` waits for the',
    '    # description inline, and `maxDepth: 1` keeps the reader a leaf (it cannot',
    '    # delegate further).',
    '    - id: tool-subagent-read-image',
    "      name: '@deepseek-ai/dsh-tool-subagent'",
    '      config:',
    '        provider: spawn',
    '        toolName: read_image_vision',
    '        backgroundMode: one-shot',
    '        maxDepth: 1',
    '        agentOptions:',
    `          provider: ${ACP_PROVIDER}`,
    `          model: ${acpModel()}`,
    '        persona: >-',
    '          You are a vision reader. Inspect the image file(s) the task names using the',
    '          read_image tool and report their contents accurately and completely, then stop.',
    '',
    '',
  ].join('\n')
  if (args['dry-run']) {
    log(`would add the read_image_vision subagent to ${preset}`)
    return
  }
  fs.writeFileSync(preset, source.replace(anchor, `${row}${anchor}`))
  log(`patched    ${preset} (read_image_vision subagent)`)
}

/** Remove every managed row, plugin install, project link, and MCP entry. */
function uninstall({ acpPatch, webPatch, pluginDir, mcpFiles, project }) {
  for (const [file, begin, end] of [
    [acpPatch, ACP_BEGIN, ACP_END],
    [acpPatch, CATALOG_BEGIN, CATALOG_END],
    [webPatch, PLUGIN_BEGIN, PLUGIN_END],
  ]) {
    if (!fs.existsSync(file)) {
      log(`skipped    ${file} (absent)`)
      continue
    }
    const source = readText(file)
    if (!source.includes(begin)) {
      log(`skipped    ${file} (no managed row)`)
      continue
    }
    if (args['dry-run']) {
      log(`would clean ${file}`)
      continue
    }
    const kept = stripFencedBlock(source, begin, end).text.trimEnd()
    fs.writeFileSync(file, `${hasRows(kept) ? kept : '[]'}\n`)
    log(`cleaned    ${file}`)
  }
  removePluginInstall(pluginDir)
  for (const { link } of projectLinks(project)) removeOwnedLink(link)
  for (const file of mcpFiles) unregisterMcpServer(file)
  if (args['no-agent-rule'] === true) {
    log('note       project instruction files untouched (--no-agent-rule)')
  } else {
    removeOrchestratorRule(project, { dryRun: args['dry-run'] === true, ruleFiles: ruleFileList() })
  }
  log('note       the GUI keeps its own workspace registrations; this only unwires the package')
}

/** Drop the plugin copy or link under `$DSH_HOME/plugins`. */
function removePluginInstall(destination) {
  if (!fs.existsSync(destination) && readlinkOrNull(destination) === null) {
    log(`skipped    ${destination} (absent)`)
    return
  }
  if (args['dry-run']) {
    log(`would remove ${destination}`)
    return
  }
  fs.rmSync(destination, { recursive: true, force: true })
  log(`removed    ${destination}`)
}

/** The project entries `wireProject` creates, and the ones `uninstall` removes. */
function projectLinks(project) {
  const skill = path.join('.agents', 'skills', 'deepseek-offload')
  const entry = subpath => ({
    link: path.join(project, skill, subpath),
    target: path.join(PACKAGE_ROOT, skill, subpath),
  })
  return [
    { link: path.join(project, '.agents', 'mcp-deepseek', 'server.cjs'), target: path.join(PACKAGE_ROOT, '.agents', 'mcp-deepseek', 'server.cjs') },
    // The bridge requires its git write guard as a sibling, so the guard is a
    // project entry of its own rather than part of a linked directory.
    { link: path.join(project, '.agents', 'mcp-deepseek', 'git-guard.cjs'), target: path.join(PACKAGE_ROOT, '.agents', 'mcp-deepseek', 'git-guard.cjs') },
    // The model policy (no deepseek-v4-pro) is required by the bridge and the runner alike.
    { link: path.join(project, '.agents', 'mcp-deepseek', 'model-policy.cjs'), target: path.join(PACKAGE_ROOT, '.agents', 'mcp-deepseek', 'model-policy.cjs') },
    { link: path.join(project, '.agents', 'dsh-workspace-attach'), target: path.join(PACKAGE_ROOT, '.agents', 'dsh-workspace-attach') },
    // `SKILL.md` is what makes the directory a skill the calling agent loads,
    // and `session-tail.mjs` is the tailer every doc tells the reader to run.
    // The directory is entered rather than linked whole so a project keeping
    // its own `SKILL.md` still gains the rest.
    entry('SKILL.md'),
    entry(path.join('scripts', 'dsh-offload.mjs')),
    entry(path.join('scripts', 'deepseek-offload.mjs')),
    entry(path.join('scripts', 'session-tail.mjs')),
    entry(path.join('scripts', 'lib')),
    entry('references'),
  ]
}

/**
 * Remove one project entry, but only when it resolves into this package —
 * a project file that merely sits at the same path is never deleted.
 * @param link - absolute path inside the project.
 */
function removeOwnedLink(link) {
  const target = readlinkOrNull(link)
  if (target === null) return
  const resolved = path.resolve(path.dirname(link), target)
  const owned = resolved === path.resolve(PACKAGE_ROOT) || resolved.startsWith(`${path.resolve(PACKAGE_ROOT)}${path.sep}`)
  if (!owned) return
  if (args['dry-run']) {
    log(`would remove ${link}`)
    return
  }
  fs.rmSync(link, { force: true })
  log(`removed    ${link}`)
}

/** Drop the bridge entry from one agent config file. */
function unregisterMcpServer(file) {
  if (!fs.existsSync(file)) return
  let config
  try {
    config = JSON.parse(readText(file))
  } catch {
    return
  }
  if (config.mcpServers?.deepseek === undefined) return
  if (args['dry-run']) {
    log(`would unregister the deepseek server from ${file}`)
    return
  }
  delete config.mcpServers.deepseek
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`)
  log(`unregistered ${file} (deepseek server)`)
}

/** Run the runner's doctor — the post-install smoke test. */
function verify(project, home) {
  if (args['dry-run']) {
    log('dry run — nothing verified')
    return
  }
  const doctor = spawnSync(process.execPath, [RUNNER, 'doctor'], {
    cwd: project,
    env: { ...process.env, DSH_HOME: home },
    encoding: 'utf8',
  })
  const output = `${doctor.stdout ?? ''}${doctor.stderr ?? ''}`.trim()
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ package: PACKAGE_ROOT, project, home, ok: doctor.status === 0, doctor: output }, null, 2)}\n`)
  } else {
    log('')
    log(output)
    log('')
  }
  if (doctor.status !== 0) {
    warn('doctor reported a failure above; jobs still run, but grouping or the model pin may need attention')
  }
}

/** Read a file, treating "absent" as empty. */
function readText(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
}

/**
 * Whether patch text still carries a loader row. A comments-only patch file
 * parses as an empty document, which the Harness rejects — so every writer here
 * falls back to the literal empty array instead.
 */
function hasRows(text) {
  return text.split('\n').some(line => line.trim() !== '' && !line.trim().startsWith('#'))
}

/** Print a fatal error and exit non-zero. */
function fail(message) {
  warn(message)
  process.exit(1)
}
