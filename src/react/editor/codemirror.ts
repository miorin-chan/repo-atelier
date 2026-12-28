/** The file layer's editor on CodeMirror; see `editor.ts` for what it promises. */

import { cursorPageDown, cursorPageUp, defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { indentUnit } from '@codemirror/language'
import { diff, getChunks, unifiedMergeView } from '@codemirror/merge'
import { closeSearchPanel, highlightSelectionMatches, search, searchKeymap, searchPanelOpen } from '@codemirror/search'
import {
  ChangeSet, Compartment, EditorSelection, EditorState, Prec, RangeSet, RangeSetBuilder, StateEffect, StateField, Text, Transaction,
} from '@codemirror/state'
import type { Extension } from '@codemirror/state'
import {
  Decoration, EditorView, gutter, GutterMarker, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, ViewPlugin,
} from '@codemirror/view'
import type { DecorationSet, KeyBinding, ViewUpdate } from '@codemirror/view'
import type { CSSProperties } from 'react'
import { changeStep, DOWN, movement, pageStep, UP } from '../keys.js'
import type { CodeHighlighter, HighlightSpan } from '../primitives.js'
import type { LineMarks } from '../detail/browse.js'
import type { EditorOptions, EditorPosition, EditorSettings, TextEditor } from './editor.js'

/** Lines highlighted at a time; a longer text is highlighted further as the reader reaches it. */
const HIGHLIGHT_LINES = 5_000

/** How long typing settles before the text is highlighted again. */
const HIGHLIGHT_DELAY_MS = 120

/** Bounds of one text comparison, past which it reports whole blocks as changed. */
const DIFF_LIMITS = { scanLimit: 1_000, timeout: 100 }

/** The changes that turn one text into another, small enough to keep what lies between them in place. */
function changesBetween(from: Text, to: Text): ChangeSet {
  if (from.eq(to)) return ChangeSet.empty(from.length)
  const before = from.toString()
  const after = to.toString()
  return ChangeSet.of(diff(before, after, DIFF_LIMITS).map(change => ({
    from: change.fromA, to: change.toA, insert: Text.of(after.slice(change.fromB, change.toB).split('\n')),
  })), from.length)
}

/** The bar and wedge beside the lines the node changed. */
class ChangeMarker extends GutterMarker {
  constructor(readonly changed: boolean, readonly above: boolean, readonly below: boolean) { super() }

  override eq(other: ChangeMarker): boolean {
    return other.changed === this.changed && other.above === this.above && other.below === this.below
  }

  override toDOM(view: EditorView): Node {
    const mark = view.dom.ownerDocument.createElement('span')
    mark.className = 'vcs-file-mark'
    mark.toggleAttribute('data-changed', this.changed)
    mark.toggleAttribute('data-deleted-above', this.above)
    mark.toggleAttribute('data-deleted-below', this.below)
    mark.title = view.state.phrase(this.changed ? 'Show this change' : 'Show the deleted lines')
    return mark
  }
}

/** The text on disk, how the edits lead from it to the document, and the node's marks on it. */
interface DiskText {
  text: Text
  toDocument: ChangeSet
  marks: LineMarks
  markers: RangeSet<ChangeMarker>
}

const setDiskText = StateEffect.define<Text>()
const setMarks = StateEffect.define<LineMarks>()

function placeMarkers(text: Text, toDocument: ChangeSet, { changed, deletedBefore }: LineMarks): RangeSet<ChangeMarker> {
  const lines = new Map<number, { changed: boolean, above: boolean, below: boolean }>()
  const at = (line: number) => {
    const known = lines.get(line) ?? { changed: false, above: false, below: false }
    lines.set(line, known)
    return known
  }
  for (const line of changed) if (line <= text.lines) at(line).changed = true
  for (const line of deletedBefore) {
    if (line <= text.lines) at(line).above = true
    else at(text.lines).below = true
  }
  const builder = new RangeSetBuilder<ChangeMarker>()
  for (const [line, mark] of [...lines].sort(([a], [b]) => a - b)) {
    const { from } = text.line(line)
    builder.add(from, from, new ChangeMarker(mark.changed, mark.above, mark.below))
  }
  return builder.finish().map(toDocument)
}

const NO_MARKS: LineMarks = { changed: new Set(), deletedBefore: new Set() }

const diskText = StateField.define<DiskText>({
  create: state => ({
    text: state.doc, toDocument: ChangeSet.empty(state.doc.length), marks: NO_MARKS, markers: RangeSet.empty,
  }),
  update(value, transaction) {
    let next = value
    if (transaction.docChanged) {
      next = {
        ...next, toDocument: next.toDocument.compose(transaction.changes), markers: next.markers.map(transaction.changes),
      }
    }
    for (const effect of transaction.effects) {
      if (effect.is(setDiskText)) {
        const toDocument = changesBetween(effect.value, transaction.newDoc)
        next = { ...next, text: effect.value, toDocument, markers: placeMarkers(effect.value, toDocument, next.marks) }
      } else if (effect.is(setMarks)) {
        next = { ...next, marks: effect.value, markers: placeMarkers(next.text, next.toDocument, effect.value) }
      }
    }
    return next
  },
})

/** The line of the text on disk a document position belongs to. */
function diskLine(state: EditorState, position: number): number {
  const { text, toDocument } = state.field(diskText)
  return text.lineAt(toDocument.invertedDesc.mapPos(position, -1)).number
}

/** The document position a line of the text on disk starts at. */
function documentPosition(state: EditorState, line: number): number {
  const { text, toDocument } = state.field(diskText)
  const start = text.line(Math.max(1, Math.min(line, text.lines))).from
  return state.doc.lineAt(toDocument.mapPos(start, 1)).from
}

/** The first line of each run of marked lines, in document order. */
function changeStops(state: EditorState): number[] {
  const starts: number[] = []
  let last = -1
  for (const cursor = state.field(diskText).markers.iter(); cursor.value !== null; cursor.next()) {
    const line = state.doc.lineAt(cursor.from).number
    if (line !== last + 1) starts.push(line)
    last = line
  }
  return starts
}

/** One highlighted run's style as inline CSS. */
function cssText(style: CSSProperties): string {
  return Object.entries(style)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([name, value]) => `${name.startsWith('--') ? name : name.replace(/[A-Z]/gu, letter => `-${letter.toLowerCase()}`)}:${value}`)
    .join(';')
}

const setHighlight = StateEffect.define<CodeHighlighter>()

/**
 * Colors from the host's highlighter, which reads a whole text. While typing,
 * the colors move with the text; once it settles, the text is read again.
 */
function hostHighlighting(initial: CodeHighlighter): Extension {
  const styles = new Map<string, Decoration>()
  const markOf = (style: CSSProperties): Decoration => {
    const css = cssText(style)
    const known = styles.get(css) ?? Decoration.mark({ attributes: { style: css } })
    styles.set(css, known)
    return known
  }
  return ViewPlugin.fromClass(class {
    decorations: DecorationSet = Decoration.none
    highlight = initial
    lines: HighlightSpan[][] = []
    /** The lines the current colors were read for. */
    covered = 0
    timer: ReturnType<typeof setTimeout> | undefined

    constructor(readonly view: EditorView) {
      this.read()
      this.draw()
    }

    update(update: ViewUpdate) {
      const highlight = update.transactions.flatMap(transaction => transaction.effects)
        .reduce((current, effect) => (effect.is(setHighlight) ? effect.value : current), this.highlight)
      if (highlight !== this.highlight) {
        this.highlight = highlight
        this.read()
        this.draw()
        return
      }
      if (update.docChanged) {
        this.decorations = this.decorations.map(update.changes)
        this.lines = []
        clearTimeout(this.timer)
        this.timer = setTimeout(() => {
          this.timer = undefined
          this.read()
          this.draw()
          // An empty update makes the view take the new colors.
          this.view.dispatch({})
        }, HIGHLIGHT_DELAY_MS)
        return
      }
      if (!update.viewportChanged || this.timer !== undefined) return
      if (this.lastVisibleLine() > this.covered && this.covered < update.state.doc.lines) this.read()
      this.draw()
    }

    lastVisibleLine(): number {
      return this.view.state.doc.lineAt(this.view.viewport.to).number
    }

    read() {
      const { doc } = this.view.state
      this.covered = Math.min(doc.lines, Math.ceil(Math.max(1, this.lastVisibleLine()) / HIGHLIGHT_LINES) * HIGHLIGHT_LINES)
      this.lines = this.highlight(doc.sliceString(0, doc.line(this.covered).to)) ?? []
    }

    draw() {
      const { doc } = this.view.state
      const builder = new RangeSetBuilder<Decoration>()
      for (const range of this.view.visibleRanges) {
        for (let at = range.from; at <= range.to;) {
          const line = doc.lineAt(at)
          let from = line.from
          for (const span of this.lines[line.number - 1] ?? []) {
            const to = Math.min(line.to, from + span.text.length)
            if (to > from && Object.keys(span.style).length > 0) builder.add(from, to, markOf(span.style))
            from = to
          }
          at = line.to + 1
        }
      }
      this.decorations = builder.finish()
    }

    destroy() {
      clearTimeout(this.timer)
    }
  }, { decorations: plugin => plugin.decorations })
}

/** The indentation a text already uses: a tab, or its first indented line's spaces. */
function indentation(text: string): string {
  if (/^\t/mu.test(text)) return '\t'
  return /^( {2,8})\S/mu.exec(text)?.[1] ?? '  '
}

/** Bindings the layer answers itself: `Esc` returns to the changes, and there is no go-to-line bar. */
const withoutOwnKeys = (bindings: readonly KeyBinding[]) => bindings.filter(binding => (
  binding.key !== 'Escape' && binding.key !== 'Mod-Alt-g' && binding.key !== 'Mod-Enter'))

/** Move the cursor to the start of a line and show it. */
function moveToLine(view: EditorView, line: number, y: 'nearest' | 'center' = 'nearest'): void {
  const { from } = view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines)))
  view.dispatch({ selection: EditorSelection.cursor(from), effects: EditorView.scrollIntoView(from, { y }) })
}

/** A text that takes no input moves with the change tree's keys. */
function readingKeys(event: KeyboardEvent, view: EditorView): boolean {
  const page = pageStep(event)
  if (page !== 0) return page > 0 ? cursorPageDown(view) || true : cursorPageUp(view) || true
  const line = view.state.doc.lineAt(view.state.selection.main.head).number
  const change = changeStep(event)
  if (change !== 0) {
    const stops = changeStops(view.state)
    const next = change > 0 ? stops.find(stop => stop > line) : stops.filter(stop => stop < line).at(-1)
    if (next !== undefined) moveToLine(view, next, 'center')
    return true
  }
  const direction = movement(event)
  if (direction === UP || direction === DOWN) {
    moveToLine(view, line + (direction === DOWN ? 1 : -1))
    return true
  }
  if (event.key !== 'Home' && event.key !== 'End') return false
  moveToLine(view, event.key === 'Home' ? 1 : view.state.doc.lines)
  return true
}

/** The two choices at one difference: keep the text as it is, or take the other side's. */
function choiceButton(view: { phrase: (text: string) => string }, type: 'accept' | 'reject', action: (event: MouseEvent) => void): HTMLElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'vcs-button vcs-merge-choice'
  button.textContent = view.phrase(type === 'accept' ? 'Keep mine' : 'Use the disk version')
  button.addEventListener('mousedown', action)
  return button
}

export function createEditor(options: EditorOptions): TextEditor {
  const { parent, text, readOnly, label, phrases, onChange, onSave, onShowChange, onCompared } = options
  const wrapping = new Compartment()
  const comparing = new Compartment()
  let comparison = false
  const save = (leave: boolean) => () => {
    onSave(leave)
    return true
  }
  const showChange = (view: EditorView, line: { from: number }) => {
    let marked = false
    view.state.field(diskText).markers.between(line.from, line.from, () => { marked = true })
    if (marked) onShowChange(diskLine(view.state, line.from))
    return marked
  }
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: Text.of(text.split('\n')),
      extensions: [
        EditorState.lineSeparator.of('\n'),
        EditorState.phrases.of(phrases),
        EditorState.tabSize.of(4),
        EditorView.contentAttributes.of(readOnly ? { 'aria-label': label, tabindex: '0' } : { 'aria-label': label }),
        readOnly ? [
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          Prec.high(EditorView.domEventHandlers({ keydown: readingKeys })),
        ] : [
          history(),
          indentUnit.of(indentation(text)),
          Prec.highest(keymap.of([{ key: 'Mod-s', run: save(false) }, { key: 'Mod-Enter', run: save(true) }])),
          keymap.of([...historyKeymap, indentWithTab]),
        ],
        search({ top: true }),
        highlightSelectionMatches(),
        keymap.of([...withoutOwnKeys(searchKeymap), { key: 'Escape', run: closeSearchPanel, scope: 'editor search-panel' }]),
        keymap.of(withoutOwnKeys(defaultKeymap)),
        lineNumbers(),
        diskText,
        gutter({
          class: 'vcs-file-marks',
          markers: current => current.state.field(diskText).markers,
          domEventHandlers: { click: showChange },
        }),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        hostHighlighting(options.highlight),
        wrapping.of(options.wrap ? EditorView.lineWrapping : []),
        comparing.of([]),
        EditorView.updateListener.of(update => {
          if (update.docChanged) onChange()
          if (comparison && getChunks(update.state)?.chunks.length === 0) onCompared()
        }),
      ],
    }),
  })
  view.dispatch({ effects: setMarks.of(options.marks) })

  /** The height of the view, or 0 while it is not laid out. */
  const viewTop = () => view.scrollDOM.scrollTop - view.documentPadding.top
  return {
    text: () => view.state.doc.toString(),
    setDisk(disk) {
      view.dispatch({ effects: setDiskText.of(Text.of(disk.split('\n'))) })
    },
    replace(next, { undoable }) {
      const changes = changesBetween(view.state.doc, Text.of(next.split('\n')))
      if (!changes.empty) view.dispatch({ changes, annotations: Transaction.addToHistory.of(undoable) })
    },
    configure({ wrap, marks, highlight }: Partial<EditorSettings>) {
      const effects: StateEffect<unknown>[] = []
      if (wrap !== undefined) effects.push(wrapping.reconfigure(wrap ? EditorView.lineWrapping : []))
      if (marks !== undefined) effects.push(setMarks.of(marks))
      if (highlight !== undefined) effects.push(setHighlight.of(highlight))
      if (effects.length > 0) view.dispatch({ effects })
    },
    compare(other) {
      comparison = false
      view.dispatch({
        effects: comparing.reconfigure(other === null ? [] : unifiedMergeView({
          original: Text.of(other.split('\n')),
          diffConfig: DIFF_LIMITS,
          mergeControls: (type, action) => choiceButton(view.state, type, action),
        })),
      })
      if (other === null) return
      comparison = true
      const first = getChunks(view.state)?.chunks[0]
      if (first !== undefined) view.dispatch({ effects: EditorView.scrollIntoView(Math.min(first.fromB, view.state.doc.length), { y: 'center' }) })
    },
    position(): EditorPosition {
      const top = viewTop()
      const cursor = view.lineBlockAt(view.state.selection.main.head)
      const inView = view.scrollDOM.clientHeight === 0
        || (cursor.bottom > top && cursor.top < top + view.scrollDOM.clientHeight)
      const block = inView ? cursor : view.lineBlockAtHeight(top)
      return { line: diskLine(view.state, block.from), top: Math.max(0, block.top - top) }
    },
    showLine(line, top) {
      const position = documentPosition(view.state, line)
      view.dispatch({
        selection: EditorSelection.cursor(position),
        effects: EditorView.scrollIntoView(position, top === undefined ? { y: 'center' } : { y: 'start', yMargin: top }),
      })
    },
    focus: () => { view.focus() },
    closeSearch: () => searchPanelOpen(view.state) && closeSearchPanel(view),
    destroy: () => { view.destroy() },
  }
}
