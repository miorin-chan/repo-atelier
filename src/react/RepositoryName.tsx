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
 * it. `directory={false}` leaves the directory to the caller's tooltip.
 */
export function RepositoryName({ repository, cwd, directory = true }: RepositoryNameProps & { directory?: boolean }) {
  const { dir, base } = repositoryTitle(cwd, repository)
  return (
    <span className="vcs-repo-name">
      <RepositoryIcon />
      <span className="vcs-repo-base">{base}</span>
      {dir === '' || !directory ? null : <>{' '}<span className="vcs-repo-dir">{dir.slice(0, -1)}</span></>}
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
