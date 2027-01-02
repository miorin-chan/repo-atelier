import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { transformSync } from 'esbuild'

const SHELL_STYLES = [
  'styles/header-and-menus.css',
  'styles/dialogs.css',
  'styles/columns-and-operations.css',
  'styles/timeline.css',
  'styles/change-tree.css',
  'styles/file-layer.css',
  'styles/controls-and-states.css',
  'styles/overview.css',
]

const PANEL_STYLES = [
  ...SHELL_STYLES,
  'diff/staging.css',
  'history/graph.css',
  'RefBrowser.css',
  'RefOperationDialog.css',
]

function readShellStyles() {
  const read = (path: string) => readFileSync(new URL(`../src/react/${path}`, import.meta.url), 'utf8')
  return SHELL_STYLES.map(read).join('\n')
}

function panelSources() {
  const read = (path: string) => readFileSync(new URL(`../src/react/${path}`, import.meta.url), 'utf8')
  return PANEL_STYLES.map(read)
}

test('the panel stylesheets carry no DSH entry-point rules', () => {
  const css = panelSources().join('\n')
  assert.doesNotMatch(css, /\[data-turn-tail\]|\[data-changed-files\]|\.vcs-turn-|\.vcs-tab-/u)
})

test('no function component receives the reserved ref prop (React 18 drops it)', () => {
  // DSH ships React 18: a plain function component receives no "ref" prop there, so
  // <Badge ref={value}> would render the badge with undefined and crash.
  // ForwardRef primitives explicitly forward ref to their underlying DOM element.
  const FORWARD_REF_COMPONENTS = new Set(['Button', 'PrimitiveButton', 'Input', 'DialogTextInput', 'RowButton'])
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(ts|tsx)$/u.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(path)
    }
  }
  walk(new URL('../src/react', import.meta.url).pathname)
  const offenders = []
  for (const path of files) {
    const source = readFileSync(path, 'utf8')
    for (const match of source.matchAll(/<([A-Z][A-Za-z0-9_]*)\b[^>]*?\sref=\{/gsu)) {
      if (FORWARD_REF_COMPONENTS.has(match[1])) continue
      offenders.push(`${path}: <${match[1]} ref={...}>`)
    }
  }
  assert.deepEqual(offenders, [])
})

test('Tooltip wraps only DOM-ref-accepting anchors and no raw HTML title attributes leak in src/react', () => {
  const FORWARD_REF_COMPONENTS = new Set(['Button', 'PrimitiveButton', 'Input', 'DialogTextInput', 'RowButton'])
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(ts|tsx)$/u.test(entry.name) && !entry.name.endsWith('.d.ts')) files.push(path)
    }
  }
  walk(new URL('../src/react', import.meta.url).pathname)
  const badTooltipChildren = []
  const rawHtmlTitles = []
  for (const path of files) {
    const source = readFileSync(path, 'utf8')
    for (const match of source.matchAll(/<Tooltip\b(?:[^>"']|"[^"]*"|'[^']*')*>\s*<([A-Z][A-Za-z0-9_]*)\b/gsu)) {
      if (!FORWARD_REF_COMPONENTS.has(match[1])) badTooltipChildren.push(`${path}: <Tooltip><${match[1]}>`)
    }
    for (const match of source.matchAll(/<([a-z][a-z0-9]*)\b[^>]*?\stitle=/gsu)) {
      rawHtmlTitles.push(`${path}: <${match[1]} title=...>`)
    }
  }
  assert.deepEqual(badTooltipChildren, [])
  assert.deepEqual(rawHtmlTitles, [])
})

test('selection styles target the classes and attributes the components set', () => {
  const read = (path: string) => readFileSync(new URL(`../src/react/${path}`, import.meta.url), 'utf8')
  const css = readShellStyles()
  const timeline = read('history/Timeline.tsx')
  const tree = read('detail/ChangeTree.tsx')

  // Timeline rows mark the selected node with aria-current, and so does the style.
  assert.match(timeline, /'aria-current': index === selectedRow \? 'true'/u)
  assert.match(css, /\.vcs-timeline-row\[aria-current='true'\]/u)

  // The change tree marks the row being read with aria-current="location";
  // the style matches any aria-current value.
  assert.match(tree, /aria-current=\{reading \? 'location' : undefined\}/u)
  assert.match(css, /\.vcs-tree-row\[aria-current\]/u)
  assert.doesNotMatch(css, /aria-selected/u)
})

test('text fields show focus on the rounded wrapper without a second outline inside', () => {
  const css = readShellStyles()
  const controls = css.match(/\.vcs-root :where\((.+)\):focus-visible \{\s*outline:/u)?.[1].split(/,\s*/u) ?? []
  assert.ok(!controls.includes('input') && !controls.includes('[tabindex]'), 'exclude even tabbable text inputs')
  assert.ok(controls.includes("input[type='checkbox']"), 'checkboxes keep their own focus ring')
  const fields = css.match(/:is\(([^)]+)\) input:focus \{\s*outline: none;/u)?.[1].split(/,\s*/u) ?? []
  for (const field of ['.vcs-overview-search', '.vcs-finder-search', '.vcs-dialog-input-wrap']) {
    assert.ok(fields.includes(field), `suppress the inner focus outline in ${field}`)
  }
  for (const wrap of ['.vcs-overview-search', '.vcs-input-fallback[data-vcs-fallback]']) {
    assert.ok(css.includes(`${wrap}:focus-within {\n  border-color: var(--atelier-alias-state-business-primary);`))
  }
})

test('focus marks use the host focus color and leave sticky rows opaque', () => {
  const css = readShellStyles()
    .replace(/\/\*[\s\S]*?\*\//gu, '')
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
    .map(([, selector, body]) => ({ parts: selector.split(',').map(part => part.trim()), body }))

  // Every ring names the host focus color and falls back to the host's own
  // default, which the host clears for pointer input.
  const rings = css.match(/var\(--atelier-focus-ring-color[^;]*/gu) ?? []
  assert.ok(rings.length >= 4)
  for (const ring of rings) {
    assert.match(ring, /^var\(--atelier-focus-ring-color, var\(--atelier-alias-state-business-primary\)\)/u)
  }

  // brand-primary is near black or white in the host themes; it never marks
  // focus, the cursor, or the current row.
  const offenders = rules
    .filter(rule => rule.parts.some(part => /focus|aria-current/u.test(part)) && /brand-primary/u.test(rule.body))
    .flatMap(rule => rule.parts)
  assert.deepEqual(offenders, [])

  // Row states paint a pill under the content, never the row's own
  // background, so a stuck group or file head stays opaque while it is
  // hovered, current, or focused.
  const rowStates = rules.filter(rule => /(^|;|\s)background:/u.test(rule.body)
    && rule.parts.some(part => /\.vcs-(tree|timeline)-row/u.test(part) && /:hover|:focus|\[aria-current/u.test(part)))
  assert.ok(rowStates.length >= 3)
  for (const rule of rowStates) {
    for (const part of rule.parts.filter(candidate => /\.vcs-(tree|timeline)-row/u.test(candidate))) {
      assert.match(part, /::before$/u, part)
    }
  }
})

test('the change tree exposes disclosure semantics and one tab stop', () => {
  const read = (path: string) => readFileSync(new URL(`../src/react/${path}`, import.meta.url), 'utf8')
  const css = readShellStyles()
  const tree = [
    read('detail/ChangeTree.tsx'),
    read('detail/useTreeScrollAnchor.ts'),
    read('detail/useChangeTreeNavigation.ts'),
  ].join('\n')

  // Every expandable row announces its state and controls its content.
  assert.match(tree, /aria-expanded=\{row\.expanded\}/u)
  assert.match(tree, /aria-expanded=\{expanded\}/u)
  assert.match(tree, /aria-controls=\{bodyId\}/u)
  // Roving tabindex: the whole tree is one Tab stop.
  assert.match(tree, /tabIndex=\{atCursor \? 0 : -1\}/u)
  // Hunk jumps locate the markers the diff renderer already writes.
  assert.match(tree, /data-diff-hunk-header/u)
  // The file head sticks below the group head, so at most two rows hold the top.
  assert.match(css, /\.vcs-tree\[data-grouped\] \.vcs-tree-file-head-wrap \{\s*top: calc\(var\(--vcs-timeline-open-row\) \+ var\(--vcs-row-height\)\);/u)
})

test('a long branch list leaves the worktree list its height in the checkout menu', () => {
  const css = readShellStyles()
  assert.match(css, /\.vcs-checkout-menu\[data-branches\] \.vcs-worktree-section \{\s*flex: none;/u)
})

test('sizes set on host buttons outrank the single class of the host button', () => {
  const read = (path: string) => readFileSync(new URL(`../src/react/${path}`, import.meta.url), 'utf8')
  assert.match(read('diff/staging.css'), /\.vcs-diff-selection-bar \.vcs-diff-selection-btn \{[^}]*height: 24px;/u)
})

test('long refs, menu items, and dialog selects keep single-line ellipsis and stay readable', () => {
  const read = (path: string) => readFileSync(new URL(`../src/react/${path}`, import.meta.url), 'utf8')
  const css = readShellStyles()
  const menu = read('RefActionsMenu.tsx')

  // text-overflow: ellipsis does not apply to flex containers; ref pills must
  // be inline-block and action menu labels must sit inside .vcs-menu-item-name.
  assert.match(css, /\.vcs-ref \{\s*display: inline-block;[\s\S]*?text-overflow: ellipsis;/u)
  assert.match(menu, /<span className="vcs-menu-item-name">\{label\}<\/span>/u)
  assert.match(css, /\.vcs-menu-item-name \{[\s\S]*?min-width: 0;[\s\S]*?text-overflow: ellipsis;/u)

  // Long remote names in dialog <select> stay on one truncated line with a
  // visible caret instead of wrapping out of the fixed-height control.
  assert.match(css, /select\.vcs-dialog-input \{[\s\S]*?appearance: none;[\s\S]*?padding-right: 26px;[\s\S]*?overflow: hidden;[\s\S]*?text-overflow: ellipsis;[\s\S]*?white-space: nowrap;/u)

  // Timeline ref pills shrink before pushing +N and SHA offscreen; the step shows those in full.
  assert.match(css, /\.vcs-timeline-meta > \.vcs-ref:not\(\.vcs-ref-more, \.vcs-ref-head\) \{\s*flex: 0 1 auto;/u)
  assert.match(css, /\.vcs-node-rest :is\(\.vcs-ref, \.vcs-activity-repo\) \{\s*max-width: 100%;/u)

  // Worktree and branch menus keep the shared range toggle pinned in their top
  // header row, mark the active trigger button with a compact filter icon when
  // narrowed, and pair checkout with sync or new change in one segmented control.
  assert.match(css, /\.vcs-picker-header \{[\s\S]*?flex: none;/u)
  assert.match(css, /\.vcs-picker-button\[data-filtered\] \.vcs-filter-icon \{[\s\S]*?color: var\(--atelier-alias-brand-primary\);/u)
  assert.match(css, /\.vcs-checkout-group \{[^}]*height: 26px;[^}]*overflow: hidden;[^}]*border: 0\.5px solid var\(--atelier-alias-border-l2\);/u)
  assert.match(css, /\.vcs-checkout-group > \.vcs-picker-wrap:not\(:last-child\) \{\s*border-inline-end: 0\.5px solid var\(--atelier-alias-border-l2\);/u)
  assert.match(css, /\.vcs-checkout-group > \.vcs-picker-wrap:not\(:last-child\) \.vcs-picker-button \{\s*border-start-end-radius: 0;\s*border-end-end-radius: 0;/u)
  assert.match(css, /\.vcs-checkout-group > :is\(\.vcs-sync, \.vcs-new-change\):not\(:first-child\) \{\s*border-start-start-radius: 0;\s*border-end-start-radius: 0;/u)
  assert.match(css, /\.vcs-checkout-group :is\(\.vcs-picker-button, \.vcs-sync\):focus-visible \{\s*outline-offset: calc\(-1 \* var\(--atelier-focus-ring-width, 2px\)\);/u)
  assert.doesNotMatch(css, /\.vcs-picker-button \.vcs-chevron/u)
})

test('every column header has the same two rows: a title row that yields its name last and a tools row', () => {
  const css = readShellStyles()
  assert.match(css, /\.vcs-column-head \{[^}]*flex-direction: column;[^}]*white-space: nowrap;/u)
  assert.match(css, /\.vcs-column-title-row,\s*\.vcs-column-tools \{[^}]*border-bottom: 0\.5px solid var\(--atelier-alias-border-l3\);[^}]*overflow: hidden;/u)
  assert.match(css, /\.vcs-column-title-row \{[^}]*height: var\(--vcs-header-height, 44px\);/u)
  assert.match(css, /\.vcs-column-tools \{[^}]*height: var\(--vcs-tools-height, 36px\);/u)
  assert.match(css, /\.vcs-column-subject \{[^}]*flex: 1 1 auto;[^}]*min-width: 0;[^}]*overflow: hidden;/u)
  // Rare actions keep their place at the end; frequent ones and the notice shrink first.
  assert.match(css, /\.vcs-column-tools-end \{[^}]*flex: none;[^}]*margin-inline-start: auto;/u)
  // Folded columns are context: they give up width before the subject does.
  assert.match(css, /\.vcs-column-context \{[^}]*flex: 0 1000 auto;[^}]*max-width: 40%;/u)
  // A repository's directory gives up its width before the repository's own name.
  assert.match(css, /\.vcs-repo-dir \{[^}]*flex: 0 1 auto;[^}]*min-width: 0;/u)
  assert.match(css, /\.vcs-repo-base \{[^}]*flex: none;[^}]*max-width: 100%;/u)
  // The progress sweep runs along the bottom of both rows.
  assert.match(css, /\.vcs-progress \{[^}]*top: calc\(var\(--vcs-header-height, 44px\) \+ var\(--vcs-tools-height, 36px\) - 2px\);/u)
  // A step's tools take no row of their own: they lie over the end of its timeline row, whose text stops before them.
  assert.match(css, /\.vcs-step-bar \{[^}]*top: var\(--vcs-timeline-open-row\);[^}]*[^-]height: 0;/u)
  assert.match(css, /\.vcs-timeline-entry\[data-open\] \.vcs-timeline-row \{[^}]*padding-right: calc\([^;]*var\(--vcs-step-tools, 0px\)\);/u)
  // Crumbs and title jumps are gone: names in the headers are text.
  assert.doesNotMatch(css, /\.vcs-crumb|\.vcs-title-jump|\.vcs-column-fold|\.vcs-column-actions/u)
  // A column never paints past its width, so an overflowing header cannot scroll the panel sideways.
  assert.match(css, /\.vcs-column \{[^}]*overflow: clip;/u)
  // Both columns share the base surface and abut across zero-width hairlines;
  // tiled cards lift onto card-fill so their outlines stay legible on bg-base.
  assert.doesNotMatch(css, /--atelier-specific-sidebar-fill/u)
  assert.match(css, /\.vcs-divider,\s*\.vcs-resizer \{[^}]*width: 0;/u)
  assert.match(css, /\.vcs-divider::before,\s*\.vcs-resizer::before \{[^}]*width: 0\.5px;/u)
  assert.match(css, /\.vcs-resizer::after \{[^}]*inset-inline: -4px;/u)
  assert.match(css, /\.vcs-resizer\[data-dragging\]::after \{[^}]*opacity: 1;/u)
  assert.match(css, /\.vcs-tile-column \{[^}]*--vcs-tile-surface: var\(--atelier-alias-card-fill, var\(--atelier-alias-bg-layer-1\)\);[^}]*border: 0\.5px solid var\(--atelier-alias-border-l2\);/u)
  // The old top bar and the overview drawer are gone.
  assert.doesNotMatch(css, /\.vcs-topbar|data-overview|data-single-column/u)
})

test('expanded file card keeps opaque sticky wrapper, solid/dashed merged bars, and hover-only horizontal scrollbars', async () => {
  const { diffStyles } = await import('@miorin/workbench-ui/diff')
  const read = (path: string) => readFileSync(new URL(`../src/react/${path}`, import.meta.url), 'utf8')
  const shellCss = readShellStyles()
  const diffCss = `${diffStyles('--atelier-', 'vcs-diff')}\n${read('diff/staging.css')}`
  const tree = read('detail/ChangeTree.tsx')

  // Card sticky wrapper stays opaque over base background; non-sticky body clips bottom corners.
  assert.match(shellCss, /\.vcs-tree-file-head-wrap \{[^}]*background: var\(--atelier-alias-bg-base\);/u)
  assert.match(shellCss, /\.vcs-tree-file-head-wrap\[data-open\] > \.vcs-card-head::before \{[^}]*border-radius:/u)
  assert.match(shellCss, /\.vcs-card-body \{[\s\S]*?overflow: hidden;/u)
  // The cursor pill and the open card share one rectangle, so opening a file keeps the pill in place.
  const pillRect = 'inset-inline: var\\(--vcs-pill-left\\) var\\(--vcs-pill-end\\);'
  assert.match(shellCss, new RegExp(`\\.vcs-tree-row::before \\{\\s*${pillRect}`, 'u'))
  assert.match(shellCss, new RegExp(`\\.vcs-tree-file-head-wrap\\[data-open\\] > \\.vcs-card-head::before \\{[^}]*${pillRect}`, 'u'))
  assert.match(shellCss, /\.vcs-card-body \{\s*margin-right: var\(--vcs-pill-end\);\s*margin-left: calc\(var\(--vcs-gutter\) \+ var\(--vcs-pill-left\)\);/u)
  // Rows declare only their level; no open-only geometry moves the head or its pill.
  assert.match(tree, /'--vcs-level': row\.depth \+ \(grouped \? 1 : 0\)/u)
  assert.doesNotMatch(tree, /paddingLeft/u)
  assert.doesNotMatch(shellCss, /\[data-open\][^{]*\.vcs-tree-file-head(?:::before)? \{/u)

  // Merged view unstaged lines use a dashed 3px left bar without shifting line numbers.
  assert.match(diffCss, /\[data-stage-state='unstaged'\] > \.vcs-diff-number:first-of-type[\s\S]*?repeating-linear-gradient/u)

  // Diff horizontal scrollbars stay overflow-x: auto (no layout jump) and reveal thumb only on hover or scroll.
  assert.match(diffCss, /\.vcs-diff-column\{[^}]*overflow-x:auto/u)
  assert.doesNotMatch(diffCss, /\.vcs-diff-column\{[^}]*overflow-x:scroll/u)
  assert.match(diffCss, /--atelier-scrollbar-thumb:\s*transparent/u)
  assert.match(diffCss, /\.vcs-diff-body\[data-h-scrolling\]/u)

  // Hunk headers stay pinned to the visible card width so focusing a wide diff never scrolls off-gutter.
  assert.match(diffCss, /\.vcs-diff-surface\{container-type:inline-size;/u)
  assert.match(diffCss, /\.vcs-diff-hunk-header\{position:sticky;left:0;width:100cqi/u)
})

test('styles avoid elevation shadows and round every circle and pill', async () => {
  const { diffStyles } = await import('@miorin/workbench-ui/diff')
  const shellCss = readShellStyles()
  const diffCss = `${diffStyles('--atelier-', 'vcs-diff')}\n${readFileSync(new URL('../src/react/diff/staging.css', import.meta.url), 'utf8')}`
  assert.doesNotMatch(shellCss, /--atelier-alias-shadow/u)
  assert.doesNotMatch(diffCss, /--atelier-alias-shadow/u)

  // Every 50% circle and 999px pill overrides DSH's global superellipse(1.5) with corner-shape: round.
  const blocks = [...shellCss.replace(/\/\*[\s\S]*?\*\//gu, '').matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
  const roundRules = blocks.filter(([, , body]) => /border-radius:\s*(?:50%|999px)\s*;/u.test(body))
  assert.ok(roundRules.length >= 10)
  for (const [, selector, body] of roundRules) {
    assert.match(body, /corner-shape:\s*round\s*;/u, `missing corner-shape: round on ${selector.trim()}`)
  }
})

test('the stylesheet and inline colors resolve tokens under the host prefix', async () => {
  const reactEntry = await import('../dist/react/index.js')
  const { ATELIER_TOKEN_PREFIX, atelierStyles, tokenVar } = reactEntry
  const { workspaceRepositoriesStyles } = await import('@miorin/workspace-repositories/react')
  const { diffStyles } = await import('@miorin/workbench-ui/diff')
  assert.equal('DICTIONARIES' in reactEntry, false, './react must not re-export DICTIONARIES')
  assert.equal('provideAtelierTokenPrefix' in reactEntry, false)
  assert.equal('provideAtelierPrimitives' in reactEntry, false)
  const sources = panelSources()
  for (const css of sources) {
    assert.doesNotMatch(css, /--dsw-/u)
    assert.doesNotMatch(css, /--wb-/u)
    assert.doesNotMatch(css, /--(?:dsh|ds|shiki)-/u)
  }
  const renderPanel = (prefix: string) => PANEL_STYLES.map(path => (
    path === 'diff/staging.css'
      ? `${diffStyles(prefix, 'vcs-diff')}\n${transformSync(readFileSync(new URL(`../src/react/${path}`, import.meta.url), 'utf8'), { loader: 'css', minify: true, target: 'es2022' }).code.trimEnd()}`
      : transformSync(readFileSync(new URL(`../src/react/${path}`, import.meta.url), 'utf8'), { loader: 'css', minify: true, target: 'es2022' }).code.trimEnd()
  )).join('\n')
  const expected = renderPanel(ATELIER_TOKEN_PREFIX)
  assert.equal(atelierStyles(), `${workspaceRepositoriesStyles(ATELIER_TOKEN_PREFIX)}\n${expected}`)
  assert.equal(atelierStyles(''), atelierStyles())
  const hosted = atelierStyles('--dsw-')
  assert.doesNotMatch(hosted, /--atelier-/u)
  assert.doesNotMatch(hosted, /--ws-repo-/u)
  assert.doesNotMatch(hosted, /--wb-/u)
  assert.equal(hosted, `${workspaceRepositoriesStyles('--dsw-')}\n${renderPanel('--dsw-').replaceAll(ATELIER_TOKEN_PREFIX, '--dsw-')}`)
  assert.equal(atelierStyles('--dsw'), hosted)

  for (const path of PANEL_STYLES) {
    assert.ok(existsSync(new URL(`../dist/react/${path}.js`, import.meta.url)), `missing dist/react/${path}.js`)
    const dtsUrl = new URL(`../dist/react/${path}.d.ts`, import.meta.url)
    assert.ok(existsSync(dtsUrl), `missing dist/react/${path}.d.ts`)
    assert.equal(readFileSync(dtsUrl, 'utf8'), 'declare const css: string\nexport default css\n')
  }

  assert.equal(tokenVar('alias-bg-base'), 'var(--atelier-alias-bg-base)')
  assert.equal(tokenVar('alias-bg-base', '--dsw-'), 'var(--dsw-alias-bg-base)')
  assert.equal(tokenVar('alias-bg-base', '--dsw'), 'var(--dsw-alias-bg-base)')
  assert.equal(tokenVar('alias-bg-base', ''), 'var(--atelier-alias-bg-base)')
})
