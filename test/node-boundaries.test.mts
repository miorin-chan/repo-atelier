import assert from 'node:assert/strict'
import test from 'node:test'

import { errorResponse, VcsError } from '../dist/core/errors.js'
import { requireDirectHostFs } from '../dist/node/direct-fs.js'
import type { AtelierFileSystem, AtelierFsDirEntry, AtelierFsPathInfo, AtelierFsTarget } from '../dist/node/host.js'
import { ATELIER_ROUTES, HANDLER_POLICIES } from '../dist/node/routes.js'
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
