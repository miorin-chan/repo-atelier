/** How the refs of one revision become badges. */

import type { RefView } from './ui.jsx'

/** One ref, with the remotes whose branch of the same name points at the same revision. */
export interface JoinedRef {
  reference: RefView
  remotes: readonly { reference: RefView; remote: string }[]
}

/** The remote that holds `remote` as its copy of a local branch or bookmark, or null for any other pair. */
function remoteOf(local: RefView, remote: RefView): string | null {
  if (remote.kind !== 'remote') return null
  if (local.kind === 'branch') return remote.branch === local.name ? remote.remote ?? null : null
  // Jujutsu writes a remote bookmark as `name@remote`.
  return local.kind === 'bookmark' && remote.name.startsWith(`${local.name}@`) ? remote.name.slice(local.name.length + 1) : null
}

/** Join each remote branch to the local one it agrees with, so that a pushed branch is one badge. */
export function joinRefs(refs: readonly RefView[]): JoinedRef[] {
  const joined = refs.map(reference => ({
    reference,
    remotes: refs.flatMap(other => {
      const remote = remoteOf(reference, other)
      return remote === null ? [] : [{ reference: other, remote }]
    }),
  }))
  const copies = new Set(joined.flatMap(({ remotes }) => remotes.map(({ reference }) => reference)))
  return joined.filter(({ reference }) => !copies.has(reference)).map(({ reference, remotes }) => ({
    reference,
    // `git` is the repository Jujutsu itself writes to, so its copy says something only while it differs.
    remotes: reference.kind === 'bookmark' ? remotes.filter(({ remote }) => remote !== 'git') : remotes,
  }))
}
