/**
 * The panel with one repository in the fake DOM, for tests of the file layer.
 * A fake Host serves a working tree whose files can be read, saved, and
 * organized, and a plain object stands in for the editor, which needs a real
 * layout.
 */

import { GIT_CAPABILITIES } from '../../dist/core/capabilities.js'
import { isAtOrBelow, movedPath, plainPath } from '../../dist/core/files.js'
import { fakeStorage, loadClientModule, t, textOf, withHarness } from './keyboard-harness.mts'
import type { FakeElement, Harness } from './keyboard-harness.mts'

const HEAD = 'b'.repeat(40)
const ROOT = 'a'.repeat(40)

/** One directory of a set of files, as the Host lists it: directories first. */
function listing(paths: string[], dir: string) {
  const children = new Map<string, { name: string; path: string; type: 'dir' | 'file' }>()
  for (const path of paths) {
    if (!path.startsWith(dir) || path === dir) continue
    const [name, ...rest] = path.slice(dir.length).split('/')
    const child = rest.length > 0 ? `${dir}${name}/` : `${dir}${name}`
    children.set(child, { name, path: child, type: rest.length > 0 ? 'dir' : 'file' })
  }
  const rank = (entry: { type: 'dir' | 'file' }) => (entry.type === 'dir' ? 0 : 1)
  return [...children.values()].sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : 1))
}

/** A repository with a dirty working tree and two commits, served by a fake Host that records its reads and saves. */
export function fakeHost(overrides: Record<string, any> = {}) {
  const reads: Record<string, any[]> = { tree: [], file: [], edit: [], search: [], content: [], compare: [] }
  const saves: any[] = []
  const actions: any[] = []
  const state: {
    capabilities: typeof GIT_CAPABILITIES
    unstaged: any[]
    disk: Record<string, [string, number]>
    refuseEdit: string | null
    refuseSave: string | null
    dirs: string[]
    unrecorded: string[]
    ignored: string[]
    refuseAction: [string, string?] | null
    matches: string[]
    lines: any[]
    compare: Record<string, any>
    [key: string]: any
  } = {
    capabilities: GIT_CAPABILITIES,
    unstaged: [
      { path: 'README.md', status: 'M', added: 1, deleted: 1 }, { path: 'src/a.js', status: 'M', added: 1, deleted: 1 },
      { path: 'src/gone.js', status: 'D', added: 0, deleted: 2 },
    ],
    /** The files on disk: their text and version. */
    disk: { 'README.md': ['one\ntwo\n', 1], 'src/a.js': ['one\ntwo\nthree\n', 1], 'src/b.js': ['b\n', 1], 'src/deep/x.js': ['x\n', 1] },
    /** An error code the next reads or saves of a file for editing answer with. */
    refuseEdit: null,
    refuseSave: null,
    /** Empty directories, and what the Host says of the next actions on files. */
    dirs: [],
    unrecorded: [],
    ignored: [],
    refuseAction: null,
    matches: ['src/deep/x.js', 'src/a.js'],
    lines: [{ path: 'src/a.js', hits: [{ line: 1, text: 'one' }, { line: 3, text: 'three ones' }] }, { path: 'src/b.js', hits: [{ line: 7, text: 'ONE' }] }],
    compare: { kind: 'text', path: '', hunks: [] },
    ...overrides,
  }
  const json = (body: unknown, status = 200) => ({ ok: status < 400, status, async json() { return body } })
  const refuse = (code: string, path?: string) => json({ error: { code, message: 'refused', ...path === undefined ? {} : { path } } }, 409)
  const trash = new Map<string, Array<[string, [string, number]]>>()
  const paths = () => [...Object.keys(state.disk), ...state.dirs]
  /** Carry out one action on the files, by the Host's rules. */
  const organize = (action: any) => {
    if (state.refuseAction !== null) return refuse(...state.refuseAction)
    const taken = (path: string) => paths().some(known => plainPath(known) === plainPath(path))
    const put = (path: string) => {
      if (path.endsWith('/')) state.dirs.push(path)
      else state.disk[path] = ['', 1]
    }
    const move = (moves: Array<{ from: string; to: string }>) => {
      const occupied = moves.find(({ to }) => taken(to))
      if (occupied !== undefined) return refuse('file-exists', plainPath(occupied.to))
      state.disk = Object.fromEntries(Object.entries(state.disk).map(([path, file]) => [movedPath(path, moves), file]))
      return undefined
    }
    if (action.action === 'create') {
      if (taken(action.path)) return refuse('file-exists', plainPath(action.path))
      put(action.path)
      return json({ outcome: 'done', undo: { kind: 'create', path: action.path, version: action.path.endsWith('/') ? null : 'v1', dirs: [] } })
    }
    if (action.action === 'move') {
      return move(action.moves) ?? json({ outcome: 'done', undo: { kind: 'move', moves: action.moves.map(({ from, to }: { from: string; to: string }) => ({ from: to, to: from })), dirs: [] } })
    }
    if (action.action === 'delete') {
      const within = (path: string) => action.paths.some((target: string) => isAtOrBelow(path, target))
      const unrecorded = state.unrecorded.filter(within)
      if (action.ask === 'always' || (action.ask === 'unrecorded' && unrecorded.length > 0)) {
        return json({ outcome: 'confirm', unrecorded: { paths: unrecorded, total: unrecorded.length, more: false } })
      }
      const id = `${trash.size}-0123456789abcdef`
      const entries = Object.entries(state.disk)
      trash.set(id, entries.filter(([path]) => within(path)))
      state.disk = Object.fromEntries(entries.filter(([path]) => !within(path)))
      return json({ outcome: 'done', undo: { kind: 'delete', id } })
    }
    const { undo } = action
    if (undo.kind === 'delete') Object.assign(state.disk, Object.fromEntries(trash.get(undo.id) ?? []))
    else if (undo.kind === 'create') {
      delete state.disk[undo.path]
      state.dirs = state.dirs.filter(dir => dir !== undo.path)
    } else return move(undo.moves) ?? json({ outcome: 'undone' })
    return json({ outcome: 'undone' })
  }
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const query = new URL(url, 'http://127.0.0.1')
    const param = (name: string) => query.searchParams.get(name)
    const path = param('path') ?? ''
    switch (query.pathname) {
      case '/api/vcs.repositories':
        return json({ cwd: '/repo', truncated: false, repositories: [{ path: '/repo', name: 'repo', enclosing: true, vcs: 'git', capabilities: state.capabilities }] })
      case '/api/vcs.status':
        return json({
          repo: { path: '/repo', name: 'repo' }, vcs: 'git', capabilities: state.capabilities, defaultNode: 'worktree',
          branch: { name: 'main', oid: HEAD, detached: false, unborn: false, upstream: null, ahead: 0, behind: 0 },
          groups: { staged: [], unstaged: state.unstaged, untracked: [] }, total: state.unstaged.length, truncated: false,
        })
      case '/api/vcs.log':
        return json({ truncated: false, nextSkip: null, commits: [HEAD, ROOT].map((sha, at) => ({
          sha, parents: at === 0 ? [ROOT] : [], refs: at === 0 ? [{ name: 'main', kind: 'branch', current: true }] : [],
          author: 'Ada', authorTime: 1_700_000_000_000 - at, subject: at === 0 ? 'second' : 'first',
        })) })
      case '/api/vcs.commit':
        return json({ truncated: false, commit: {
          sha: param('sha'), parents: [], refs: [], author: 'Ada', authorTime: 0, committer: 'Ada', committerTime: 0, subject: 's', message: '',
          files: [{ path: 'src/a.js', status: 'M', added: 1, deleted: 1 }],
        } })
      case '/api/vcs.tree': {
        reads.tree.push([param('scope'), path])
        const hidden = param('ignored') === '1' ? state.ignored : []
        const entries = [...listing(paths(), path), ...listing(hidden, path).map(entry => ({ ...entry, ignored: true }))]
        return json({ kind: 'dir', path, total: entries.length, truncated: false, entries })
      }
      case '/api/vcs.tree-search':
        reads.search.push(param('query'))
        return json({ matches: state.matches, scanned: 6, truncated: false })
      case '/api/vcs.content-search':
        reads.content.push([param('scope'), param('query')])
        return json({ files: state.lines, truncated: false })
      case '/api/vcs.files': {
        const { scopeId: _scopeId, repo: _repo, ...action } = JSON.parse(String(init?.body))
        actions.push(action)
        return organize(action)
      }
      case '/api/vcs.file':
        reads.file.push([param('scope'), path])
        return json({ kind: 'text', path, text: 'old one\nold two\n', lines: 2, oid: 'f'.repeat(40) })
      case '/api/vcs.compare':
        reads.compare.push([param('baseScope'), param('scope'), path])
        return json({ ...state.compare, path })
      case '/api/vcs.edit': {
        if (init?.method !== 'POST') {
          reads.edit.push(path)
          if (state.refuseEdit !== null) return refuse(state.refuseEdit)
          const file = state.disk[path]
          return file === undefined ? json({ error: { code: 'not-found', message: 'gone' } }, 404)
            : json({ path, text: file[0], lineEnding: 'crlf', version: `v${file[1]}` })
        }
        const { scopeId: _scopeId, repo: _repo, ...body } = JSON.parse(String(init.body))
        saves.push(body)
        if (state.refuseSave !== null) return refuse(state.refuseSave)
        state.disk[body.path] = [body.text, (state.disk[body.path]?.[1] ?? 0) + 1]
        return json({ path: body.path, version: `v${state.disk[body.path][1]}` })
      }
      default:
        return json({
          kind: 'text', path, before: true, after: true,
          hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 2, lines: [' one', '-zwei', '-drei', '+two'] }],
        })
    }
  }) as typeof fetch
  return { reads, saves, actions, state, fetchImpl }
}

interface FakeEditor {
  options: any
  disk: string
  comparing: any
  at: number
  finding: boolean
  destroyed: boolean
  text: () => string
  setDisk: (disk: string) => void
  replace: (next: string) => void
  configure: (settings: Record<string, unknown>) => void
  compare: (other: any) => void
  position: () => { line: number; top: number }
  showLine: (line: number) => void
  focus: () => void
  closeSearch: () => boolean
  destroy: () => void
}

/** An editor without a layout: it holds the text and records what it was told. */
function fakeEditors(harness: Harness) {
  const editors: FakeEditor[] = []
  globalThis.__TEST_EDITOR__ = (options: any) => {
    let text: string = options.text
    const editor: FakeEditor = {
      options, disk: options.text, comparing: null, at: 1, finding: false, destroyed: false,
      text: () => text,
      setDisk(disk: string) { editor.disk = disk },
      replace(next: string) {
        text = next
        options.onChange()
      },
      configure(settings: Record<string, unknown>) { Object.assign(options, settings) },
      compare(other: any) { editor.comparing = other },
      position: () => ({ line: editor.at, top: 40 }),
      showLine(line: number) { editor.at = line },
      focus() { harness.document.activeElement = options.parent },
      closeSearch() {
        const open = editor.finding
        editor.finding = false
        return open
      },
      destroy() { editor.destroyed = true },
    }
    editors.push(editor)
    return editor
  }
  return { editors, current: () => editors.filter(editor => !editor.destroyed).at(-1) }
}

export interface FileLayerPanel {
  harness: Harness
  body: FakeElement
  arrive: () => Promise<void>
  pane: () => FakeElement | null
  editors: FakeEditor[]
  current: () => FakeEditor | undefined
  active: () => FakeElement
  head: (key: string) => FakeElement | undefined
  card: (key: string) => FakeElement | null
  treeRow: (path: string) => FakeElement | null
  button: (name: string) => FakeElement | undefined
  notice: () => FakeElement | null
  step: () => FakeElement | null
  nameField: () => FakeElement | null
  type: (value: string, wait?: number) => Promise<void>
  press: (key: string, extra?: Record<string, unknown>) => Promise<{ prevented: boolean; stopped: boolean }>
  click: (element: FakeElement | null | undefined) => Promise<void>
  openCard: (key: string) => Promise<void>
  select: (text: string) => Promise<void>
  touched: () => Promise<void>
}

export interface WithPanelOptions {
  scopeId: string
  width?: number
  storage?: Storage
}

/** Mount the panel, and hand out what the tests act on. */
export async function withPanel(
  host: ReturnType<typeof fakeHost>,
  options: WithPanelOptions,
  run: (panel: FileLayerPanel) => Promise<void> | void,
): Promise<void> {
  const { scopeId, width = 1000, storage = fakeStorage() } = options
  await withHarness({ width }, async harness => {
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
    const sources: EventTarget[] = []
    globalThis.EventSource = class extends EventTarget {
      constructor() {
        super()
        sources.push(this)
      }
      close() {}
    } as unknown as typeof EventSource
    globalThis.fetch = host.fetchImpl
    const editors = fakeEditors(harness)
    try {
      ;(harness.react as Record<string, unknown>).Component = class {}
      const { RepoAtelier } = await loadClientModule('src/react/RepoAtelier.tsx', harness)
      harness.mount(harness.react.createElement(RepoAtelier, { scopeId, t, locale: 'en-US', focusRequest: 1 }))
      const arrive = async () => {
        for (let round = 0; round < 3; round += 1) {
          await harness.settle()
          for (const observer of harness.intersections) observer.trigger(() => true)
        }
        await harness.settle()
      }
      await arrive()
      const body = harness.document.body
      const pane = () => body.querySelector('.vcs-file-pane')
      await run({
        harness, body, arrive, pane, ...editors,
        active: () => harness.document.activeElement,
        head: key => body.querySelectorAll('.vcs-tree-row').find(row => row.dataset?.rowKey === key),
        card: key => body.querySelector(`[data-file-key="${key}"]`),
        treeRow: path => pane()!.querySelector(`[data-tree-path="${path}"]`),
        button: name => pane()!.querySelectorAll('.vcs-button').find(element => textOf(element).startsWith(name)),
        notice: () => pane()!.querySelector('.vcs-file-notice'),
        /** The line under the tree. */
        step: () => pane()!.querySelector('.vcs-finder-step'),
        nameField: () => pane()!.querySelector('.vcs-finder-input'),
        /** Type into the field with the keyboard, and let a search settle. */
        async type(value, wait = 0) {
          harness.document.activeElement.props.onChange({ currentTarget: { value } })
          await new Promise(resolve => { setTimeout(resolve, wait) })
          await arrive()
        },
        /** Press a key on the element that has the keyboard. */
        async press(key, extra = {}) {
          const result = harness.keyDown(harness.document.activeElement, key, extra)
          await arrive()
          return result
        },
        async click(element) {
          harness.mouseClick(element!)
          await arrive()
        },
        /** Expand one card and press its button to open the file. */
        async openCard(key) {
          const card = () => body.querySelector(`[data-file-key="${key}"]`)
          if (!card()?.querySelector('.vcs-card-open')) {
            harness.mouseClick(body.querySelectorAll('.vcs-tree-row').find(row => row.dataset?.rowKey === key)!)
            await arrive()
          }
          harness.mouseClick(card()!.querySelector('.vcs-card-open')!)
          await arrive()
        },
        /** The timeline moves to its row for a node. */
        async select(text) {
          harness.mouseClick(body.querySelectorAll('.vcs-timeline-row').find(row => textOf(row).includes(text))!)
          await arrive()
        },
        /** The Host reports that the working tree changed. */
        async touched() {
          sources.at(-1)!.dispatchEvent(new MessageEvent('invalidate', { data: JSON.stringify({ domains: ['working'] }) }))
          await new Promise(resolve => { setTimeout(resolve, 180) })
          await arrive()
        },
      })
    } finally {
      delete globalThis.__TEST_EDITOR__
    }
  })
}
