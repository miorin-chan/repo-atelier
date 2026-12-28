/**
 * Panel commands the application shortcuts and host tab bindings send to a
 * mounted panel: fold or unfold the Repositories column, toggle the tiles, or
 * refresh. A command sent before its Session's panel mounts waits for it, so a
 * shortcut that opens the tab still applies.
 */

/** One panel command. */
export type PanelCommand = 'overview' | 'tile' | 'refresh'

type Listener = (command: PanelCommand) => void

const listeners = new Map<string, Set<Listener>>()
const pending = new Map<string, PanelCommand>()

/** Forget undelivered commands when their scope or the owning adapter goes away. */
export function clearPendingCommands(scopeId?: string): void {
  if (scopeId === undefined) pending.clear()
  else pending.delete(scopeId)
}

/** Send a command to the Session's panel, or keep it until the panel listens. */
export function sendPanelCommand(scopeId: string, command: PanelCommand): void {
  const set = listeners.get(scopeId)
  if (set === undefined || set.size === 0) {
    pending.set(scopeId, command)
    return
  }
  for (const listener of set) listener(command)
}

/** Receive the commands of one Session's panel. */
export function onPanelCommand(scopeId: string, listener: Listener): () => void {
  const set = listeners.get(scopeId) ?? new Set<Listener>()
  set.add(listener)
  listeners.set(scopeId, set)
  const waiting = pending.get(scopeId)
  if (waiting !== undefined) {
    pending.delete(scopeId)
    listener(waiting)
  }
  return () => {
    set.delete(listener)
    if (set.size === 0) listeners.delete(scopeId)
  }
}
