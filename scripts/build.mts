/**
 * Compile src/ to dist/.
 *
 *   src/<path>.ts(x)  → dist/<path>.js     ES module per source file (esbuild, no bundling)
 *   src/<path>.css    → dist/<path>.css.js ES module whose default export is the stylesheet text
 *   src/<path>.ts(x)  → dist/<path>.d.ts   declarations (tsc)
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
    return entry.isFile() ? [path] : []
  }))
  return nested.flat().sort()
}

/** Point relative `.jsx` and `.css` specifiers at the emitted modules. */
function rewriteSpecifiers(code: string): string {
  return code
    .replace(/((?:from|import)\s*\(?\s*["'])(\.{1,2}\/[^"']+)\.jsx(["'])/g, '$1$2.js$3')
    .replace(/((?:from|import)\s*\(?\s*["'])(\.{1,2}\/[^"']+)\.css(["'])/g, '$1$2.css.js$3')
}

async function compile(outDir: string): Promise<void> {
  const files = await walk(src)
  await Promise.all(files.map(async path => {
    const source = await readFile(join(src, path), 'utf8')
    let out: string | undefined
    let code: string | undefined
    if (path.endsWith('.css')) {
      out = `${path}.js`
      code = `export default ${JSON.stringify(source)}\n`
    } else if (/\.tsx?$/.test(path) && !path.endsWith('.d.ts')) {
      out = path.replace(/\.tsx?$/, '.js')
      const result = await transform(source, {
        loader: path.endsWith('.tsx') ? 'tsx' : 'ts',
        format: 'esm',
        target: 'es2022',
        jsx: 'automatic',
        sourcefile: path,
        legalComments: 'inline',
      })
      code = rewriteSpecifiers(result.code)
    }
    if (out === undefined || code === undefined) return
    await mkdir(dirname(join(outDir, out)), { recursive: true })
    await writeFile(join(outDir, out), code)
  }))
  execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.build.json'), '--declarationDir', outDir], {
    cwd: root,
    stdio: 'inherit',
  })
  await Promise.all((await walk(outDir)).filter(path => path.endsWith('.d.ts')).map(async path => {
    const file = join(outDir, path)
    await writeFile(file, rewriteSpecifiers(await readFile(file, 'utf8')))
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
    for (const key of stale) console.error(`dist/${key} is missing, extra, or stale. Run npm run build.`)
    if (stale.length > 0) process.exitCode = 1
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
} else {
  await rm(dist, { recursive: true, force: true })
  await compile(dist)
}
