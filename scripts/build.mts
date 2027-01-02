/**
 * Compile src/ to dist/.
 *
 *   src/<path>.ts(x)  → dist/<path>.js       ES module per source file (esbuild, no bundling)
 *   src/<path>.css    → dist/<path>.css.js   ES module whose default export is the minified stylesheet text
 *   src/<path>.css    → dist/<path>.css.d.ts type declaration for the emitted stylesheet module
 *   src/<path>.ts(x)  → dist/<path>.d.ts     declarations (tsc)
 *
 * Relative `.jsx` and `.css` specifiers are rewritten to the emitted `.js` and
 * `.css.js` modules, so Node and bundlers load dist/ without a CSS loader.
 *
 *   node scripts/build.mts           write dist/
 *   node scripts/build.mts --check   fail when dist/ is missing or stale
 */

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const { transform }: typeof import('esbuild') = require('esbuild')

const root = fileURLToPath(new URL('..', import.meta.url))
const src = join(root, 'src')
const dist = join(root, 'dist')
const tsc = require.resolve('typescript/bin/tsc')
const check = process.argv.includes('--check')

/** Every file under one directory, as paths relative to it. */
async function walk(dir: string, prefix = ''): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(dir, prefix), { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const nested = await Promise.all(entries.map(async entry => {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) return walk(dir, path)
    if (entry.isFile()) return [path]
    throw new Error(`Unsupported file system entry: ${join(dir, path)}`)
  }))
  return nested.flat().sort()
}

const CSS_DECLARATION = 'declare const css: string\nexport default css\n'

/** Point relative `.jsx` and `.css` specifiers at the emitted modules. */
function rewriteSpecifiers(code: string): string {
  const edits = ts.preProcessFile(code, true, true).importedFiles
    .flatMap(entry => {
      if (!/^\.{1,2}\//u.test(entry.fileName)) return []
      const next = entry.fileName.endsWith('.jsx')
        ? `${entry.fileName.slice(0, -4)}.js`
        : entry.fileName.endsWith('.css')
          ? `${entry.fileName}.js`
          : undefined
      if (next === undefined) return []
      // TypeScript 5.7 preProcessFile reports `pos` at the opening quote and `end = pos + fileName.length`.
      const quote = code[entry.pos]
      const start = entry.pos + 1
      const end = entry.end + 1
      if ((quote !== '"' && quote !== "'") || code[end] !== quote || code.slice(start, end) !== entry.fileName) {
        throw new Error(`Unexpected module specifier span for ${entry.fileName}`)
      }
      return [{ start, end, next }]
    })
    .sort((left, right) => right.start - left.start)
  let result = code
  for (const edit of edits) {
    result = `${result.slice(0, edit.start)}${edit.next}${result.slice(edit.end)}`
  }
  return result
}

async function compile(outDir: string): Promise<void> {
  const files = await walk(src)
  await Promise.all(files.map(async path => {
    const source = await readFile(join(src, path), 'utf8')
    if (path.endsWith('.css')) {
      const minified = await transform(source, {
        loader: 'css',
        minify: true,
        target: 'es2022',
        sourcefile: path,
      })
      await mkdir(dirname(join(outDir, path)), { recursive: true })
      await Promise.all([
        writeFile(join(outDir, `${path}.js`), `export default ${JSON.stringify(minified.code.trimEnd())}\n`),
        writeFile(join(outDir, `${path}.d.ts`), CSS_DECLARATION),
      ])
      return
    }
    if (!/\.tsx?$/.test(path) || path.endsWith('.d.ts')) return
    const out = path.replace(/\.tsx?$/, '.js')
    const result = await transform(source, {
      loader: path.endsWith('.tsx') ? 'tsx' : 'ts',
      format: 'esm',
      target: 'es2022',
      jsx: 'automatic',
      sourcefile: path,
      legalComments: 'inline',
    })
    await mkdir(dirname(join(outDir, out)), { recursive: true })
    await writeFile(join(outDir, out), rewriteSpecifiers(result.code))
  }))
  execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.build.json'), '--declarationDir', outDir], {
    cwd: root,
    stdio: 'inherit',
  })
  await Promise.all((await walk(outDir)).filter(path => path.endsWith('.d.ts')).map(async path => {
    const file = join(outDir, path)
    const content = await readFile(file, 'utf8')
    const rewritten = rewriteSpecifiers(content)
    if (rewritten !== content) await writeFile(file, rewritten)
  }))
}

async function snapshot(dir: string): Promise<Map<string, Buffer>> {
  const files = await walk(dir)
  return new Map(await Promise.all(files.map(async path => [path, await readFile(join(dir, path))] as const)))
}

if (check) {
  const stage = await mkdtemp(join(tmpdir(), 'repo-atelier-check-'))
  try {
    await compile(stage)
    const [expected, actual] = await Promise.all([snapshot(stage), snapshot(dist)])
    const stale = [...new Set([...expected.keys(), ...actual.keys()])]
      .sort()
      .filter(key => !(actual.has(key) && expected.get(key)?.equals(actual.get(key) ?? Buffer.alloc(0))))
    for (const key of stale) console.error(`dist/${key} is missing, extra, or stale. Run pnpm run build.`)
    if (stale.length > 0) process.exitCode = 1
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
} else {
  await rm(dist, { recursive: true, force: true })
  await compile(dist)
}
