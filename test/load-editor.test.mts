import test from 'node:test'
import assert from 'node:assert/strict'

import { loadClientModule, t, withHarness, type FakeElement } from './.helpers/keyboard-harness.mts'

interface MountedEditor {
  options: any
  destroyed: boolean
}

function deferred<T = unknown>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function fakeEditorFactory(mounted: MountedEditor[]) {
  return (options: any) => {
    const editor = {
      options,
      destroyed: false,
      text: () => options.text,
      setDisk() {},
      replace() {},
      configure() {},
      compare() {},
      position: () => ({ line: 1, top: 0 }),
      showLine() {},
      focus() {},
      closeSearch: () => false,
      destroy() { editor.destroyed = true },
    }
    mounted.push(editor)
    return editor
  }
}

function textApi(filePromise: Promise<unknown>) {
  return {
    file: () => filePromise,
    editableFile: () => filePromise,
    diff: async () => ({ kind: 'unchanged', path: 'a.txt', hunks: [] }),
    compare: async () => ({ kind: 'unchanged', hunks: [] }),
  }
}

function baseProps(api: ReturnType<typeof textApi>, loadEditor: (() => Promise<unknown>) | undefined) {
  return {
    api,
    repo: '/repo',
    version: { scope: 'commit', rev: '1111111111111111111111111111111111111111' },
    path: 'a.txt',
    freshness: '1',
    refusal: null,
    allChanged: false,
    diffTargets: [],
    changeSource: 'commit',
    wrap: true,
    lines: new Map(),
    onSave: undefined,
    loadEditor,
    onShowChange() {},
    onLeave() {},
    onFacts() {},
    control: null,
    t,
  }
}

test('FileView loads editor in parallel with file text and caches resolved loader synchronously', async () => {
  await withHarness(async harness => {
    const { FileView } = await loadClientModule('src/react/detail/FileView.tsx', harness)
    const { react, document } = harness
    const fileRead = deferred()
    const editorLoad = deferred()
    const mounted: MountedEditor[] = []
    let loadCalls = 0
    const loader = () => {
      loadCalls += 1
      return editorLoad.promise
    }
    const factory = fakeEditorFactory(mounted)

    harness.mount(react.createElement(FileView, baseProps(textApi(fileRead.promise), loader)))
    assert.equal(loadCalls, 1, 'editor load starts in parallel with file read')
    assert.ok(document.body.querySelector('.vcs-skeleton') !== null)
    assert.equal(mounted.length, 0)

    // File resolves before editor chunk: stays in loading state until editor arrives.
    fileRead.resolve({ kind: 'text', text: 'hello\n', truncated: false })
    await harness.settle()
    assert.ok(document.body.querySelector('.vcs-skeleton') !== null)
    assert.equal(mounted.length, 0)

    editorLoad.resolve(factory)
    await harness.settle()
    assert.equal(mounted.length, 1)
    assert.equal(mounted[0].options.text, 'hello\n')

    // Remount with the same loader function: never calls loader again and mounts synchronously once text arrives.
    harness.mount(react.createElement('div'))
    await harness.settle()
    assert.equal(mounted[0].destroyed, true)
    const secondFile = { kind: 'text', text: 'world\n', truncated: false }
    harness.mount(react.createElement(FileView, {
      ...baseProps(textApi(Promise.resolve(secondFile)), loader),
      path: 'b.txt',
    }))
    await harness.settle()
    assert.equal(loadCalls, 1, 'cached loader is not called again')
    assert.equal(mounted.length, 2)
    assert.equal(mounted[1].options.text, 'world\n')
  })
})

test('FileView surfaces editor load failures with retry without caching rejections, and skips waiting for binary files', async () => {
  await withHarness(async harness => {
    const { FileView } = await loadClientModule('src/react/detail/FileView.tsx', harness)
    const { react, document } = harness
    const mounted: MountedEditor[] = []
    let attempts = 0
    const flakyLoader = () => {
      attempts += 1
      if (attempts === 1) return Promise.reject(new Error('chunk failed'))
      return Promise.resolve(fakeEditorFactory(mounted))
    }

    const fileApi = textApi(Promise.resolve({ kind: 'text', text: 'retry me\n', truncated: false }))
    harness.mount(react.createElement(FileView, baseProps(fileApi, flakyLoader)))
    await harness.settle()
    const alert = document.body.querySelector('[role="alert"]')
    assert.ok(alert !== null, 'failed editor load renders an alert')
    assert.equal(mounted.length, 0)

    const retry = alert.children.find((child): child is FakeElement => child !== null && typeof child === 'object' && child.tagName === 'BUTTON')
    assert.ok(retry !== undefined, 'failed editor load offers a retry button')
    harness.mouseClick(retry)
    await harness.settle()
    assert.equal(attempts, 2, 'retry invokes loader again')
    assert.equal(mounted.length, 1)
    assert.equal(mounted[0].options.text, 'retry me\n')

    // Binary file renders immediately even when loader stays pending forever.
    const neverLoader = () => new Promise(() => {})
    const binaryApi = textApi(Promise.resolve({ kind: 'binary' }))
    harness.mount(react.createElement(FileView, {
      ...baseProps(binaryApi, neverLoader),
      key: 'binary',
      path: 'image.bin',
    }))
    await harness.settle()
    assert.ok(document.body.querySelector('.vcs-skeleton') === null)
    assert.ok(document.body.textContent.includes(t('browse.binary')))
  })
})

test('FileView uses globalThis.__TEST_EDITOR__ synchronously when loadEditor is omitted', async () => {
  await withHarness(async harness => {
    const { FileView } = await loadClientModule('src/react/detail/FileView.tsx', harness)
    const { react, document } = harness
    const mounted: MountedEditor[] = []
    const previous = globalThis.__TEST_EDITOR__
    globalThis.__TEST_EDITOR__ = fakeEditorFactory(mounted)
    try {
      const fileApi = textApi(Promise.resolve({ kind: 'text', text: 'from test global\n', truncated: false }))
      harness.mount(react.createElement(FileView, baseProps(fileApi, undefined)))
      await harness.settle()
      assert.ok(document.body.querySelector('[role="alert"]') === null)
      assert.equal(mounted.length, 1)
      assert.equal(mounted[0].options.text, 'from test global\n')
    } finally {
      if (previous === undefined) delete globalThis.__TEST_EDITOR__
      else globalThis.__TEST_EDITOR__ = previous
    }
  })
})

test('FileView enters a clean error state when loadEditor is omitted and no test editor is installed', async () => {
  await withHarness(async harness => {
    const { FileView } = await loadClientModule('src/react/detail/FileView.tsx', harness)
    const { react, document } = harness
    const previous = globalThis.__TEST_EDITOR__
    delete globalThis.__TEST_EDITOR__
    try {
      const fileApi = textApi(Promise.resolve({ kind: 'text', text: 'no editor\n', truncated: false }))
      harness.mount(react.createElement(FileView, baseProps(fileApi, undefined)))
      await harness.settle()
      assert.ok(document.body.querySelector('.vcs-skeleton') === null)
      const alert = document.body.querySelector('[role="alert"]')
      assert.ok(alert !== null, 'omitted loadEditor renders an alert')
      assert.ok(alert.textContent.includes(t('browse.fileError')))
      assert.ok(alert.children.find((child): child is FakeElement => child !== null && typeof child === 'object' && child.tagName === 'BUTTON') === undefined, 'unconfigured editor omits dead retry button')

      // Binary files still render normally without an editor factory.
      const binaryApi = textApi(Promise.resolve({ kind: 'binary' }))
      harness.mount(react.createElement(FileView, {
        ...baseProps(binaryApi, undefined),
        key: 'binary-no-editor',
        path: 'image.bin',
      }))
      await harness.settle()
      assert.ok(document.body.querySelector('[role="alert"]') === null)
      assert.ok(document.body.textContent.includes(t('browse.binary')))
    } finally {
      if (previous === undefined) delete globalThis.__TEST_EDITOR__
      else globalThis.__TEST_EDITOR__ = previous
    }
  })
})
