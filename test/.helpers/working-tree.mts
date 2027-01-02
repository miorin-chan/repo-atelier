import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createHandlers } from '../../dist/node/index.js'
import { applyGitTestEnv, callJson, createFakeFs, createFakeSubprocess, git, initRepo, postJson, route } from './host-harness.mts'

applyGitTestEnv()
process.env.JJ_CONFIG = '/dev/null'
process.env.JJ_USER = 'Test User'
process.env.JJ_EMAIL = 'test@example.com'

export const HAS_JJ = (() => {
  try {
    execFileSync('jj', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const EDIT = '/api/vcs.edit'

export interface ServeOptions {
  /** The scope's directory below the repository root. */
  below?: string
  failWrite?: boolean
  /** Directories below the root that other live scopes work in. */
  alsoLive?: string[]
}

/** Route handlers over one directory whose filesystem guards writes by version, as DSH's does. */
export function serve(t: TestContext, setup: (cwd: string) => void, { below = '', failWrite = false, alsoLive = [] }: ServeOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'atelier-files-')))
  t.after(() => { rmSync(root, { recursive: true, force: true }) })
  setup(root)
  const cwd = join(root, below)
  const base = createFakeFs()
  const versionOf = (path: string) => {
    const info = statSync(path, { bigint: true })
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  }
  const policies: unknown[] = []
  const lifetime = new AbortController()
  t.after(() => { lifetime.abort() })
  const routes = createHandlers({
    fs: {
      ...base,
      async stat(target: { targetKey: string; displayPath: string }) {
        const info = await base.stat(target)
        return info === undefined ? undefined : { ...info, version: versionOf(target.targetKey) }
      },
      async writeText(target: { targetKey: string }, text: string, guard: { kind: string, version: string }, _signal: unknown, policy: unknown) {
        policies.push(policy)
        if (failWrite) throw Object.assign(new Error(`EACCES ${target.targetKey}`), { code: 'FS_PERMISSION_DENIED' })
        if (guard.kind === 'createIfAbsent') {
          if (existsSync(target.targetKey)) throw Object.assign(new Error('exists'), { code: 'FS_NOT_OBSERVED' })
        } else {
          assert.equal(guard.kind, 'replaceIfVersion')
          if (guard.version !== versionOf(target.targetKey)) throw Object.assign(new Error('changed'), { code: 'FS_STALE_VERSION' })
        }
        writeFileSync(target.targetKey, text)
        return { version: versionOf(target.targetKey) }
      },
    },
    subprocess: createFakeSubprocess(),
    scopes: { get: (id: string) => id === 's' ? { cwd } : undefined, directories: () => [cwd, ...alsoLive.map(dir => join(root, dir))] },
  } as never, { signal: lifetime.signal })
  const get = (handler: keyof typeof routes, params: Record<string, string>) => (
    callJson(routes[handler], route(`/api/${handler}`, { scopeId: 's', repo: root, ...params }))
  )
  const open = (path: string, extra = {}) => callJson(routes.editFile, route(EDIT, { scopeId: 's', repo: root, path, ...extra }))
  const save = (file: object, extra = {}) => postJson(routes.saveFile, EDIT, { scopeId: 's', repo: root, ...file, ...extra })
  const organize = (action: object, extra = {}) => postJson(routes.organizeFiles, '/api/vcs.files', { scopeId: 's', repo: root, ...action, ...extra })
  return { root, cwd, routes, policies, get, open, save, organize }
}

/** Write files below a directory, creating their parents. */
export function writeFiles(root: string, files: Record<string, string | Buffer>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
}

/** One committed repository holding the given files. */
export function repository(files: Record<string, string | Buffer>) {
  return (root: string) => {
    initRepo(root)
    writeFiles(root, files)
    git(root, ['add', '-A'])
    git(root, ['commit', '-qm', 'init'])
  }
}

/** One Jujutsu repository whose working copy holds the given files. */
export function jjRepository(files: Record<string, string | Buffer>) {
  return (root: string) => {
    execFileSync('jj', ['git', 'init', '--no-colocate', root], { stdio: 'ignore' })
    writeFiles(root, files)
  }
}
