/**
 * Subtree provider supplying Repo Atelier's theme token prefix and host UI
 * primitives, forwarded to `@miorin/workspace-repositories/react` so shared
 * repository dialogs follow the same host controls.
 */

import { WorkspaceRepositoriesProvider } from '@miorin/workspace-repositories/react'
import { createElement as h, useContext } from 'react'
import type { ReactNode } from 'react'
import { PrimitivesContext } from './primitives.js'
import type { AtelierPrimitives } from './primitives.js'
import { normalizeTokenPrefix, TokenPrefixContext } from './theme.js'

export interface AtelierProviderProps {
  /** CSS custom property prefix (e.g. `'--dsw-'` or `'--dsw'`). Omit to inherit the enclosing provider. */
  tokenPrefix?: string | undefined
  /** Host UI primitives, or `null` for local fallbacks. Omit to inherit the enclosing provider. */
  primitives?: AtelierPrimitives | null | undefined
  children?: ReactNode
}

/** Provide theme prefix and UI primitives to a Repo Atelier React subtree. */
export function AtelierProvider({ tokenPrefix, primitives, children }: AtelierProviderProps) {
  const outerPrefix = useContext(TokenPrefixContext)
  const outerPrimitives = useContext(PrimitivesContext)
  const resolvedPrefix = tokenPrefix === undefined ? outerPrefix : normalizeTokenPrefix(tokenPrefix)
  const resolvedPrimitives = primitives === undefined ? outerPrimitives : primitives
  return h(
    TokenPrefixContext.Provider,
    { value: resolvedPrefix },
    h(
      PrimitivesContext.Provider,
      { value: resolvedPrimitives },
      h(WorkspaceRepositoriesProvider, { primitives: resolvedPrimitives }, children),
    ),
  )
}
