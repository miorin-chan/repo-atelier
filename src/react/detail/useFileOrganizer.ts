/**
 * Carrying out what the file tree asks: one action at a time, straight to the
 * disk, with everything the panel remembers about a file following it.
 *
 * The Host answers each action with the step that undoes it. The steps are
 * kept per repository above the timeline node, so undo still works after the
 * layer was closed and opened again. Drafts, reading lines, open directories,
 * and the opened file are the panel's own, so a move carries them along and
 * undo carries them back.
 */

import { useCallback, useRef, useState } from 'react'
import { isAtOrBelow, isDirPath, movedPath, topmostPaths } from '../../core/files.js'
import type { FileAction, FileMove } from '../../core/files.js'
import type { ApiFailure } from '../api.js'
import { draftPaths, moveDrafts, readDraft, writeDraft } from '../drafts.js'
import type { Draft } from '../drafts.js'
import { retiredWrite } from '../writeProtection.js'
import { ancestorDirs, openTreeDirs } from './browse.js'
import type { OpenFile } from './FilePane.jsx'
import { FILE_STEPS_MAX, summarizeMove } from './organize.js'
import type { DeleteQuestion, FileStep, FileSteps, OrganizeOutcome } from './organize.js'
import { moveReadingLines, readingLineKey } from './reading-line.js'
import type { ReadingLine, ReadingLines, ReadVersion } from './reading-line.js'

/** What the line under the tree says. */
export type OrganizeNotice =
  | { kind: 'done', step: FileStep }
  | { kind: 'undone' }
  | { kind: 'failed' | 'retired', error: ApiFailure }
  /** The typed name is not a path. */
  | { kind: 'name' }
  /** The created file holds an unsaved edit, which undoing would leave without its file. */
  | { kind: 'draft', path: string }
  /** An unsaved edit already occupied the destination before the move. */
  | { kind: 'move-draft', path: string }
  /** The Host moved the files, but a new draft kept the edits at their original paths. */
  | { kind: 'drafts-kept', path: string }

export interface OrganizerContext {
  repo: string
  version: ReadVersion
  /** Send one action to the Host. */
  onOrganize: (action: FileAction) => Promise<OrganizeOutcome>
  steps: FileSteps
  file: OpenFile
  onFile: (file: OpenFile) => void
  /** Open a file that was just created, with the keyboard in its text. */
  onCreated: (path: string) => void
  dirs: readonly string[]
  onDirs: (dirs: string[]) => void
  lines: ReadingLines
  /** Where the opened text is being read. */
  place: () => Pick<ReadingLine, 'line' | 'top'> | null
}

/** The commands of the tree. Each answers with the row the cursor belongs on, or null when nothing changed. */
export interface FileOrganizer {
  create(path: string): Promise<string | null>
  move(moves: readonly FileMove[]): Promise<string | null>
  remove(paths: readonly string[]): Promise<boolean>
  undo(): Promise<string | null>
  canUndo: boolean
  notice: OrganizeNotice | null
  onNotice: (notice: OrganizeNotice | null) => void
}

/** The question a deletion waits on, and how to answer it. */
export interface AskedDelete extends DeleteQuestion {
  answer: (agreed: boolean) => void
}

/** Undo steps the Host will never carry out: what they would undo is gone or has changed. */
const SPENT_CODES = new Set(['file-undo-stale', 'not-found'])

/** A draft can outlive the file or folder that would have blocked the move on disk. */
function destinationDraft(repo: string, moves: readonly FileMove[]): string | undefined {
  return [...draftPaths(repo)].find(path => moves.some(({ to }) => isAtOrBelow(path, to)))
}

/** The commands, the question a deletion waits on, and a number that changes with every finished action. */
export function useFileOrganizer(context: OrganizerContext | null): { organizer: FileOrganizer | null, asked: AskedDelete | null, revision: number } {
  const latest = useRef(context)
  latest.current = context
  const [notice, setNotice] = useState<OrganizeNotice | null>(null)
  const [asked, setAsked] = useState<AskedDelete | null>(null)
  const [revision, setRevision] = useState(0)

  /** Send one action; a refusal goes to the line under the tree. */
  const send = useCallback(async ({ onOrganize, version }: OrganizerContext, action: FileAction): Promise<OrganizeOutcome> => {
    const outcome = await onOrganize(action)
    if (outcome.status === 'answered') {
      if (outcome.answer.outcome !== 'confirm') setRevision(value => value + 1)
    } else {
      const error = outcome.status === 'busy' ? { code: 'busy' } : outcome.error
      setNotice({ kind: version.scope === 'commit' && retiredWrite(error) ? 'retired' : 'failed', error })
    }
    return outcome
  }, [])
  const setSteps = useCallback(({ repo, steps }: OrganizerContext, change: (steps: readonly FileStep[]) => readonly FileStep[]) => {
    steps.set(repo, change(steps.get(repo) ?? []).slice(-FILE_STEPS_MAX))
  }, [])
  const finish = useCallback((at: OrganizerContext, step: FileStep) => {
    setSteps(at, steps => [...steps, step])
    setNotice({ kind: 'done', step })
  }, [setSteps])

  const blocked = useCallback((repo: string, moves: readonly FileMove[]) => {
    const path = destinationDraft(repo, moves)
    if (path === undefined) return false
    setNotice({ kind: 'move-draft', path })
    return true
  }, [])

  /** Check again after the Host replies: other views can edit a destination while the move runs. */
  const follow = useCallback((repo: string, moves: readonly FileMove[]) => {
    const at = latest.current
    const to = (path: string) => movedPath(path, moves)
    const opened = at?.repo === repo && at.file.path !== null ? to(at.file.path) : null
    // The view notes its line under the old name when it closes, so the new name takes it first.
    const read = at === null || opened === null || opened === at.file.path ? null : at.place()
    const conflict = destinationDraft(repo, moves) ?? moveDrafts(repo, to)
    if (conflict !== undefined || at?.repo !== repo) return conflict
    const { version, file, onFile, dirs, onDirs, lines } = at
    moveReadingLines(lines, repo, to)
    if (opened !== null && read !== null) lines.set(readingLineKey(repo, opened), { ...read, version })
    onDirs(openTreeDirs(dirs.map(to), ancestorDirs(moves[0]!.to)))
    if (opened !== file.path) onFile({ ...file, path: opened, focus: null })
    return undefined
  }, [])

  const create = useCallback(async (path: string): Promise<string | null> => {
    const outcome = await send(latest.current!, { action: 'create', path })
    if (outcome.status !== 'answered' || outcome.answer.outcome !== 'done') return null
    const at = latest.current!
    finish(at, { undo: outcome.answer.undo, summary: { kind: 'created', path }, drafts: [], closed: null })
    at.onDirs(openTreeDirs(at.dirs, ancestorDirs(path)))
    if (!isDirPath(path)) at.onCreated(path)
    return path
  }, [finish, send])

  const move = useCallback(async (moves: readonly FileMove[]): Promise<string | null> => {
    const before = latest.current!
    if (blocked(before.repo, moves)) return null
    const outcome = await send(before, { action: 'move', moves: [...moves] })
    if (outcome.status !== 'answered' || outcome.answer.outcome !== 'done') return null
    const conflict = follow(before.repo, moves)
    finish(before, {
      undo: outcome.answer.undo, summary: summarizeMove(moves), drafts: [], closed: null,
      ...(conflict === undefined ? {} : { draftsStayed: true }),
    })
    if (conflict !== undefined) setNotice({ kind: 'drafts-kept', path: conflict })
    return moves[0]!.to
  }, [blocked, finish, follow, send])

  const remove = useCallback(async (paths: readonly string[]): Promise<boolean> => {
    const { repo } = latest.current!
    const targets = topmostPaths(paths)
    const within = (path: string) => targets.some(target => isAtOrBelow(path, target))
    const drafts = [...draftPaths(repo)].filter(within).length
    let outcome = await send(latest.current!, { action: 'delete', paths: targets, ask: drafts > 0 ? 'always' : 'unrecorded' })
    if (outcome.status === 'answered' && outcome.answer.outcome === 'confirm') {
      const { unrecorded } = outcome.answer
      const agreed = await new Promise<boolean>(answer => { setAsked({ paths: targets, unrecorded, drafts, answer }) })
      setAsked(null)
      if (!agreed) return false
      outcome = await send(latest.current!, { action: 'delete', paths: targets, ask: 'never' })
    }
    if (outcome.status !== 'answered' || outcome.answer.outcome !== 'done') return false
    const at = latest.current!
    const taken = [...draftPaths(repo)].filter(within)
      .map(path => [path, readDraft(repo, path)] as const)
      .filter((entry): entry is readonly [string, Draft] => entry[1] !== undefined)
    const closed = at.file.path !== null && within(at.file.path) ? at.file.path : null
    finish(at, {
      undo: outcome.answer.undo, summary: { kind: 'deleted', path: targets[0]!, count: targets.length }, drafts: taken, closed,
    })
    for (const [path] of taken) writeDraft(repo, path, null)
    if (closed !== null) at.onFile({ ...at.file, path: null, focus: null })
    return true
  }, [finish, send])

  const undo = useCallback(async (): Promise<string | null> => {
    const before = latest.current!
    const { repo, steps } = before
    const step = steps.get(repo)?.at(-1)
    if (step === undefined) return null
    const { summary } = step
    if (step.undo.kind === 'move' && !step.draftsStayed && blocked(repo, step.undo.moves)) return null
    if (summary.kind === 'created') {
      const path = [...draftPaths(repo)].find(draft => isAtOrBelow(draft, summary.path))
      if (path !== undefined) {
        setNotice({ kind: 'draft', path })
        return null
      }
    }
    const outcome = await send(before, { action: 'undo', undo: step.undo })
    if (outcome.status !== 'answered') {
      if (outcome.status === 'failed' && SPENT_CODES.has(outcome.error.code ?? '')) setSteps(before, all => all.filter(other => other !== step))
      return null
    }
    setSteps(before, all => all.filter(other => other !== step))
    setNotice({ kind: 'undone' })
    if (step.undo.kind === 'move') {
      const conflict = step.draftsStayed ? undefined : follow(repo, step.undo.moves)
      if (conflict !== undefined) setNotice({ kind: 'drafts-kept', path: conflict })
      return step.undo.moves[0]!.to
    }
    const at = latest.current!
    if (summary.kind === 'created') {
      if (at.file.path !== null && isAtOrBelow(at.file.path, summary.path)) at.onFile({ ...at.file, path: null, focus: null })
      return summary.path
    }
    for (const [path, draft] of step.drafts) if (readDraft(repo, path) === undefined) writeDraft(repo, path, draft)
    if (at.file.path === null && step.closed !== null) at.onFile({ ...at.file, path: step.closed, focus: null })
    return summary.kind === 'deleted' ? summary.path : null
  }, [blocked, follow, send, setSteps])

  if (context === null) return { organizer: null, asked: null, revision }
  const canUndo = (context.steps.get(context.repo)?.length ?? 0) > 0
  return { organizer: { create, move, remove, undo, canUndo, notice, onNotice: setNotice }, asked, revision }
}
