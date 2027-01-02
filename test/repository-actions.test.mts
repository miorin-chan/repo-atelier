import test from 'node:test'
import assert from 'node:assert/strict'
import * as react from 'react'

import { GIT_CAPABILITIES } from '../dist/core/capabilities.js'
import { mountPanel } from './.helpers/jujutsu-panel.mts'

const REPOSITORIES = [
  {
    path: '/ws/alpha',
    name: 'alpha',
    vcs: 'git',
    enclosing: true,
    capabilities: { ...GIT_CAPABILITIES, browse: true, contentRead: true, worktreeCreate: true },
    worktrees: [
      { path: '/ws/alpha', name: 'alpha', primary: true, branch: 'main', detached: false, dirty: 0 },
      { path: '/ws/alpha-topic', name: 'alpha-topic', primary: false, branch: 'topic', detached: false, dirty: 0 },
    ],
  },
  {
    path: '/ws/beta',
    name: 'beta',
    vcs: 'git',
    enclosing: false,
    capabilities: { ...GIT_CAPABILITIES, browse: true, contentRead: true },
  },
]

const STATUS_ALPHA = {
  repo: { path: '/ws/alpha', name: 'alpha' },
  vcs: 'git',
  branch: { name: 'main', detached: false, unborn: false, ahead: 0, behind: 0 },
  groups: { unstaged: [{ path: 'README.md', status: 'M', added: 1, deleted: 0 }] },
  total: 1,
  truncated: false,
  defaultNode: 'worktree',
  stageHistory: { undo: null, redo: null },
  capabilities: { ...GIT_CAPABILITIES, browse: true, contentRead: true, worktreeCreate: true },
}

const STATUS_TOPIC = {
  ...STATUS_ALPHA,
  repo: { path: '/ws/alpha-topic', name: 'alpha-topic' },
  branch: { name: 'topic', detached: false, unborn: false, ahead: 0, behind: 0 },
}

function jsonResponse(payload: unknown) {
  return {
    ok: true,
    status: 200,
    async json() { return payload },
    async text() { return JSON.stringify(payload) },
  }
}

function makeFetch(repos = REPOSITORIES) {
  return async (url: string | URL) => {
    const { pathname, searchParams } = new URL(String(url), 'http://localhost')
    if (pathname === '/api/vcs.repositories') {
      return jsonResponse({ repositories: repos, cwd: '/ws', truncation: null, worktreesTruncated: false })
    }
    if (pathname === '/api/vcs.status') {
      return jsonResponse(searchParams.get('repo') === '/ws/alpha-topic' ? STATUS_TOPIC : STATUS_ALPHA)
    }
    if (pathname === '/api/vcs.log') return jsonResponse({ commits: [], hasMore: false })
    if (pathname === '/api/vcs.activity') return jsonResponse({ entries: [], next: null, failures: [] })
    if (pathname === '/api/vcs.diff') return jsonResponse({ hunks: [], binary: false, truncated: false, empty: false })
    if (pathname === '/api/vcs.file') return jsonResponse({ text: 'hello\n', binary: false, truncated: false, bytes: 6 })
    if (pathname === '/api/vcs.edit') return jsonResponse({ path: 'README.md', text: 'hello\n', lineEnding: 'lf', version: 'v1' })
    if (pathname === '/api/vcs.files') return jsonResponse({ entries: [{ name: 'README.md', path: 'README.md', kind: 'file' }], truncated: false })
    if (pathname === '/api/vcs.operations') return jsonResponse({ operations: [], hasMore: false })
    return jsonResponse({})
  }
}

test('repositoryActions renders before the layout control with repository.path across single-repo views only', async t => {
  const seen: Array<{ name: string; path: string }> = []
  const repositoryActions = (repository: { name: string; path: string }) => {
    seen.push(repository)
    return react.createElement('button', {
      type: 'button',
      'data-repo-action-probe': `${repository.name}:${repository.path}`,
    }, repository.name)
  }

  const panel = await mountPanel(t, 'repo-actions-test', makeFetch(), 1000, { repositoryActions })
  await new Promise(resolve => setTimeout(resolve, 20))

  const titleRow = panel.query('.vcs-column[data-column="history"] .vcs-column-title-row')
  assert.ok(titleRow, 'expected history title row')
  const trailing = titleRow.querySelector('.vcs-title-trailing')
  const layoutWrap = titleRow.querySelector('.vcs-layout-wrap')
  assert.ok(trailing, 'expected .vcs-title-trailing in history title row')
  assert.ok(layoutWrap, 'expected .vcs-layout-wrap in history title row')
  assert.equal(trailing.nextElementSibling, layoutWrap, 'repositoryActions must sit immediately before the layout control')
  assert.equal(trailing.querySelector('[data-repo-action-probe]').getAttribute('data-repo-action-probe'), 'alpha:/ws/alpha')

  // Checking a sibling worktree keeps passing the repository root path, not the worktree path.
  await panel.click(panel.query('.vcs-checkout-button'))
  const topicBox = panel.checkboxes().find(item => item.querySelector('.vcs-menu-item-name').textContent === 'alpha-topic')
  assert.ok(topicBox, 'expected sibling worktree checkbox')
  await panel.click(topicBox)
  await panel.click(panel.query('.vcs-checkout-button'))
  assert.equal(panel.query('[data-repo-action-probe]').getAttribute('data-repo-action-probe'), 'alpha:/ws/alpha')

  // All repositories hides repositoryActions.
  await panel.click(panel.query('[data-all-repositories]'))
  assert.ok(!panel.query('[data-repo-action-probe]'), 'All repositories must omit repositoryActions')
  assert.ok(!panel.query('.vcs-title-trailing'), 'All repositories must omit .vcs-title-trailing wrapper')

  // Returning to a single repository restores repositoryActions.
  await panel.click(panel.query('[data-overview-key="repo:/ws/alpha"]'))
  assert.equal(panel.query('[data-repo-action-probe]').getAttribute('data-repo-action-probe'), 'alpha:/ws/alpha')

  // Tiled view hides the history column and must not render repositoryActions in tile columns.
  await panel.click(panel.query('.vcs-layout-button'))
  await panel.click(panel.query('.vcs-layout-item[data-layout="tiles"]'))
  assert.ok(!panel.query('[data-repo-action-probe]'), 'Tiled view must omit repositoryActions')

  await panel.click(panel.query('.vcs-layout-button'))
  await panel.click(panel.query('.vcs-layout-item[data-layout="repos"]'))
  assert.equal(panel.query('[data-repo-action-probe]').getAttribute('data-repo-action-probe'), 'alpha:/ws/alpha')

  // Opening the operation history hides repositoryActions.
  const opsBtn = panel.query('[data-operation-history]')
  if (opsBtn) {
    await panel.click(opsBtn)
    assert.ok(!panel.query('[data-repo-action-probe]'), 'Operation history must omit repositoryActions')
    await panel.click(panel.query('.vcs-operation-close'))
    assert.equal(panel.query('[data-repo-action-probe]').getAttribute('data-repo-action-probe'), 'alpha:/ws/alpha')
  }

  // Opening the file layer replaces the history column header and omits repositoryActions.
  await panel.click(panel.query('.vcs-tree-file-head'))
  await panel.click(panel.query('.vcs-card-open'))
  assert.ok(!panel.query('[data-repo-action-probe]'), 'File layer must omit repositoryActions')
  assert.ok(seen.every(item => item.path === '/ws/alpha'))
})

test('repositoryActions is omitted when no repositories exist', async t => {
  let called = false
  const panel = await mountPanel(t, 'repo-actions-empty', makeFetch([]), 1000, {
    repositoryActions() {
      called = true
      return react.createElement('button', { 'data-repo-action-probe': 'empty' })
    },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(called, false)
  assert.ok(!panel.query('[data-repo-action-probe]'))
})
