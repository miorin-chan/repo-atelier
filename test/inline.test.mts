/**
 * Which deletion and addition are two versions of one line, what differs
 * between them, and whether the difference is local.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { compareLine, isDiffStyle, isLocalChange, pairRewrites, sliceSpans } from '@miorin/workbench-ui/diff'

/** A comparison as text: `[-old-]` and `{+new+}` around the parts one side alone has. */
function marked(segments: ReturnType<typeof compareLine>['segments']) {
  return segments.map(({ kind, text }) => (kind === 'del' ? `[-${text}-]` : kind === 'add' ? `{+${text}+}` : text)).join('')
}

/** The pairs of a change as `[del, add]`. */
function pairs(...args: Parameters<typeof pairRewrites>) {
  return pairRewrites(...args).map(({ del, add }) => [del, add])
}

test('compareLine marks whole words and characters of scripts without spaces', () => {
  const cases = [
    ['const total = 1', 'const count = 1', 'const [-total-]{+count+} = 1'],
    ['  return a', '    return a', '  {+  +}return a'],
    ['每一行文件的修改显示', '每一行文件的改动显示', '每一行文件的[-修改-]{+改动+}显示'],
    ['done 👩‍💻', 'done 👨‍💻', 'done [-👩‍💻-]{+👨‍💻+}'],
    ['a()', 'a()', 'a()'],
    ['', 'x', '{+x+}'],
  ]
  for (const [before, after, expected] of cases) assert.equal(marked(compareLine(before, after).segments), expected)
})

test('compareLine offsets cut every segment out of the line it belongs to', () => {
  const lines = [
    ['  <button onClick={go}>去 👍🏽</button>', '    <Link to={go} replace>前往 👍</Link>'],
    ['f(a, b, c)', 'f(b, c, a)'],
    ['gone', ''],
  ]
  for (const [before, after] of lines) {
    const { segments } = compareLine(before, after)
    for (const { kind, text, at } of segments) {
      assert.equal((kind === 'del' ? before : after).slice(at, at + text.length), text)
    }
    assert.equal(segments.filter(({ kind }) => kind !== 'add').map(({ text }) => text).join(''), before)
    assert.equal(segments.filter(({ kind }) => kind !== 'del').map(({ text }) => text).join(''), after)
  }
})

test('compareLine joins changes around an island shorter than both, and keeps a longer one', () => {
  assert.equal(marked(compareLine('call(first, second)', 'call(third, fourth)').segments), 'call([-first, second-]{+third, fourth+})')
  assert.equal(marked(compareLine('a = keepThis + 1', 'b = keepThis + 2').segments), '[-a-]{+b+} = keepThis + [-1-]{+2+}')
})

test('a change is local while most of the text stays and few places change', () => {
  const local = (before: string, after: string) => isLocalChange(compareLine(before, after))
  assert.equal(local('const size = readSize(path, 10)', 'const size = readSize(path, 20)'), true)
  assert.equal(local('    value', 'value'), true, 'an indentation change keeps all visible text')
  // Rejected: too little stays, although one place changed.
  assert.equal(local('return oldName', 'return somethingElseEntirely(42)'), false)
  // Rejected: too many places, although most of the text stays.
  assert.equal(local('x1 = first; y1 = second; z1 = third; w1 = fourth', 'x2 = first; y2 = second; z2 = third; w2 = fourth'), false)
  assert.equal(local('x1 = first; y1 = second; z1 = third; w1 = fourth', 'x2 = first; y2 = second; z2 = third; w1 = fourth'), true)
})

test('each style merges its own share of one change', () => {
  const dels = ['const width = 10', 'legacy()']
  const adds = ['import { x } from "y"', 'const width = 20', 'modern(options)']
  assert.deepEqual(pairs(dels, adds, 'lines'), [])
  assert.deepEqual(pairs(dels, adds, 'auto'), [[0, 1]], 'lines pair by what they share, not by position')
  assert.deepEqual(pairs(dels, adds, 'inline'), [[0, 1], [1, 2]], 'the rest pairs in order between the local rewrites')
})

test('local pairs never cross and keep the most text', () => {
  const [a, b] = ['const alpha = compute(1)', 'let beta = measure(2)']
  assert.deepEqual(pairs([a, b], [b.replace('2', '3'), a.replace('1', '4')], 'auto').length, 1)
  // The first addition is close enough to pair, and the second is closer.
  assert.deepEqual(pairs(['open(file, mode)'], ['open(file, flags)', 'open(file, mode, x)'], 'auto'), [[0, 1]])
})

test('a refused pair stays apart in every style', () => {
  const [dels, adds] = [['const a = 1'], ['const a = 2']]
  for (const style of ['auto', 'inline'] as const) {
    assert.deepEqual(pairs(dels, adds, style), [[0, 0]])
    assert.deepEqual(pairs(dels, adds, style, () => false), [])
    // Merged, a changed line ending would show nothing.
    assert.deepEqual(pairs(['same\r'], ['same'], style), [])
    assert.deepEqual(pairs(['same'], ['same'], style), [])
  }
  assert.deepEqual(pairs(['one', 'two'], ['uno', 'dos'], 'inline', (del: number, add: number) => del === 1 && add === 1), [[1, 1]])
})

test('oversized changes fall back without weighing every pair', () => {
  // 33 × 33 lines pass the line limit, so a line pairs only with the one at its own position.
  const lines = Array.from({ length: 33 }, (_, at) => `const entry${at} = register(${at})`)
  const next = lines.map(line => line.replace(')', ', true)'))
  assert.deepEqual(pairs(lines, next, 'auto'), lines.map((_, at) => [at, at]))
  assert.deepEqual(pairs(lines, ['added()', ...next], 'auto').some(([del, add]) => add === del + 1), false)
  assert.deepEqual(pairs(lines.slice(0, 31), ['added()', ...next.slice(0, 31)], 'auto'), lines.slice(0, 31).map((_, at) => [at, at + 1]))
  // Past the word limit the differing middle is one change, though every other word in it stayed.
  const words = (suffix: string) => Array.from({ length: 150 }, (_, at) => (at % 2 === 0 ? `w${at}${suffix}` : `unchanged${at}`)).join(' ')
  assert.deepEqual(compareLine(`head ${words('')} tail`, `head ${words('x')} tail`).segments.map(({ kind }) => kind), ['same', 'del', 'add', 'same'])
})

test('sliceSpans keeps each token style inside a segment', () => {
  const [keyword, plain] = [{ color: 'red' }, { color: 'black' }]
  const spans = [{ text: 'const', style: keyword }, { text: ' total', style: plain }]
  assert.deepEqual(sliceSpans(spans, 3, 8), [{ text: 'st', style: keyword }, { text: ' to', style: plain }])
  assert.deepEqual(sliceSpans(spans, 5, 11), [{ text: ' total', style: plain }])
  assert.deepEqual(sliceSpans(spans, 11, 11), [])
})

test('isDiffStyle accepts the three styles alone', () => {
  assert.deepEqual(['auto', 'lines', 'inline', 'split', '', null, undefined, 0].filter(isDiffStyle), ['auto', 'lines', 'inline'])
})
