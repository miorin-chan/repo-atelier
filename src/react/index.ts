/**
 * Repo Atelier panel: the React view, its request client, stylesheet, providers,
 * theme tokens, host primitives, and shell stores.
 *
 * Dictionaries live under `./react/locales` and `./react/locales/<lang>`, the
 * standalone CodeMirror adapter under `./react/editor`, and startup-only
 * helpers under `./react/shell`.
 */

export { RepoAtelier } from './RepoAtelier.jsx'
export type { PanelPresentation, RepoAtelierProps, RepositoryActionTarget } from './RepoAtelier.jsx'
export type { ViewJump, ViewJumpDirection } from './LayoutMenu.jsx'
export { ViewErrorBoundary } from './ViewErrorBoundary.jsx'
export type { ViewErrorBoundaryProps } from './ViewErrorBoundary.jsx'
export { createApi } from './api.js'
export type { Api, ApiOptions } from './api.js'
export { atelierStyles } from './stylesheet.jsx'
export * from './shell.js'
