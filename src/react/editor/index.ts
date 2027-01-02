/**
 * Standalone CodeMirror editor entry (`@miorin/repo-atelier/react/editor`).
 *
 * Hosts that code-split the panel pass `createEditor` through
 * `RepoAtelierProps.loadEditor` so the file layer downloads CodeMirror only
 * when a reader opens a text file.
 */

export { createEditor } from './codemirror.js'
export type { CreateEditor, EditorOptions, EditorPosition, EditorSettings, TextEditor } from './editor.js'
