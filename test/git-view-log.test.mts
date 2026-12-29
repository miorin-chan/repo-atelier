import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GitViewApi } from '../dist/react/api.js'
import { readGitViewLog, type GitViewLog } from '../dist/react/git-view-log.js'

function fixture() {
  const controller = new AbortController()
  const requests: [number, string | undefined][] = []
  const state = { version: 'a', respond: () => {} }
  const api: Pick<GitViewApi, 'log'> = {
    async log(root, { skip = 0, limit = 300, historyVersion, ref } = {}, signal) {
      assert.equal(root, '/checkout')
      assert.equal(ref, 'all')
      assert.equal(signal, controller.signal)
      requests.push([skip, historyVersion])
      state.respond()
      const commits = Array.from({ length: Math.min(limit, 619 - skip) }, (_, index) => ({
        sha: `${state.version}-${skip + index}`, parents: [], refs: [], author: 'A', authorTime: 1, subject: '',
      }))
      return { commits, worktreeHeads: [{ path: root, head: `${state.version}-0` }], historyVersion: state.version,
        nextSkip: skip + commits.length, truncated: false }
    },
  }
  const read = (depth = 0, previous?: GitViewLog) => readGitViewLog(api, '/checkout', 'all', depth, previous, controller.signal)
  return { read, state, requests, controller }
}

test('a refresh restores the previous depth and stops on a short page even with a next offset', async () => {
  const { read, requests } = fixture()
  const all = await read(619)
  assert.equal(all.commits.length, 619)
  assert.equal(all.next, null)
  assert.equal((await read(0, all)).commits.length, 619)
  assert.deepEqual(requests, [[0, undefined], [300, 'a'], [600, 'a']])
})

test('a rejected cursor starts a fresh walk, and a changed response version also replaces the old graph', async () => {
  const { read, state, requests } = fixture()
  const first = await read()
  state.respond = () => {
    state.version = 'b'
    state.respond = () => {}
    throw { code: 'ref-stale' }
  }
  const second = await read(0, first)
  assert.equal(second.head, 'b-0')
  assert.equal(second.commits.length, 600)
  assert.equal(first.commits.length, 300)
  assert.deepEqual(requests.splice(0), [[0, undefined], [300, 'a'], [0, undefined], [300, 'b']])
  state.version = 'c'
  const latest = await read(0, second)
  assert.equal(latest.head, 'c-0')
  assert.equal(latest.commits.length, 619)
  assert.ok(latest.commits.every((commit, i) => commit.sha === `c-${i}`))
  assert.deepEqual(requests, [[600, 'b'], [0, undefined], [300, 'c'], [600, 'c']])
})

test('repeated churn stops after one restart and unrelated failures do not trigger a restart', async () => {
  const { read, state, requests } = fixture()
  const first = await read()
  state.respond = () => { throw { code: 'ref-stale' } }
  await assert.rejects(read(0, first), { code: 'ref-stale' })
  assert.deepEqual(requests.splice(0), [[0, undefined], [300, 'a'], [0, undefined]])
  state.respond = () => { throw { code: 'network' } }
  await assert.rejects(read(0, first), { code: 'network' })
  assert.deepEqual(requests, [[300, 'a']])
})

test('leaving a checkout discards even a successful late page', async () => {
  const { read, controller, state, requests } = fixture()
  state.respond = () => controller.abort()
  await assert.rejects(read(), { name: 'AbortError' })
  assert.deepEqual(requests, [[0, undefined]])
})
