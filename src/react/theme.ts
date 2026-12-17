/**
 * Theme tokens.
 *
 * The panel's styles and inline colors name design tokens with the
 * `--atelier-` prefix. A host whose theme publishes the same token names under
 * its own prefix provides that prefix, and every reference resolves against the
 * host's variables where it is used.
 */

/** The prefix the panel's sources write token references with. */
export const ATELIER_TOKEN_PREFIX = '--atelier-'

let tokenPrefix = ATELIER_TOKEN_PREFIX

/** Resolve token references against the host's prefix, such as `--dsw-`. */
export function provideAtelierTokenPrefix(prefix: string): void {
  tokenPrefix = prefix
}

/** A `var()` reference to one token, such as `alias-bg-base`. */
export function tokenVar(name: string): string {
  return `var(${tokenPrefix}${name})`
}

/** Rewrite a stylesheet's token references to another prefix. */
export function withTokenPrefix(css: string, prefix: string): string {
  return css.replaceAll(ATELIER_TOKEN_PREFIX, prefix)
}
