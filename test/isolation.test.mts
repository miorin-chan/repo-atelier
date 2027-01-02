import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Every file under one package directory. */
function filesUnder(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
}

/** The module specifiers one source imports or re-exports. */
function specifiersOf(source: string): string[] {
  return ts.preProcessFile(source, true, true).importedFiles.map(entry => entry.fileName)
}

test('module discovery distinguishes a quoted action from imports and re-exports', () => {
  assert.deepEqual(specifiersOf(`
    const action = ready ? 'from' : 'describe'
    import { a } from"one"
    export * from 'two'
    require('three')
    import('four')
    import 'five'
    type T = import('six').T
  `), ['one', 'two', 'three', 'four', 'five', 'six'])
})

/** Every module specifier statically imported or re-exported by `source` (excluding lazy `import()`). */
function staticSpecifiersOf(source: string): string[] {
  const sf = ts.createSourceFile('module.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const found: string[] = []
  for (const statement of sf.statements) {
    if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))
      && statement.moduleSpecifier !== undefined
      && ts.isStringLiteral(statement.moduleSpecifier)) {
      found.push(statement.moduleSpecifier.text)
    }
  }
  return found
}

/** Every file reachable from `entry` through relative specifiers, with the bare specifiers they name. */
function graphOf(entry: string, readSpecifiers: (source: string) => string[] = specifiersOf): { files: string[], bare: Set<string> } {
  const seen = new Set<string>()
  const bare = new Set<string>()
  const pending = [entry]
  while (pending.length > 0) {
    const file = pending.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    for (const specifier of readSpecifiers(readFileSync(file, 'utf8'))) {
      if (!specifier.startsWith('.')) {
        bare.add(specifier)
        continue
      }
      const target = resolve(dirname(file), specifier)
      const candidates = file.endsWith('.d.ts') ? [target.replace(/\.js$/u, '.d.ts'), target] : [target]
      const found = candidates.find(candidate => existsSync(candidate))
      assert.ok(found !== undefined, `${file} imports missing ${specifier}`)
      pending.push(found)
    }
  }
  return { files: [...seen], bare }
}

test('sources, tests, dist, and the manifest import nothing from @deepseek-ai', () => {
  const offenders = ['src', 'test', 'dist']
    .flatMap(filesUnder)
    .filter(file => /\.(?:m?ts|tsx|js)$/u.test(file))
    .filter(file => specifiersOf(readFileSync(file, 'utf8')).some(specifier => specifier.startsWith('@deepseek-ai/')))
  assert.deepEqual(offenders, [])
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  const dependencies = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
    .flatMap(field => Object.keys(manifest[field] ?? {}))
  assert.deepEqual(dependencies.filter(name => name.startsWith('@deepseek-ai/')), [])
})

const NODE_LEAK = /\bNodeJS\.|\bBuffer\b|<reference types="node"|\bprocess\./u
const LOCALES = ['en', 'zh', 'ja', 'de', 'es', 'fr', 'pt', 'ru']

test('core and react load no Node module and no engine module at runtime', () => {
  for (const entry of ['dist/core/index.js', 'dist/react/index.js', 'dist/react/shell.js', 'dist/react/editor/index.js']) {
    const { files, bare } = graphOf(join(ROOT, entry))
    assert.deepEqual([...bare].filter(specifier => specifier.startsWith('node:')), [], entry)
    assert.deepEqual(files.filter(file => file.includes(`${join('dist', 'node')}`)), [], entry)
  }
  const eagerReact = graphOf(join(ROOT, 'dist/react/index.js'), staticSpecifiersOf)
  assert.deepEqual(
    [...eagerReact.bare].sort(),
    ['@miorin/workspace-repositories/core', '@miorin/workspace-repositories/react', 'react', 'react/jsx-runtime'],
  )
  assert.deepEqual(
    [...eagerReact.bare].filter(specifier => specifier.startsWith('@codemirror/')),
    [],
    'dist/react/index.js must not statically import @codemirror/*',
  )
  assert.deepEqual(
    eagerReact.files.filter(file => file.endsWith(join('dist', 'react', 'editor', 'codemirror.js'))),
    [],
    'dist/react/index.js must not statically import editor/codemirror.js',
  )
  assert.deepEqual(
    eagerReact.files.filter(file => file.includes(join('dist', 'react', 'locales'))),
    [],
    'dist/react/index.js must not statically import locales/*',
  )

  const shell = graphOf(join(ROOT, 'dist/react/shell.js'))
  const forbiddenInShell = [
    join('dist', 'react', 'api.js'),
    join('dist', 'react', 'RepoAtelier.js'),
    join('dist', 'react', 'detail') + '/',
    join('dist', 'react', 'diff') + '/',
    join('dist', 'react', 'history') + '/',
    join('dist', 'react', 'overview') + '/',
    join('dist', 'react', 'editor') + '/',
    join('dist', 'react', 'locales') + '/',
    '.css.js',
  ]
  for (const file of shell.files) {
    for (const pattern of forbiddenInShell) {
      assert.ok(!file.includes(pattern), `shell.js must not reach ${file} (matched ${pattern})`)
    }
  }
  assert.deepEqual(
    [...shell.bare].sort(),
    ['@miorin/workspace-repositories/react', 'react'],
  )

  for (const locale of LOCALES) {
    const entry = join('dist', 'react', 'locales', `${locale}.js`)
    const { files, bare } = graphOf(join(ROOT, entry))
    assert.deepEqual([...bare].filter(specifier => specifier.startsWith('node:')), [], entry)
    assert.deepEqual(files.filter(file => file.includes(`${join('dist', 'node')}`)), [], entry)
    assert.deepEqual([...bare], [`@miorin/workspace-repositories/react/locales/${locale}`], entry)
    const otherLocales = LOCALES.filter(other => other !== locale)
    for (const file of files) {
      for (const other of otherLocales) {
        assert.ok(!file.endsWith(`${other}.js`), `${entry} must not reach ${file}`)
      }
    }
  }

  for (const dir of ['dist/core', 'dist/react']) {
    const jsFiles = filesUnder(dir).filter(file => file.endsWith('.js'))
    assert.ok(jsFiles.length > 0, dir)
    for (const file of jsFiles) {
      const text = readFileSync(file, 'utf8')
      for (const specifier of specifiersOf(text)) {
        assert.ok(!specifier.startsWith('node:'), `${file} imports ${specifier}`)
        if (specifier.startsWith('.')) {
          assert.ok(!resolve(dirname(file), specifier).includes(`${join('dist', 'node')}`), `${file} imports ${specifier}`)
        }
      }
      assert.doesNotMatch(text, NODE_LEAK, file)
    }
  }
})

test('core and react declarations stay independent of node and expose no Node ambient type', () => {
  for (const entry of [
    'dist/core/index.d.ts',
    'dist/react/index.d.ts',
    'dist/react/shell.d.ts',
    'dist/react/editor/index.d.ts',
    ...LOCALES.map(locale => `dist/react/locales/${locale}.d.ts`),
  ]) {
    const { files, bare } = graphOf(join(ROOT, entry))
    assert.deepEqual([...bare].filter(specifier => specifier.startsWith('node:')), [], entry)
    assert.deepEqual(files.filter(file => file.includes(`${join('dist', 'node')}`)), [], entry)
  }
  for (const dir of ['dist/core', 'dist/react']) {
    const dtsFiles = filesUnder(dir).filter(file => file.endsWith('.d.ts'))
    assert.ok(dtsFiles.length > 0, dir)
    for (const file of dtsFiles) {
      const text = readFileSync(file, 'utf8')
      for (const specifier of specifiersOf(text)) {
        assert.ok(!specifier.startsWith('node:'), `${file} imports ${specifier}`)
        if (specifier.startsWith('.')) {
          assert.ok(!resolve(dirname(file), specifier).includes(`${join('dist', 'node')}`), `${file} imports ${specifier}`)
        }
      }
      assert.doesNotMatch(text, NODE_LEAK, file)
    }
  }
})
