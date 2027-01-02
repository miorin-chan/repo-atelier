import assert from 'node:assert/strict'
import test from 'node:test'

import { errorResponse, isAbortError, VcsError } from '../dist/core/errors.js'
import { isAborted } from '../dist/react/transport.js'
import { isFingerprint, sha256Json } from '../dist/node/digest.js'
import { requireDirectHostFs } from '../dist/node/direct-fs.js'
import { workingFiles } from '../dist/node/git/view-files.js'
import type { AtelierFileSystem, AtelierFsDirEntry, AtelierFsPathInfo, AtelierFsTarget } from '../dist/node/host.js'
import { parseDetachedOpPrefix, readProtection, runDetachedCandidate } from '../dist/node/jj/inspect.js'
import { isJjChangeId, isJjOpId } from '../dist/node/jj/runner.js'
import { ATELIER_ROUTES, HANDLER_POLICIES } from '../dist/node/routes.js'
import { fetchHeadTime } from '../dist/node/vcs/index.js'
import { HOLDS_FILE_MAX_DEPTH, holdsFile, unrecordedOnDisk } from '../dist/node/worktree-files.js'
import { createHandlers } from './.helpers/fake-host.mts'

interface VirtualNode {
  type: AtelierFsPathInfo['type']
  listType?: AtelierFsDirEntry['type']
  children?: Record<string, VirtualNode>
}

function createVirtualFs(root: VirtualNode): { fs: AtelierFileSystem; calls: string[] } {
  const calls: string[] = []
  const lookup = (path: string): VirtualNode | undefined => {
    const parts = path.split('/').filter(Boolean)
    let current: VirtualNode | undefined = root
    for (const part of parts) {
      if (current?.type !== 'directory' || current.children === undefined) return undefined
      current = current.children[part]
    }
    return current
  }
  const targetFor = (path: string): AtelierFsTarget => ({ targetKey: path || '/', displayPath: path || '/' })
  const fs: AtelierFileSystem = {
    async resolve(path) {
      calls.push(`resolve:${path}`)
      return targetFor(path)
    },
    processPath: target => target.targetKey,
    contains: (parent, child) => child.targetKey === parent.targetKey || child.targetKey.startsWith(`${parent.targetKey}/`),
    async stat(target) {
      const node = lookup(target.targetKey)
      if (node === undefined || node.type === 'symlink') return undefined
      return { version: '1', type: node.type }
    },
    async lstat(path) {
      calls.push(`lstat:${path}`)
      const node = lookup(path)
      if (node === undefined) return undefined
      return { version: '1', type: node.type }
    },
    async readBytes() { throw new Error('unexpected readBytes') },
    async streamText() { throw new Error('unexpected streamText') },
    async listDir(target) {
      calls.push(`listDir:${target.targetKey}`)
      const node = lookup(target.targetKey)
      if (node?.type !== 'directory' || node.children === undefined) throw new Error('not a directory')
      return Object.entries(node.children).map(([name, child]) => ({
        name,
        type: child.listType ?? (child.type === 'symlink' ? 'directory' : child.type),
        target: targetFor(`${target.targetKey}/${name}`),
      }))
    },
    async writeText() { throw new Error('unexpected writeText') },
  }
  return { fs, calls }
}

test('holdsFile operates over virtual AtelierFileSystem, refuses directory symlinks, and fails closed at max depth', async () => {
  const signal = new AbortController().signal

  const emptyTree = createVirtualFs({
    type: 'directory',
    children: { a: { type: 'directory', children: { b: { type: 'directory', children: {} } } } },
  })
  assert.equal(await holdsFile(emptyTree.fs, '/a', signal), false)

  // listDir reports `link` as a directory (as symlink-following adapters do),
  // while lstat reveals it is a symlink; holdsFile must refuse traversal and fail closed.
  const symlinkTree = createVirtualFs({
    type: 'directory',
    children: {
      a: {
        type: 'directory',
        children: {
          link: { type: 'symlink', listType: 'directory', children: {} },
        },
      },
    },
  })
  assert.equal(await holdsFile(symlinkTree.fs, '/a', signal), true)
  assert.equal(symlinkTree.calls.some(call => call === 'listDir:/a/link'), false)

  let deep: VirtualNode = { type: 'directory', children: {} }
  for (let i = 0; i <= HOLDS_FILE_MAX_DEPTH; i += 1) {
    deep = { type: 'directory', children: { d: deep } }
  }
  const deepTree = createVirtualFs(deep)
  assert.equal(await holdsFile(deepTree.fs, '/d', signal), true)

  const nestedTree = createVirtualFs({
    type: 'directory',
    children: {
      sub: {
        type: 'directory',
        children: {
          '.git': { type: 'directory', children: {} },
          link: { type: 'symlink', listType: 'directory', children: {} },
        },
      },
    },
  })
  const unrecorded = await unrecordedOnDisk(nestedTree.fs, '/', ['sub'], ['sub/tracked.txt'], signal)
  assert.equal(unrecorded.nested, 'sub')
  assert.deepEqual(unrecorded.paths, ['sub/link'])
  assert.equal(nestedTree.calls.some(call => call === 'listDir://sub/link'), false)
})

test('requireDirectHostFs permits absent or identity mappings and rejects translated or undefined paths', () => {
  const baseFs = createVirtualFs({ type: 'directory', children: {} }).fs
  assert.doesNotThrow(() => requireDirectHostFs(baseFs, '/repo/index'))

  const identityFs: AtelierFileSystem = { ...baseFs, processPathFromHostPath: p => p }
  assert.doesNotThrow(() => requireDirectHostFs(identityFs, '/repo/index'))

  const translatedFs: AtelierFileSystem = { ...baseFs, processPathFromHostPath: p => `/host${p}` }
  assert.throws(
    () => requireDirectHostFs(translatedFs, '/repo/index'),
    (error: unknown) => error instanceof VcsError && error.code === 'internal',
  )
  assert.throws(
    () => requireDirectHostFs(translatedFs, '/repo/index', () => { throw new VcsError('stage-history-unavailable', 'nope') }),
    (error: unknown) => error instanceof VcsError && error.code === 'stage-history-unavailable',
  )

  const unmappedFs: AtelierFileSystem = { ...baseFs, processPathFromHostPath: () => undefined }
  assert.throws(
    () => requireDirectHostFs(unmappedFs, '/repo/index'),
    (error: unknown) => error instanceof VcsError && error.code === 'internal',
  )
})

test('HANDLER_POLICIES covers every route handler key and preserves special lifetime policies', () => {
  const { fs } = createVirtualFs({ type: 'directory', children: {} })
  const handlers = createHandlers({
    fs,
    subprocess: { resolveExecutable: async () => '/bin/false', spawn: () => { throw new Error('unused') } },
    scopes: { get: () => undefined, directories: () => [] },
  })
  const handlerKeys = Object.keys(handlers).sort()
  const policyKeys = Object.keys(HANDLER_POLICIES).sort()
  assert.deepEqual(policyKeys, handlerKeys)

  const routeKeys = new Set(ATELIER_ROUTES.flatMap(([, byMethod]) => Object.values(byMethod)))
  assert.deepEqual([...routeKeys].sort(), policyKeys)

  assert.equal(HANDLER_POLICIES.watch.lifetime, 'stream')
  assert.equal(HANDLER_POLICIES.fetch.lifetime, 'managed')
  assert.equal(HANDLER_POLICIES.remoteTags.lifetime, 'request')
  assert.equal(HANDLER_POLICIES.operationDetail.ownViewParam, true)
})

test('errorResponse serializes fields from any VcsError subclass and ignores fields on non-VcsError objects', async () => {
  class CustomFieldError extends VcsError {
    readonly fields = { customFlag: true, count: 2 } as const
    constructor() {
      super('bad-request', 'custom failure')
    }
  }
  const response = errorResponse(new CustomFieldError())
  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), {
    error: { code: 'bad-request', message: 'custom failure', customFlag: true, count: 2 },
  })

  const plain = Object.assign(new Error('secret'), { fields: { leak: true } })
  const plainResponse = errorResponse(plain)
  assert.equal(plainResponse.status, 500)
  assert.deepEqual(await plainResponse.json(), {
    error: { code: 'internal', message: 'The version control request could not be completed.' },
  })
})

test('digest, jj id predicates, and detached candidate helpers enforce exact formats', async () => {
  const digest = sha256Json(['a', 1])
  assert.equal(digest.length, 64)
  assert.equal(isFingerprint(digest), true)
  assert.equal(isFingerprint(digest.toUpperCase()), false)
  assert.equal(isFingerprint('abc'), false)

  assert.equal(isJjOpId('a'.repeat(128)), true)
  assert.equal(isJjOpId('a'.repeat(127)), false)
  assert.equal(isJjOpId('g'.repeat(128)), false)
  assert.equal(isJjChangeId('k'.repeat(32)), true)
  assert.equal(isJjChangeId('z'.repeat(32)), true)
  assert.equal(isJjChangeId('a'.repeat(32)), false)
  assert.equal(isJjChangeId('k'.repeat(31)), false)

  const stderr = 'Operation left uncommitted because --no-integrate-operation was requested: abcdef012345\n'
  assert.equal(parseDetachedOpPrefix(stderr), 'abcdef012345')
  assert.equal(parseDetachedOpPrefix('something else'), undefined)

  const signal = new AbortController().signal
  const okRunner = {
    run: async (args: string[]) => {
      assert.deepEqual(args.slice(0, 3), ['--ignore-working-copy', '--at-op=op1', '--no-integrate-operation'])
      return { exitCode: 0, stdout: '', stderr, lossy: false }
    },
  }
  assert.equal(await runDetachedCandidate(okRunner as never, '/repo', 'op1', ['op', 'undo'], signal), 'abcdef012345')
  const failRunner = {
    run: async () => ({ exitCode: 1, stdout: '', stderr, lossy: false }),
  }
  assert.equal(await runDetachedCandidate(failRunner as never, '/repo', 'op1', ['op', 'undo'], signal), null)
})

test('readProtection dispatches all three jj queries concurrently', async () => {
  const started: string[] = []
  const gates = [Promise.withResolvers<string>(), Promise.withResolvers<string>(), Promise.withResolvers<string>()]
  const runner = {
    async run(args: string[]) {
      const idx = started.length
      started.push(args.join(' '))
      if (started.length === 3) {
        gates[0].resolve('')
        gates[1].resolve('{"name":"revset-aliases.\\"immutable_heads()\\"","value":"none()","source":"default"}\n')
        gates[2].resolve('{"immutable_heads()":"none()"}\n')
      }
      return { exitCode: 0, stdout: await gates[idx].promise, stderr: '', lossy: false }
    },
  }
  const result = await readProtection(runner as never, '/repo', new AbortController().signal, 'a'.repeat(128))
  assert.equal(started.length, 3)
  assert.equal(result, false)
})

test('fetchHeadTime and workingFiles refuse translated host filesystems', async () => {
  const baseFs = createVirtualFs({ type: 'directory', children: {} }).fs
  const translatedFs: AtelierFileSystem = { ...baseFs, processPathFromHostPath: p => `/host${p}` }
  const signal = new AbortController().signal

  assert.equal(await fetchHeadTime(translatedFs, '/repo/.git'), null)
  await assert.rejects(
    workingFiles(translatedFs, '/repo', { branch: null, groups: {}, total: 0, truncated: false, defaultNode: 'wt' }, signal),
    (error: unknown) => error instanceof VcsError && error.code === 'stale-diff',
  )
})

test('isAbortError and isAborted recognize both AbortError and ABORT_ERR', () => {
  for (const error of [{ name: 'AbortError' }, { code: 'ABORT_ERR' }]) {
    assert.equal(isAbortError(error), true)
    assert.equal(isAborted(error), true)
  }
  for (const error of [{ code: 'ENOENT' }, { name: 'TypeError' }, null, undefined, 'ABORT_ERR']) {
    assert.equal(isAbortError(error), false)
    assert.equal(isAborted(error), false)
  }
})
