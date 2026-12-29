/**
 * One version's file tree, as `vcs.tree` and `vcs.tree-search` answer it.
 *
 * The file layer reads a repository one directory at a time: opening a
 * directory lists its direct children, so even a tree of many thousands of
 * files costs one level per click. A directory whose only child is another
 * directory folds into one row (`src/client/detail`), the way the change tree
 * draws chains, so the Host reads that chain ahead and names it as one entry.
 * Search is the other way into a deep tree: it matches every path of the
 * version in memory, never on a command line.
 */

import { DIFF_MAX_BYTES, parseUnifiedDiff } from './diff.js'
import type { DiffHunk } from './diff.js'

/** Where a tree is read from. A stash's tree joins its tracked and untracked parts. */
export type TreeScope = 'worktree' | 'commit' | 'stash'

/** The scopes the tree routes accept. */
export const TREE_SCOPES: ReadonlySet<string> = new Set<TreeScope>(['worktree', 'commit', 'stash'])

/** Direct children one listing returns before it is cut short. */
export const TREE_ENTRY_MAX = 1_000

/** Directories one chain folds into a single row. */
export const TREE_CHAIN_MAX = 16

/** Paths one search scans, and the matches it returns. */
export const SEARCH_SCAN_MAX = 100_000
export const SEARCH_RESULT_MAX = 200

/** Longest query a search accepts, in characters. */
export const SEARCH_QUERY_MAX = 200

/** One version of a repository: its working tree, a commit, or a stash. */
export interface TreeVersion {
  scope: TreeScope
  /** Commit or stash id, for a revision scope. */
  rev?: string | null
}

/** One validated tree request. */
export interface TreeTarget extends TreeVersion {
  /** Repository-relative directory with a trailing slash, or the empty string for the root. */
  path: string
  /** Whether a working tree lists ignored entries too, marked as such. */
  ignored?: boolean
}

/**
 * One file's changes between two versions, as `vcs.compare` answers it. The
 * hunks carry no context: they only say which lines moved, so a reading
 * position can follow the file from one version to the other.
 */
export type VersionComparison =
  | { kind: 'text', path: string, hunks: DiffHunk[] }
  | { kind: 'binary' | 'oversized' | 'missing', path: string }

/**
 * Read one file's diff output as a comparison. A side without the file is
 * `missing`: a line number has nowhere to go.
 */
export function readComparison(
  path: string, output: { stdout: string, lossy: boolean }, binary: (text: string) => boolean,
): VersionComparison {
  if (output.lossy || output.stdout.length > DIFF_MAX_BYTES) return { kind: 'oversized', path }
  if (binary(output.stdout)) return { kind: 'binary', path }
  const parsed = parseUnifiedDiff(output.stdout)
  if (!parsed.before || !parsed.after) return { kind: 'missing', path }
  return { kind: 'text', path, hunks: parsed.hunks }
}

/** One direct child of a listed directory. */
export interface TreeEntry {
  /** The name drawn on the row; a folded directory chain reads `a/b/c`. */
  name: string
  /** Repository-relative path; a directory's ends with `/`. */
  path: string
  type: 'dir' | 'file' | 'symlink' | 'submodule'
  executable?: true
  /** An unresolved Jujutsu conflict. */
  conflict?: true
  /** The backend ignores the entry; listed only on request. */
  ignored?: true
  /** Blob bytes, where the backend reports them cheaply. */
  size?: number
  /** The commit a submodule records, when known. */
  commit?: string
}

/** One directory's children. A directory absent from the version is an answer, not an error. */
export type TreeListing =
  | { kind: 'dir', path: string, entries: TreeEntry[], total: number, truncated: boolean }
  | { kind: 'missing', path: string }

/** One search's answer. */
export interface TreeSearchAnswer {
  matches: string[]
  /** Paths compared; at most {@link SEARCH_SCAN_MAX}. */
  scanned: number
  /** True when the version holds more paths than the scan read. */
  truncated: boolean
}

/** One file a recursive listing reports, before it folds into direct children. */
export interface TreeFile {
  path: string
  type: TreeEntry['type']
  executable?: boolean
  conflict?: boolean
  size?: number
  commit?: string
}

/** Directories first, then by name in code-unit order, the order the change tree draws. */
export function compareTreeEntries(a: TreeEntry, b: TreeEntry): number {
  const dir = Number(b.type === 'dir') - Number(a.type === 'dir')
  if (dir !== 0) return dir
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

/**
 * Parse a directory request: the root is the empty string, any other
 * directory a repository-relative path with one trailing slash. Returns the
 * directory without its slash, or undefined when the value is not one.
 */
export function parseTreeDir(raw: unknown, validate: (path: unknown) => string | undefined): string | undefined {
  if (raw === '') return ''
  if (typeof raw !== 'string' || !raw.endsWith('/')) return undefined
  return validate(raw.slice(0, -1))
}

/** The directory prefix of a path below `dir`, with its trailing slash. */
function prefixOf(dir: string): string {
  return dir === '' ? '' : `${dir}/`
}

/** The entries a listing shows: sorted, and cut to the listing cap. */
export function shownEntries(entries: readonly TreeEntry[]): TreeEntry[] {
  return [...entries].sort(compareTreeEntries).slice(0, TREE_ENTRY_MAX)
}

/** One directory's answer from the entries it shows and the children it has. */
export function finishListing(dir: string, shown: readonly TreeEntry[], total = shown.length): TreeListing {
  return {
    kind: 'dir',
    path: prefixOf(dir),
    entries: shownEntries(shown),
    total,
    truncated: total > TREE_ENTRY_MAX,
  }
}

/** One directory's direct children as plain records, keyed by name. */
interface Level {
  dirs: Set<string>
  files: TreeFile[]
}

/** Fold a recursive file list below `dir` into the direct children of each directory. */
function levels(dir: string, files: readonly TreeFile[]): Map<string, Level> {
  const byDir = new Map<string, Level>()
  const levelOf = (path: string) => {
    let level = byDir.get(path)
    if (level === undefined) {
      level = { dirs: new Set(), files: [] }
      byDir.set(path, level)
    }
    return level
  }
  const prefix = prefixOf(dir)
  for (const file of files) {
    if (!file.path.startsWith(prefix) || file.path === prefix) continue
    const parts = file.path.slice(prefix.length).split('/')
    let parent = dir
    for (const part of parts.slice(0, -1)) {
      const child = parent === '' ? part : `${parent}/${part}`
      levelOf(parent).dirs.add(child)
      parent = child
    }
    levelOf(parent).files.push(file)
  }
  return byDir
}

/** The last segment of a path. */
function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/** The entry one recorded file becomes. */
function fileEntry(file: TreeFile): TreeEntry {
  return {
    name: baseName(file.path),
    path: file.path,
    type: file.type,
    ...file.executable === true ? { executable: true as const } : {},
    ...file.conflict === true ? { conflict: true as const } : {},
    ...file.size === undefined ? {} : { size: file.size },
    ...file.commit === undefined ? {} : { commit: file.commit },
  }
}

/**
 * The direct children of `dir` from every file below it, with each
 * single-directory chain folded into one entry. A backend that lists files
 * recursively (Jujutsu, a search index) reads the whole chain in one pass.
 * Returns missing when nothing lies below `dir`.
 */
export function listFromFiles(dir: string, files: readonly TreeFile[]): TreeListing {
  const byDir = levels(dir, files)
  const top = byDir.get(dir)
  if (top === undefined) return { kind: 'missing', path: prefixOf(dir) }
  const chain = (start: string): TreeEntry => {
    let path = start
    let name = baseName(start)
    for (let depth = 1; depth < TREE_CHAIN_MAX; depth += 1) {
      const level = byDir.get(path)
      if (level === undefined || level.files.length > 0 || level.dirs.size !== 1) break
      const [only] = level.dirs
      name = `${name}/${baseName(only)}`
      path = only
    }
    return { name, path: `${path}/`, type: 'dir' }
  }
  const entries = [...[...top.dirs].map(dir => ({ name: baseName(dir), path: `${dir}/`, type: 'dir' as const })), ...top.files.map(fileEntry)]
  const shown = shownEntries(entries).map(entry => (entry.type === 'dir' ? chain(entry.path.slice(0, -1)) : entry))
  return finishListing(dir, shown, entries.length)
}

/**
 * Cut folded chains that skip over something the backend does not record.
 * `extra` names the unrecorded directories inside one directory of a chain,
 * other than the one the chain continues with.
 */
export async function unfoldChains(
  entries: readonly TreeEntry[], extra: (dir: string, next: string) => Promise<boolean>,
): Promise<TreeEntry[]> {
  const cut = async (entry: TreeEntry): Promise<TreeEntry> => {
    const names = entry.name.split('/')
    if (entry.type !== 'dir' || names.length === 1) return entry
    const base = entry.path.slice(0, -entry.name.length - 1)
    for (let depth = 1; depth < names.length; depth += 1) {
      const name = names.slice(0, depth).join('/')
      if (await extra(`${base}${name}/`, names[depth])) return { ...entry, name, path: `${base}${name}/` }
    }
    return entry
  }
  return Promise.all(entries.map(cut))
}

/**
 * Fold single-directory chains for a backend that lists one directory at a
 * time: `readLevels` lists the direct children of several directories at
 * once, and each round reads one level deeper for the chains still open.
 */
export async function foldChains(
  entries: readonly TreeEntry[],
  readLevels: (dirs: readonly string[]) => Promise<Map<string, readonly TreeEntry[]> | null>,
): Promise<TreeEntry[]> {
  const folded = new Map(entries.map(entry => [entry.path, entry]))
  // Each open chain: the entry it started from and the directory read next.
  let open = entries.filter(entry => entry.type === 'dir').map(entry => ({ start: entry.path, at: entry.path }))
  for (let depth = 1; depth < TREE_CHAIN_MAX && open.length > 0; depth += 1) {
    const read = await readLevels(open.map(chain => chain.at))
    if (read === null) break
    open = open.flatMap(chain => {
      const children = read.get(chain.at)
      if (children === undefined || children.length !== 1 || children[0].type !== 'dir') return []
      const entry = folded.get(chain.start)!
      const [only] = children
      folded.set(chain.start, { ...entry, name: `${entry.name}/${only.name}`, path: only.path })
      return [{ start: chain.start, at: only.path }]
    })
  }
  return [...folded.values()]
}

/**
 * Match paths against a query: a case-insensitive substring, where a match
 * in the file name ranks before a match elsewhere in the path, then by path.
 */
export function searchPaths(paths: Iterable<string>, query: string, scanMax = SEARCH_SCAN_MAX): TreeSearchAnswer {
  const needle = query.toLocaleLowerCase('en-US')
  const named: string[] = []
  const pathed: string[] = []
  let scanned = 0
  let truncated = false
  for (const path of paths) {
    if (scanned >= scanMax) {
      truncated = true
      break
    }
    scanned += 1
    const lower = path.toLocaleLowerCase('en-US')
    if (!lower.includes(needle)) continue
    if (baseName(lower).includes(needle)) named.push(path)
    else pathed.push(path)
  }
  const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  return {
    matches: [...named.sort(byPath), ...pathed.sort(byPath)].slice(0, SEARCH_RESULT_MAX),
    scanned,
    truncated,
  }
}
