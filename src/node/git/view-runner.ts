/** Restrictions shared by every Git command in the temporary Jujutsu view. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { devNull } from 'node:os'
import { VcsError } from '../../core/errors.js'
import type { CommandResult, RunOptions } from '../command.js'

type Run = (args: string[], options: RunOptions) => Promise<CommandResult>

const filterCache = new AsyncLocalStorage<Map<string, Promise<string[]>>>()

/** Memoize filter discovery strictly for the duration of one clamped temporary-view read. */
export function withGitViewFilterCache<T>(fn: () => Promise<T>): Promise<T> {
  return filterCache.run(new Map(), fn)
}

// Require Git to understand --no-lazy-fetch even on a host where an unknown
// environment variable would be silently ignored. Disallow all transports too.
const LOCAL = [
  '--no-pager', '--no-lazy-fetch', '--no-replace-objects',
  '-c', `core.hooksPath=${devNull}`, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
  '-c', 'submodule.recurse=false', '-c', 'status.submoduleSummary=false', '-c', 'diff.submodule=short',
  '-c', 'diff.autoRefreshIndex=false', '-c', 'log.showSignature=false',
]
const ENV = {
  GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
  GIT_ASKPASS: undefined, SSH_ASKPASS: undefined, GIT_EXTERNAL_DIFF: undefined,
  GIT_TRACE: '0', GIT_TRACE_PERFORMANCE: '0', GIT_TRACE_SETUP: '0', GIT_TRACE_PACK_ACCESS: '0',
  GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0',
}

const READS = new Set([
  'version', '--version', 'rev-parse', 'rev-list', 'merge-base', 'show-ref', 'for-each-ref', 'check-ref-format',
  'check-attr', 'check-ignore', 'ls-files', 'ls-tree', 'status',
])

// Exclude the metadata at traversal time. Dropping search hits afterwards still
// lets a large operation store crowd real files out of the bounded result.
const EXCLUSIONS = ['.git', '.jj'].flatMap(name => [`:(exclude,glob,icase)**/${name}`, `:(exclude,glob,icase)**/${name}/**`])

/** Callers build fixed argv and validate operands. Limit shared helpers to their read forms here too. */
function readCommand(command: string, args: string[]): boolean {
  const end = args.indexOf('--')
  const options = end < 0 ? args : args.slice(0, end)
  switch (command) {
    case 'worktree': return args[0] === 'list'
    case 'remote': return args.length === 0
    case 'symbolic-ref': return args.at(-1) === 'HEAD' && args.slice(0, -1).every(arg => arg === '-q' || arg === '--short')
    case 'config': return options.some(arg => ['--get', '--get-regexp', '--get-all', '--list'].includes(arg))
    case 'hash-object': return !options.some(arg => /^-[^-]*w/u.test(arg))
    case 'cat-file': return !options.some(arg => arg === '--filters' || arg === '--textconv')
    case 'grep': return !options.some((arg, i) => options[i - 1] !== '-e'
      && /^(?:-O|--open-files-in-pager|--recurse-submodules|--textconv)/u.test(arg))
    case 'diff': case 'diff-tree': case 'log': case 'show':
      return !options.some(arg => /^--(?:output|ext-diff|textconv|show-signature)(?:=|$)/u.test(arg))
    default: return READS.has(command)
  }
}

/**
 * A worktree read can run clean/process even with --no-ext-diff and --no-textconv.
 * Ask Git for names only, including conditional includes and global LFS settings.
 * Recheck on every conversion so one checkout cannot inherit another's drivers.
 * Keep the rest of the configuration (in particular global ignore rules) intact.
 */
async function queryDisableFilters(run: Run, { cwd, signal }: RunOptions): Promise<string[]> {
  const result = await run([...LOCAL, 'config', '--includes', '-z', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process)$'],
    { cwd, signal, env: ENV, maxBytes: 8192 })
  if (!result.lossy && result.exitCode === 1 && !result.stdout) return []
  const drivers = new Set<string>()
  const unavailable = () => new VcsError('worktree-protected', 'The working tree filters could not be disabled.')
  if (result.lossy || result.exitCode !== 0 || !result.stdout.endsWith('\0')) throw unavailable()
  for (const key of result.stdout.slice(0, -1).split('\0')) {
    // A key with '=' cannot be passed to -c, and lossy names cannot be overridden reliably.
    const driver = /^(filter\.[^=\ufffd\r\n]+)\.(clean|smudge|process)$/u.exec(key)?.[1]
    if (!driver) throw unavailable()
    drivers.add(driver)
  }
  return [...drivers].flatMap(name => ['-c', `${name}.clean=`, '-c', `${name}.smudge=`, '-c', `${name}.process=`, '-c', `${name}.required=false`])
}

async function disableFilters(run: Run, options: RunOptions): Promise<string[]> {
  const cache = filterCache.getStore()
  if (cache === undefined) return queryDisableFilters(run, options)
  options.signal?.throwIfAborted()
  const cached = cache.get(options.cwd)
  if (cached !== undefined) return cached
  const pending = queryDisableFilters(run, options).catch(error => {
    if (cache.get(options.cwd) === pending) cache.delete(options.cwd)
    throw error
  })
  cache.set(options.cwd, pending)
  return pending
}

/** Recognize the engine's read forms without mistaking a branch or path for the command. */
export function parseGitRead(argv: string[]): { command: string, args: string[] } | undefined {
  let start = 0
  while (argv[start] === '--no-pager' || argv[start] === '--no-replace-objects') start++
  const command = argv[start]
  const args = argv.slice(start + 1)
  return readCommand(command, args) ? { command, args } : undefined
}

/** Run a read with a fixed environment, including during repository discovery and subscription setup. */
export async function readGitLocally(run: Run, argv: string[], options: RunOptions): Promise<CommandResult> {
  const read = parseGitRead(argv)
  if (!read) throw new VcsError('forbidden', 'This Git operation is unavailable in the read-only view.')
  const { command, args } = read

  const flags: string[] = []
  if (command === 'log' || command === 'show') flags.push('--no-show-signature', '--no-notes')
  if (command === 'diff' || command === 'diff-tree' || command === 'log' || command === 'show') flags.push('--no-ext-diff', '--no-textconv')
  if (command === 'grep') flags.push('--no-textconv', '--no-recurse-submodules')
  if (command === 'status' || command === 'diff') flags.push('--ignore-submodules=dirty')

  if (command === 'grep' || command === 'status' || (command === 'ls-files' && args.includes('--others'))
    || (command === 'diff' && args.includes('--numstat'))) {
    if (!args.includes('--')) args.push('--')
    args.push(...EXCLUSIONS)
  }
  const converts = command === 'status' || command === 'diff' || command === 'hash-object' || command === 'grep'
    || (command === 'ls-files' && args.includes('--modified'))
  const filters = converts ? await disableFilters(run, options) : []
  const result = await run([...LOCAL, ...filters, command, ...flags, ...args], { ...options, env: ENV })
  if (result.exitCode === 128 && /bad file|could not get object info|unable to read [0-9a-f]{40}|bad object|unable to read tree/iu.test(result.stderr)) {
    throw new VcsError('not-found', 'The object is unavailable locally.')
  }
  return result
}
