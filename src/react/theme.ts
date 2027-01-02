/**
 * Theme tokens.
 *
 * The panel's styles and inline colors name design tokens with the
 * `--atelier-` prefix. A host whose theme publishes the same token names under
 * its own prefix supplies it through `<AtelierProvider tokenPrefix="...">`, and
 * every reference resolves against that subtree's variables.
 */

import {
  normalizeTokenPrefix as normalizePrefix,
  tokenVar as formatTokenVar,
  withTokenPrefix as rewriteTokenPrefix,
} from '@miorin/workbench-ui/theme'
import { createContext, useCallback, useContext } from 'react'

/** The prefix the panel's sources write token references with. */
export const ATELIER_TOKEN_PREFIX = '--atelier-'

/** Normalize a host token prefix so it ends with `-`, falling back to {@link ATELIER_TOKEN_PREFIX} when empty. */
export function normalizeTokenPrefix(prefix: string): string {
  return normalizePrefix(prefix, ATELIER_TOKEN_PREFIX)
}

/** Active CSS custom property prefix for the enclosing React subtree. */
export const TokenPrefixContext = createContext<string>(ATELIER_TOKEN_PREFIX)

/** Read the active CSS custom property prefix from React Context. */
export function useAtelierTokenPrefix(): string {
  return useContext(TokenPrefixContext)
}

/** Return a `var()` formatter bound to the active subtree's token prefix. */
export function useTokenVar(): (name: string) => string {
  const prefix = useAtelierTokenPrefix()
  return useCallback((name: string) => tokenVar(name, prefix), [prefix])
}

/** A `var()` reference to one token, such as `alias-bg-base`. */
export function tokenVar(name: string, prefix: string = ATELIER_TOKEN_PREFIX): string {
  return formatTokenVar(name, prefix, ATELIER_TOKEN_PREFIX)
}

/** Rewrite a stylesheet's token references to another prefix. */
export function withTokenPrefix(css: string, prefix: string): string {
  return rewriteTokenPrefix(css, prefix, ATELIER_TOKEN_PREFIX, ATELIER_TOKEN_PREFIX)
}
