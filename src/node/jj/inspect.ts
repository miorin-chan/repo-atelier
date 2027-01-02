/** Read the same operation and the effective protection rules across workspaces. */
import { isRecord, outputTooLarge, VcsError } from '../../core/errors.js'
import type { NameQuery } from '../../core/protocol.js'
import type { JujutsuRunner } from './runner.js'

export function unavailable(): VcsError {
  return new VcsError('worktree-protected', 'Could not verify the complete workspace history.')
}

export async function readAt(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, args: string[]) {
  const result = await runner.run(['--ignore-working-copy', `--at-op=${op}`, ...args], { cwd: root, signal })
  if (result.lossy) throw outputTooLarge()
  if (result.exitCode !== 0) throw unavailable()
  return result.stdout.trimEnd()
}

export function recordOf(line: string) {
  let value: unknown
  try { value = JSON.parse(line) } catch { throw unavailable() }
  if (!isRecord(value)) throw unavailable()
  return value
}

export function records(data: string) {
  return data ? data.split('\n').map(recordOf) : []
}

// `jj git clone` pins trunk() to a remote bookmark. Only @git follows local Git exports.
const remoteBookmark = /^(?:[\w/]+(?:[.+-][\w/]+)*|"[^"\\]+")@(?!git$)\w+(?:[.-]\w+)*$/u

// For unions of positive selectors, a strict advance preserves every old
// protected ancestor. The only possible additions are the target's mutable
// ancestors. Reject expressions (e.g. latest, difference, custom aliases)
// where adding a name could instead remove protection or affect another line.
function protects(data: string, effective: string, input?: NameQuery): boolean | undefined {
  const aliases = recordOf(effective)
  let expression: string | undefined
  for (const { name, value, source } of records(data)) {
    if (typeof name !== 'string' || typeof value !== 'string' || typeof source !== 'string') return undefined
    const key = name.slice('revset-aliases.'.length).replace(/^"|"$/gu, '')
    if (aliases[key] !== value) return undefined
    delete aliases[key]
    if (key === 'trunk()' && source === 'repo' && remoteBookmark.test(value)) continue
    if (name === 'revset-aliases."immutable_heads()"') expression = value
    else if (source !== 'default' && /^revset-aliases\."?\s*(?:trunk|builtin_immutable_heads|bookmarks|tags|root|none|visible_heads|commit_id|exactly|working_copies|present|immutable_heads|at_operation|remote_bookmarks|remote_tags|empty|description|untracked_remote_bookmarks|untracked_remote_tags|latest)\s*\(/u.test(name)) return undefined
  }
  if (!expression || Object.keys(aliases).length) return undefined
  let matches = false
  for (const term of expression.split('|').map(item => item.trim())) {
    if (!input && /^commit_id\((?:[0-9a-f]{40}|[0-9a-f]{64})\)$/u.test(term)) continue
    if (/^(?:root|none|trunk|untracked_remote_bookmarks|untracked_remote_tags)\(\)$/u.test(term)) continue
    if (term === 'builtin_immutable_heads()') {
      matches ||= input?.action === 'tag'
      continue
    }
    const selector = /^(tags|bookmarks)\(\s*(?:(?:(exact|glob):)?"([\p{L}\p{N}._+/*-]+)")?\s*\)$/u.exec(term)
    if (!selector) return undefined
    const pattern = selector[3]
    if (!input || (selector[1] === 'tags') !== (input.action === 'tag')) continue
    if (!pattern) matches = true
    else if (selector[2] !== 'exact' && pattern.endsWith('*') && pattern.indexOf('*') === pattern.length - 1) {
      matches ||= input.name.startsWith(pattern.slice(0, -1))
    } else if (pattern.includes('*')) return undefined
    else matches ||= pattern === input.name
  }
  return matches
}

const DETACHED_OP_PREFIX = /Operation left uncommitted because --no-integrate-operation was requested: ([a-f0-9]{12,128})\s*$/u

/** Extract the uncommitted operation id prefix reported by `--no-integrate-operation`. */
export function parseDetachedOpPrefix(stderr: string): string | undefined {
  return DETACHED_OP_PREFIX.exec(stderr)?.[1]
}

/** Run a candidate JJ command without integrating its operation, returning the detached op prefix on success. */
export async function runDetachedCandidate(
  runner: JujutsuRunner,
  root: string,
  op: string,
  args: string[],
  signal: AbortSignal,
): Promise<string | null> {
  const result = await runner.run(['--ignore-working-copy', `--at-op=${op}`, '--no-integrate-operation', ...args], { cwd: root, signal })
  const prefix = parseDetachedOpPrefix(result.stderr)
  return result.exitCode === 0 && !result.lossy && prefix !== undefined ? prefix : null
}

/** Unknown rules may protect new merges, heads, or working copies even without a name change. */
export async function readProtection(runner: JujutsuRunner, root: string, signal: AbortSignal, op: string, input?: NameQuery) {
  // Conditional configuration may give `log` a different policy from
  // `config list`. Refuse a mismatch or aliases shadowing our read templates.
  const [templates, config, effective] = await Promise.all([
    readAt(runner, root, signal, op, ['config', 'list', 'template-aliases', '-T', 'self.name() ++ "\\n"']),
    readAt(runner, root, signal, op, ['config', 'list', '--include-defaults', 'revset-aliases', '-T', 'json(self) ++ "\\n"']),
    readAt(runner, root, signal, op, ['log', '-G', '-r', '@', '-T', 'json(config("revset-aliases"))']),
  ])
  const overrides = /^template-aliases\."?\s*(?:json|if|config|self|name|remote|target|change_id|commit_id|added_targets|normal_target|conflict|current_workspace|present|description|root|empty|id)\b/mu
  return overrides.test(templates) ? undefined : protects(config, effective, input)
}
