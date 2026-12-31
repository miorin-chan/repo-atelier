import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { TestContext } from 'node:test'

import { createAtelierRoutes } from '../../dist/node/index.js'
import { createFakeFs, createFakeSubprocess, git, GIT_TEST_ENV, initRepo, type FakeSubprocessOptions } from './host-harness.mts'

/** A private home, repository and route host. Assertions read recorded revisions without snapshotting. */
export function jujutsuFixture(t: TestContext, vcs: 'jujutsu' | 'git' | 'colocated' | 'linked' | 'clone' = 'jujutsu', beforeSpawn?: FakeSubprocessOptions['beforeSpawn']) {
  const tmp = realpathSync(tmpdir())
  const home = mkdtempSync(join(tmp, 'atelier-jj-'))
  const repo = join(home, 'source')
  const lifetime = new AbortController()
  t.after(() => {
    lifetime.abort()
    assert.equal(realpathSync(home), home)
    assert.equal(dirname(home), tmp)
    assert.match(basename(home), /^atelier-jj-[\w-]{6}$/u)
    rmSync(home, { recursive: true })
  })
  const env = {
    ...process.env, ...GIT_TEST_ENV, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_COUNT: '0',
    HOME: home, XDG_CONFIG_HOME: home, JJ_CONFIG: join(home, 'jj.toml'), JJ_USER: 'Test User', JJ_EMAIL: 'test@example.com',
  }
  const run = (cwd: string, ...args: string[]) => execFileSync('jj', args, {
    cwd, env, timeout: 30_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  const jj = (...args: string[]) => run(repo, ...args)
  const read = (...args: string[]) => jj('--ignore-working-copy', '--at-op=@', ...args)
  const field = (template: string, rev = '@') => read('log', '-G', '-r', rev, '-T', template)
  const parents = (rev = '@'): string[] => JSON.parse(field('json(parents.map(|p| p.commit_id()))', rev))
  const op = () => read('op', 'log', '-G', '-n', '1', '-T', 'id')
  const add = (name: string, rev: string) => jj('workspace', 'add', '--name', name, '-r', rev, join(home, name))
  if (vcs === 'clone') {
    const origin = join(home, 'origin')
    initRepo(origin, { env })
    git(origin, ['commit', '--allow-empty', '-m', 'trunk'], env)
    run(home, 'git', 'clone', '--colocate', origin, repo)
  } else if (vcs === 'linked') {
    const primary = join(home, 'primary')
    mkdirSync(primary)
    run(primary, 'git', 'init', '--colocate')
    run(primary, 'workspace', 'add', '--colocate', '-r', 'root()', repo)
  } else {
    mkdirSync(repo)
    if (vcs === 'git') initRepo(repo, { env })
    else jj('git', 'init', vcs === 'colocated' ? '--colocate' : '--no-colocate')
  }
  const routes = createAtelierRoutes({
    fs: createFakeFs(), subprocess: createFakeSubprocess({ env, beforeSpawn }),
    scopes: {
      get: (id: string) => id === 'legacy' ? { cwd: repo }
        : id === 'global' ? { cwd: home, kind: 'workspace' }
        : id === 'parent' ? { cwd: home, kind: 'session' } : { cwd: repo, kind: id },
      directories: () => [repo],
    },
  } as never, { signal: lifetime.signal })
  return { home, repo, env, run, jj, read, field, parents, op, add, routes }
}
