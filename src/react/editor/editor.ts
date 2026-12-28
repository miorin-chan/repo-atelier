/**
 * The text editor the file layer mounts, as the panel sees it.
 *
 * The implementation is CodeMirror (`codemirror.ts`). Nothing else in the panel
 * names CodeMirror, so its types stay out of the package's declarations, and a
 * test can stand a plain object in for the editor, which needs a real layout.
 *
 * Lines are 1-based and count the text on disk, not the edited one: change
 * marks, reading positions, and comparisons all number that text. The editor
 * carries them through the edits.
 */

import type { CodeHighlighter } from '../primitives.js'
import type { LineMarks } from '../detail/browse.js'

/** What the editor shows beside the text, each replaceable while it is open. */
export interface EditorSettings {
  wrap: boolean
  marks: LineMarks
  highlight: CodeHighlighter
}

export interface EditorOptions extends EditorSettings {
  parent: HTMLElement
  /** The text on disk or in the version, with line feeds only. */
  text: string
  readOnly: boolean
  /** The accessible name. */
  label: string
  /** The editor's own strings, by the English phrase it asks for. */
  phrases: Readonly<Record<string, string>>
  onChange: () => void
  /** The save keys; `leave` returns to the changes afterwards. */
  onSave: (leave: boolean) => void
  /** A click on the change mark of one line. */
  onShowChange: (line: number) => void
  /** Every difference of {@link TextEditor.compare} has been settled. */
  onCompared: () => void
}

/** Where the reader is: the cursor's line while it is in view, else the first line in view. */
export interface EditorPosition {
  line: number
  /** How far below the top of the view the line stands, in CSS pixels. */
  top: number
}

export interface TextEditor {
  text(): string
  /** Name the text on disk that lines are counted in; the edited text stays. */
  setDisk(text: string): void
  /** Replace the text with the smallest change, so the cursor and the view stay where they are. */
  replace(text: string, options: { undoable: boolean }): void
  configure(settings: Partial<EditorSettings>): void
  /** Show how the text differs from another one, with a choice at each difference; null ends it. */
  compare(other: string | null): void
  position(): EditorPosition
  /** Put the cursor on a line and show it, `top` pixels below the top of the view or in its middle. */
  showLine(line: number, top?: number): void
  focus(): void
  /** Close the find bar; false when it was not open. */
  closeSearch(): boolean
  destroy(): void
}

export type CreateEditor = (options: EditorOptions) => TextEditor
