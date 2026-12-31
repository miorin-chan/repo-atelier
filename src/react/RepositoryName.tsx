/**
 * How a repository is written where it stands beside others. As a title or a
 * row its own name comes first, so names line up and the directory after them
 * takes the cut; inside a breadcrumb it is a step of a path and keeps path order.
 */

import { repositoryTitle } from './format.js'
import { RepositoryIcon } from './ui.jsx'

export interface RepositoryNameProps {
  repository: { readonly path: string, readonly name: string }
  /** The workspace directory the path is relative to. */
  cwd: string | null | undefined
}

/**
 * The repository's icon and own name, then the workspace directory that holds
 * it. A supplied context replaces the directory and yields space to the name.
 */
export function RepositoryName({ repository, cwd, directory = true, context }: RepositoryNameProps & { directory?: boolean; context?: string }) {
  const { dir, base } = repositoryTitle(cwd, repository)
  const suffix = context ? `· ${context}` : directory ? dir.slice(0, -1) : ''
  return (
    <span className="vcs-repo-name">
      <RepositoryIcon />
      <span className="vcs-repo-base">{base}</span>
      {suffix && <>{' '}<span className="vcs-repo-dir">{suffix}</span></>}
    </span>
  )
}

/** The repository's path in the workspace, for a breadcrumb. */
export function RepositoryPath({ repository, cwd }: RepositoryNameProps) {
  const { dir, base } = repositoryTitle(cwd, repository)
  return (
    <span className="vcs-repo-path">
      {dir === '' ? null : <span className="vcs-repo-dir">{dir}</span>}
      <span className="vcs-repo-base">{base}</span>
    </span>
  )
}
