import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'

import { createAvatars } from '../dist/node/avatars.js'
import { runFileAction } from '../dist/node/file-ops.js'
import { workingFiles } from '../dist/node/git/view-files.js'
import { readGitOverview } from '../dist/node/git/overview.js'
import { parseJjRecords, parseJjStats } from '../dist/node/jj/runner.js'
import { saveBatchScope, saveRepositoryConfig } from '../dist/node/repositories.js'
import { requireStagingFiles, requireStagingTarget } from '../dist/node/git/staging.js'
import { JujutsuBackend } from '../dist/node/vcs/jujutsu.js'
import { createHandlers } from './.helpers/fake-host.mts'
import { applyGitTestEnv, createFakeFs, createFakeSubprocess, git, initRepo, route } from './.helpers/host-harness.mts'

applyGitTestEnv()

const signal = new AbortController().signal

function scratch(t: TestContext, prefix: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('staging target and file resolution never misclassify untracked entries with undefined sides as tracked', async () => {
  const branchHeader = `# branch.oid ${'a'.repeat(40)}\0# branch.head main\0`
  const untrackedOnly = `${branchHeader}? ghost.txt\0`
  const trackedAndUntracked = `${branchHeader}1 .M N... 100644 100644 100644 ${'b'.repeat(40)} ${'b'.repeat(40)} tracked.txt\0? ghost.txt\0`
  const runner = (porcelain: string, others = '') => ({
    async run(args: string[]) {
      if (args[0] === 'status') return { exitCode: 0, stdout: porcelain, stderr: '', lossy: false }
      if (args[0] === 'ls-files') return { exitCode: 0, stdout: others, stderr: '', lossy: false }
      throw new Error(`unexpected command: ${args.join(' ')}`)
    },
  })

  await assert.rejects(
    requireStagingTarget(runner(untrackedOnly) as never, '/repo', { scope: 'unstaged', path: 'ghost.txt' }, signal),
    { code: 'stale-diff' },
  )
  await assert.rejects(
    requireStagingTarget(runner(untrackedOnly) as never, '/repo', { scope: 'staged', path: 'ghost.txt' }, signal),
    { code: 'stale-diff' },
  )
  const resolved = await requireStagingTarget(
    runner(trackedAndUntracked) as never,
    '/repo',
    { scope: 'unstaged', path: 'tracked.txt' },
    signal,
  )
  assert.deepEqual(resolved.paths, ['tracked.txt'])

  await assert.rejects(
    requireStagingFiles(runner(untrackedOnly) as never, '/repo', { scope: 'staged', files: [{ path: 'ghost.txt' }] }, signal),
    { code: 'stale-diff' },
  )
  // For unstaged, ghost.txt must fall through to ls-files --others rather than resolveStagingEntry.
  const files = await requireStagingFiles(
    runner(trackedAndUntracked, 'ghost.txt\0') as never,
    '/repo',
    { scope: 'unstaged', files: [{ path: 'tracked.txt' }, { path: 'ghost.txt' }] },
    signal,
  )
  assert.deepEqual(files.paths.sort(), ['ghost.txt', 'tracked.txt'])
})

test('Jujutsu treeSearch rejects malformed non-tail JSON and keeps lossy tail truncation', async () => {
  const mkBackend = (result: { exitCode: number; stdout: string; lossy: boolean }) => new JujutsuBackend({
    fs: createFakeFs(),
    scopes: { get: () => undefined, directories: () => [] },
    subprocess: {
      resolveExecutable: async () => '/jj',
      spawn() {
        return {
          collected: {
            stdout: { readFrom: () => ({ text: result.stdout, lossy: result.lossy }) },
            stderr: { readFrom: () => ({ text: '', lossy: false }) },
          },
          done: Promise.resolve({ exitCode: result.exitCode }),
          terminate() {},
          waitForExit: async () => true,
        }
      },
    },
  } as never)

  const target = { scope: 'commit' as const, rev: 'a'.repeat(40), path: '' }
  const valid = await mkBackend({ exitCode: 0, stdout: '"src/app.ts"\n"README.md"\n', lossy: false }).treeSearch('/repo', target, 'app', signal)
  assert.deepEqual(valid.matches, ['src/app.ts'])
  assert.equal(valid.truncated, false)

  const lossy = await mkBackend({ exitCode: 0, stdout: '"src/app.ts"\n"src/trunc', lossy: true }).treeSearch('/repo', target, 'app', signal)
  assert.deepEqual(lossy.matches, ['src/app.ts'])
  assert.equal(lossy.truncated, true)

  for (const bad of [
    { exitCode: 0, stdout: 'not-json\n', lossy: false },
    { exitCode: 0, stdout: '{"path":"src/app.ts"}\n', lossy: false },
    { exitCode: 0, stdout: '123\n', lossy: false },
    { exitCode: 0, stdout: 'not-json\n"src/trunc', lossy: true },
  ]) {
    await assert.rejects(
      mkBackend(bad).treeSearch('/repo', target, 'app', signal),
      { code: 'internal' },
      JSON.stringify(bad),
    )
  }
})

test('readGitOverview fails closed on refs/tags errors and preserves lossy tag counts with truncated', async t => {
  const repo = scratch(t, 'atelier-overview-fail-')
  initRepo(repo)
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  git(repo, ['add', 'a.txt'])
  git(repo, ['commit', '-qm', 'base'])
  const head = git(repo, ['rev-parse', 'HEAD'])

  const runOverview = (overrides: {
    refs?: { exitCode: number; stdout: string; lossy: boolean }
    tags?: { exitCode: number; stdout: string; lossy: boolean }
  }) => {
    const defaultRefs = `refs/heads/main\x00${head}\x00\x00\x00\x00\x001700000000\x00base\n`
    const fakeGit = {
      async run(args: string[]) {
        if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
          return { exitCode: 0, stdout: `${join(repo, '.git')}\n`, stderr: '', lossy: false }
        }
        if (args[0] === 'worktree') {
          return { exitCode: 0, stdout: `worktree ${repo}\x00HEAD ${head}\x00branch refs/heads/main\x00\x00`, stderr: '', lossy: false }
        }
        if (args[0] === 'remote') return { exitCode: 0, stdout: '', stderr: '', lossy: false }
        if (args[0] === 'stash') return { exitCode: 0, stdout: '', stderr: '', lossy: false }
        if (args[0] === 'status') return { exitCode: 0, stdout: '', stderr: '', lossy: false }
        if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${join(repo, '.git')}\n`, stderr: '', lossy: false }
        if (args[0] === 'for-each-ref' && args.includes('refs/tags')) {
          return { stderr: '', ...(overrides.tags ?? { exitCode: 0, stdout: 'x\nx\n', lossy: false }) }
        }
        if (args[0] === 'for-each-ref') {
          return { stderr: '', ...(overrides.refs ?? { exitCode: 0, stdout: defaultRefs, lossy: false }) }
        }
        throw new Error(`unexpected git args: ${args.join(' ')}`)
      },
    }
    return readGitOverview({
      ctx: { fs: createFakeFs(), scopes: { get: () => undefined, directories: () => [] } } as never,
      git: fakeGit as never,
      root: repo,
      registered: true,
      signal,
      getVersion: async () => [2, 47, 0],
    })
  }

  const ok = await runOverview({})
  assert.equal(ok.tags, 2)
  assert.equal(ok.truncated, false)

  await assert.rejects(
    runOverview({ refs: { exitCode: 128, stdout: '', lossy: false } }),
    { code: 'internal' },
  )
  await assert.rejects(
    runOverview({ tags: { exitCode: 128, stdout: '', lossy: false } }),
    { code: 'internal' },
  )

  const truncated = await runOverview({ tags: { exitCode: 1, stdout: 'x\nx\nx\nx', lossy: true } })
  assert.equal(truncated.tags, 3)
  assert.equal(truncated.truncated, true)
})

test('workingFiles never stats escaping or symlinked-parent paths', async t => {
  const base = scratch(t, 'atelier-gvf-')
  const repo = join(base, 'repo')
  const outside = join(base, 'outside')
  mkdirSync(join(repo, 'sub'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(repo, 'sub', 'ok.txt'), 'v1\n')
  writeFileSync(join(outside, 'secret.txt'), 'initial\n')
  symlinkSync(outside, join(repo, 'escape'), 'dir')

  const status = {
    branch: null,
    groups: {
      unstaged: [
        { path: 'sub/ok.txt', status: 'M', added: 1, deleted: 0 },
        { path: 'escape/secret.txt', status: 'M', added: 1, deleted: 0 },
        { path: '../outside/secret.txt', status: 'M', added: 1, deleted: 0 },
      ],
    },
    total: 3,
    truncated: false,
    defaultNode: 'wt',
  }

  const first = await workingFiles(createFakeFs(), repo, status, signal)
  writeFileSync(join(repo, 'sub', 'ok.txt'), 'v2 longer content\n')
  writeFileSync(join(outside, 'secret.txt'), 'changed outside content!\n')
  const second = await workingFiles(createFakeFs(), repo, status, signal)

  assert.notEqual(second.fileVersions['sub/ok.txt'], first.fileVersions['sub/ok.txt'])
  assert.equal(second.fileVersions['escape/secret.txt'], first.fileVersions['escape/secret.txt'])
  assert.equal(second.fileVersions['../outside/secret.txt'], first.fileVersions['../outside/secret.txt'])
})

test('file-ops vacant checks containment before statting parent entries', async t => {
  const base = scratch(t, 'atelier-vacant-')
  const repo = join(base, 'repo')
  const outside = join(base, 'outside')
  mkdirSync(repo, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(repo, 'regular'), 'x')
  writeFileSync(join(outside, 'outside-file'), 'secret')
  symlinkSync(join(outside, 'outside-file'), join(repo, 'escape-file'))
  symlinkSync(outside, join(repo, 'escape-dir'), 'dir')

  const fs = {
    ...createFakeFs(),
    async writeText(target: { targetKey: string }, content: string) {
      writeFileSync(target.targetKey, content)
      return { version: 'v1' }
    },
  }
  const host = { fs, scopes: { get: () => undefined, directories: () => [] } }
  const place = { scopeId: 's', cwd: repo, root: repo }
  const backend = {
    fileFacts: async () => ({ nested: null, conflicted: null, unrecorded: { paths: [], total: 0, more: false } }),
    metadataDir: async () => join(repo, '.git'),
  }

  await assert.rejects(
    runFileAction(host as never, place, backend, { action: 'create', path: 'escape-file/child.txt' }, signal),
    { code: 'bad-request' },
  )
  await assert.rejects(
    runFileAction(host as never, place, backend, { action: 'create', path: 'escape-dir/child.txt' }, signal),
    { code: 'bad-request' },
  )
  await assert.rejects(
    runFileAction(host as never, place, backend, { action: 'create', path: 'regular/child.txt' }, signal),
    { code: 'file-exists' },
  )
  const created = await runFileAction(host as never, place, backend, { action: 'create', path: 'nested/child.txt' }, signal)
  assert.equal(created.outcome, 'done')
})

test('concurrent createAvatars instances write distinct temp files without racing', async t => {
  const cacheDirectory = scratch(t, 'atelier-avatar-race-')
  const web = {
    cacheDirectory,
    async fetch() {
      return new Response('png-bytes', { headers: { 'content-type': 'image/png' } })
    },
  }
  const warnings: string[] = []
  const instances = Array.from({ length: 6 }, () => createAvatars(web, { warn: msg => warnings.push(msg) }))
  const answers = await Promise.all(instances.map(inst => inst.read({ email: 'ada@mail.co', origin: async () => null })))
  assert.ok(answers.every(answer => answer.image?.startsWith('data:image/png;base64,')))
  assert.deepEqual(warnings, [])
  assert.ok(readdirSync(cacheDirectory).every(name => /^[a-f0-9]{64}\.json$/u.test(name)))
})

test('writeTarget locks external git_target store for Jujutsu repositories and leaves unrelated repos unlocked', async t => {
  const base = scratch(t, 'atelier-git-target-lock-')
  const gitRepo = join(base, 'shared-git')
  const jjShared = join(base, 'jj-shared')
  const jjAlone = join(base, 'jj-alone')
  initRepo(gitRepo)
  writeFileSync(join(gitRepo, 'file.txt'), 'base\n')
  git(gitRepo, ['add', 'file.txt'])
  git(gitRepo, ['commit', '-qm', 'base'])
  mkdirSync(join(jjShared, '.jj', 'repo', 'store'), { recursive: true })
  writeFileSync(join(jjShared, '.jj', 'repo', 'store', 'git_target'), join(gitRepo, '.git'))
  mkdirSync(join(jjAlone, '.jj', 'repo', 'store'), { recursive: true })

  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const fakeSubprocess = createFakeSubprocess({
    beforeSpawn: async ({ argv, cwd }) => {
      if (cwd === gitRepo && argv.includes('update-index')) {
        entered.resolve()
        await release.promise
      }
    },
  })
  const fs = {
    ...createFakeFs(),
    async writeText(target: { targetKey: string }, content: string) {
      writeFileSync(target.targetKey, content)
      return { version: 'v2' }
    },
  }
  const sessions = new Map([
    ['s-git', { header: { cwd: gitRepo } }],
    ['s-jj-shared', { header: { cwd: jjShared } }],
    ['s-jj-alone', { header: { cwd: jjAlone } }],
  ])
  const jjBackend = {
    capabilities: { fileEdit: true, workingCopy: 'commit' },
    worktreeCapabilities: { fileEdit: true, workingCopy: 'commit' },
    require: async () => {},
    commonDir: async (root: string) => join(root, '.jj', 'repo'),
    requireEditable: async () => {},
    fileFacts: async () => ({ nested: null, conflicted: null, unrecorded: { paths: [], total: 0, more: false } }),
    metadataDir: async (root: string) => join(root, '.jj'),
  }
  const handlers = createHandlers({
    sessions: { get: (id: string) => sessions.get(id), list: () => [...sessions.values()] },
    fs,
    subprocess: fakeSubprocess,
  } as never, {
    backends: new Map([
      ['git', (await import('../dist/node/index.js')).createBackends({
        fs,
        subprocess: fakeSubprocess,
        scopes: { get: () => undefined, directories: () => [] },
      } as never).get('git')!],
      ['jujutsu', jjBackend as never],
    ]),
  })

  writeFileSync(join(gitRepo, 'file.txt'), 'changed\n')
  const post = (handler: (r: Request) => Promise<Response>, path: string, body: Record<string, unknown>) =>
    handler(new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))

  const gitWrite = post(handlers.stage, '/api/vcs.stage', { scopeId: 's-git', repo: gitRepo, scope: 'unstaged', path: 'file.txt' })
  await entered.promise
  try {
    const blocked = await post(handlers.organizeFiles, '/api/vcs.files', {
      scopeId: 's-jj-shared', repo: jjShared, action: 'create', path: 'blocked.txt',
    })
    assert.equal(blocked.status, 409)
    assert.equal((await blocked.json()).error.code, 'busy')

    const allowed = await post(handlers.organizeFiles, '/api/vcs.files', {
      scopeId: 's-jj-alone', repo: jjAlone, action: 'create', path: 'allowed.txt',
    })
    assert.equal(allowed.status, 200)
  } finally {
    release.resolve()
  }
  assert.equal((await gitWrite).status, 200)
})

test('worktree-in-use message is host-neutral', async t => {
  const base = scratch(t, 'atelier-wt-msg-')
  const repo = join(base, 'repo')
  const linked = join(base, 'linked')
  initRepo(repo)
  writeFileSync(join(repo, 'file.txt'), 'base\n')
  git(repo, ['add', 'file.txt'])
  git(repo, ['commit', '-qm', 'base'])
  git(repo, ['worktree', 'add', '-q', '-b', 'side', linked])

  const sessions = new Map([
    ['s-main', { header: { cwd: repo } }],
    ['s-linked', { header: { cwd: linked } }],
  ])
  const handlers = createHandlers({
    sessions: { get: (id: string) => sessions.get(id), list: () => [...sessions.values()] },
    fs: createFakeFs(),
    subprocess: createFakeSubprocess(),
  } as never)

  const response = await handlers.worktreeOp(new Request(`http://localhost${route('/api/vcs.worktree', {})}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scopeId: 's-main', repo, action: 'remove', worktree: linked }),
  }))
  assert.equal(response.status, 409)
  const body = await response.json()
  assert.equal(body.error.code, 'worktree-in-use')
  assert.equal(body.error.message, 'An active session is using this directory.')
})

test('parseJjRecords and parseJjStats fail fast on malformed JSON entries', () => {
  assert.deepEqual(parseJjRecords('{"path":"a"}\n'), [{ path: 'a' }])
  assert.deepEqual(parseJjRecords(''), [])
  for (const bad of ['not-json\n', '"broken"\n', '42\n']) {
    assert.throws(() => parseJjRecords(bad), { code: 'internal' }, bad)
  }
  assert.throws(() => parseJjStats(['not-json']), { code: 'internal' })
  assert.throws(() => parseJjStats(['"broken"']), { code: 'internal' })
  assert.throws(() => parseJjStats([null]), { code: 'internal' })
})

test('saveRepositoryConfig rejects malformed composite revisions with 400 without touching disk', async t => {
  const cwd = scratch(t, 'atelier-repo-cfg-')
  const reposDir = join(cwd, '.kanon')
  const panelDir = join(cwd, '.dsh')
  mkdirSync(reposDir, { recursive: true })
  mkdirSync(panelDir, { recursive: true })
  const reposPath = join(reposDir, 'repositories.json')
  const panelPath = join(panelDir, 'repo-atelier.json')
  const reposBefore = '{"scanDirectories":[]}\n'
  const panelBefore = '{"batchScope":"active"}\n'
  writeFileSync(reposPath, reposBefore)
  writeFileSync(panelPath, panelBefore)
  const fs = {
    ...createFakeFs(),
    async writeText(target: { targetKey: string }, content: string) {
      writeFileSync(target.targetKey, content)
      return { version: 'v-new' }
    },
  }
  const host = { fs, scopes: { get: () => undefined, directories: () => [] } } as never
  for (const bad of ['stale', '|panel', 'repo|', '|']) {
    assert.throws(
      () => saveRepositoryConfig(host, cwd, 's', {
        revision: bad,
        scanDirectories: ['pkgs'],
        repositories: [],
        repositoryLimit: 50,
        batchConcurrency: 6,
      }, signal),
      { code: 'repository-config-invalid' },
      bad,
    )
  }
  await assert.rejects(
    saveBatchScope(host, cwd, 's', { revision: 'stale', batchScope: 'clean' }, signal),
    { code: 'repository-config-conflict' },
  )
  const { readFileSync } = await import('node:fs')
  assert.equal(readFileSync(reposPath, 'utf8'), reposBefore)
  assert.equal(readFileSync(panelPath, 'utf8'), panelBefore)
})
