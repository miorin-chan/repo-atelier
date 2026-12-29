/**
 * Unsaved edits of working-tree files.
 *
 * A draft is what the reader typed into one file, together with the file as it
 * was on disk when they typed it. Drafts outlive the editor that made them:
 * they stay when another file, another node, or another column takes its place,
 * and `sessionStorage` carries them across a reload of the window. A draft too
 * large for the storage stays in memory alone, which {@link isDraftStored}
 * reports so the editor can say so. Every view of the window shares them.
 */

import { useCallback, useSyncExternalStore } from 'react'
import { isLineEnding } from '../core/edit.js'
import type { EditableFile } from '../core/edit.js'

/** One unsaved edit. */
export interface Draft {
  /** The file on disk the edit started from; a save is refused once the disk holds another. */
  file: EditableFile
  text: string
}

/** Prefix that keeps drafts apart from the panel's other session state. */
const KEY_PREFIX = 'vcs-draft:'

/** How long typing settles before a draft is written to the session storage. */
const STORE_DELAY_MS = 250

let drafts: Map<string, Draft> | null = null
/** Drafts the storage did not take. */
const unstored = new Set<string>()
const waiting = new Map<string, ReturnType<typeof setTimeout>>()
const listeners = new Set<() => void>()
/** The paths with a draft in each repository, rebuilt when one appears or goes, so readers can compare by identity. */
let paths = new Map<string, ReadonlySet<string>>()

const NO_PATHS: ReadonlySet<string> = new Set()

function keyOf(repo: string, path: string): string {
  return JSON.stringify([repo, path])
}

function storage(): Storage | undefined {
  try {
    return globalThis.sessionStorage
  } catch {
    return undefined
  }
}

/** Rebuild one stored draft, or null when it is not one this version wrote. */
function parseDraft(raw: string | null | undefined): Draft | null {
  if (raw === null || raw === undefined) return null
  try {
    const { file, text } = JSON.parse(raw) as Partial<Draft>
    if (typeof text !== 'string' || typeof file?.path !== 'string' || typeof file.text !== 'string'
      || typeof file.version !== 'string' || !isLineEnding(file.lineEnding)) return null
    return { file: { path: file.path, text: file.text, lineEnding: file.lineEnding, version: file.version }, text }
  } catch {
    return null
  }
}

/** Every draft of the window, read from the session storage once. */
function all(): Map<string, Draft> {
  if (drafts !== null) return drafts
  drafts = new Map()
  // The same function each time, so reading again never adds a second listener.
  globalThis.addEventListener?.('pagehide', flushDrafts)
  const store = storage()
  for (let at = 0; at < (store?.length ?? 0); at += 1) {
    const key = store?.key(at)
    if (key?.startsWith(KEY_PREFIX) !== true) continue
    const draft = parseDraft(store?.getItem(key))
    if (draft !== null) drafts.set(key.slice(KEY_PREFIX.length), draft)
  }
  indexPaths(drafts)
  return drafts
}

function indexPaths(current: ReadonlyMap<string, Draft>): void {
  const next = new Map<string, Set<string>>()
  for (const key of current.keys()) {
    const [repo, path] = JSON.parse(key) as [string, string]
    next.set(repo, (next.get(repo) ?? new Set()).add(path))
  }
  paths = next
}

/** Write one draft to the session storage, or drop it there. */
function store(key: string): void {
  waiting.delete(key)
  const draft = all().get(key)
  try {
    if (draft === undefined) storage()?.removeItem(KEY_PREFIX + key)
    else if (storage() === undefined) unstored.add(key)
    else {
      storage()!.setItem(KEY_PREFIX + key, JSON.stringify(draft))
      if (unstored.delete(key)) notify()
    }
  } catch {
    // The storage is full. An older copy there would come back after a reload as if it were the latest.
    storage()?.removeItem(KEY_PREFIX + key)
    if (!unstored.has(key)) {
      unstored.add(key)
      notify()
    }
  }
}

function notify(): void {
  for (const listener of [...listeners]) listener()
}

/** Write the drafts still waiting for typing to settle. */
export function flushDrafts(): void {
  for (const [key, timer] of [...waiting]) {
    clearTimeout(timer)
    store(key)
  }
}

/** The unsaved edit of one file, if there is one. */
export function readDraft(repo: string, path: string): Draft | undefined {
  return all().get(keyOf(repo, path))
}

/** Update a single entry. Publish the new path index once the whole change is ready. */
function setDraft(key: string, draft: Draft | null): void {
  if (draft === null) {
    all().delete(key)
    unstored.delete(key)
  } else {
    all().set(key, draft)
  }
  clearTimeout(waiting.get(key))
  if (draft === null) store(key)
  else waiting.set(key, setTimeout(() => { store(key) }, STORE_DELAY_MS))
}

/** Keep one file's unsaved edit, or drop it once it is saved or reverted. */
export function writeDraft(repo: string, path: string, draft: Draft | null): void {
  const key = keyOf(repo, path)
  const known = all().has(key)
  if (draft === null && !known) return
  setDraft(key, draft)
  if (known !== (draft !== null)) indexPaths(all())
  notify()
}

/** Move all the edits together, or return the occupied destination and leave every edit in place. */
export function moveDrafts(repo: string, to: (path: string) => string): string | undefined {
  const current = draftPaths(repo)
  const sources = new Map<string, string>()
  for (const path of current) {
    const target = to(path)
    if (target === path) continue
    if (current.has(target) || sources.has(target)) return target
    sources.set(target, path)
  }
  if (sources.size === 0) return undefined
  for (const [target, path] of sources) {
    const draft = readDraft(repo, path)!
    setDraft(keyOf(repo, path), null)
    setDraft(keyOf(repo, target), { ...draft, file: { ...draft.file, path: target } })
  }
  indexPaths(all())
  notify()
  return undefined
}

/** Whether a reload of the window would bring this file's draft back. */
export function isDraftStored(repo: string, path: string): boolean {
  return !unstored.has(keyOf(repo, path))
}

/** Hear about every change to any draft. */
export function subscribeDrafts(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Forget every draft in memory; tests use it to read the storage again, as a reload does. */
export function resetDrafts(): void {
  for (const timer of waiting.values()) clearTimeout(timer)
  waiting.clear()
  unstored.clear()
  drafts = null
  paths = new Map()
}

/** The paths of one repository that hold unsaved edits. */
export function draftPaths(repo: string): ReadonlySet<string> {
  all()
  return paths.get(repo) ?? NO_PATHS
}

/** {@link draftPaths}, followed as drafts come and go. */
export function useDraftPaths(repo: string | null): ReadonlySet<string> {
  const read = useCallback(() => (repo === null ? NO_PATHS : draftPaths(repo)), [repo])
  return useSyncExternalStore(subscribeDrafts, read, read)
}

/**
 * What a new reading of the disk means for an open edit.
 *
 * - `same`: the disk still holds the file the edit started from.
 * - `adopt`: the edit starts from the new reading. The text itself changes
 *   only when nothing was typed.
 * - `conflict`: both the disk and the text changed, and the reader chooses.
 */
export type DiskChange = 'same' | 'adopt' | 'conflict'

export function diskChange(base: EditableFile, text: string, disk: EditableFile): DiskChange {
  if (disk.version === base.version && disk.text === base.text) return 'same'
  const untouched = text === base.text
  const rewritten = disk.text !== base.text || disk.lineEnding !== base.lineEnding
  return untouched || !rewritten || text === disk.text ? 'adopt' : 'conflict'
}
