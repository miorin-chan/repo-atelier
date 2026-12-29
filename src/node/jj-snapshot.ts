/** A colocated snapshot can import Git refs and replace the index. Only POST may run one. */
import { createHash } from 'node:crypto'
import { SharedChangeError } from '../core/errors.js'
import type { SnapshotImpact, SnapshotQuery, SnapshotResult, SnapshotWrite } from '../core/protocol.js'
import { guardCheckout } from './jj-checkout.js'
import { readState, staleChange } from './jj-state.js'
import type { JujutsuRunner } from './jujutsu.js'
import { unavailable } from './jujutsu-inspect.js'
import { readPoints } from './jujutsu-revision-impact.js'
import type { WorktreeChange } from './worktree-ops.js'

async function review(runner: JujutsuRunner, root: string, signal: AbortSignal, expected?: string) {
  const state = await readState(runner, root, signal)
  const { head, affectedWorkspaces, immutable } = state.impact
  if (expected !== undefined && head !== expected) throw staleChange()
  if (affectedWorkspaces.length) throw new SharedChangeError(affectedWorkspaces)
  if (immutable || !state.parents.length) throw unavailable()
  const points = await readPoints(runner, root, signal, state.op, '@::visible_heads()')
  if (!points.has(head) || [...points.values()].some(p => p.ambiguous || p.immutable)) throw unavailable()
  const guard = await guardCheckout(runner, root, signal, state)
  if (!guard.colocated) throw unavailable()
  const disk = await guard.reviewDisk()
  return { state, guard, disk }
}

/** The Git view may offer navigation, but cannot acquire a snapshot fingerprint. */
export async function checkSnapshot(runner: JujutsuRunner, root: string, signal: AbortSignal): Promise<string> {
  return (await review(runner, root, signal)).state.impact.head
}

async function inspect(runner: JujutsuRunner, input: SnapshotQuery, signal: AbortSignal) {
  const { root, context } = input
  const { state, guard, disk } = await review(runner, root, signal, input.head)
  const { head, changeId, workspace } = state.impact
  const fingerprint = createHash('sha256').update(JSON.stringify([context, workspace, changeId, state.parents, guard.fingerprint, disk])).digest('hex')
  return { state, guard, impact: { workspace, head, changeId, fingerprint } }
}

export async function previewSnapshot(runner: JujutsuRunner, input: SnapshotQuery, signal: AbortSignal): Promise<SnapshotImpact> {
  return (await inspect(runner, input, signal)).impact
}

export async function recordSnapshot(runner: JujutsuRunner, input: SnapshotWrite, signal: AbortSignal,
  changed: WorktreeChange, recheck: () => Promise<void>): Promise<SnapshotResult> {
  const { state, guard, impact } = await inspect(runner, input, signal)
  await recheck()
  await guard.recheck()
  if (impact.fingerprint !== input.fingerprint || impact.workspace !== input.workspace) throw staleChange()
  const after = await guard.record(changed)
  if (after.op === state.op) await guard.verify(after.op)
  const { workspace, head, changeId } = after.impact
  return { workspace, head, changeId, changed: after.op !== state.op }
}
