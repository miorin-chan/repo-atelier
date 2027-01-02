/**
 * Contain a VCS view failure inside the panel using `@miorin/workbench-ui/layout`'s `ErrorBoundary`.
 */

import { ErrorBoundary } from '@miorin/workbench-ui/layout'
import type { ReactNode } from 'react'
import { recordCrash } from './crash.js'
import type { Translate } from './translate.js'
import { Button } from './ui.jsx'

export interface ViewErrorBoundaryProps {
  t: Translate
  children: ReactNode
}

export function ViewErrorBoundary({ t, children }: ViewErrorBoundaryProps) {
  return (
    <ErrorBoundary
      onError={(error, info) => { recordCrash(globalThis.sessionStorage, error, info) }}
      renderFallback={({ message, retry }) => (
        <div className="vcs-root" data-vcs-crash="" tabIndex={-1}>
          <div className="vcs-center">
            <p className="vcs-empty-title">{t('view.crashed')}</p>
            <p className="vcs-note">{t('view.crashedHint')}</p>
            {message === '' ? null : (
              <details className="vcs-note">
                <summary>{t('view.crashDetails')}</summary>
                <pre style={{ whiteSpace: 'pre-wrap', maxHeight: '40vh', overflow: 'auto' }}>{message}</pre>
              </details>
            )}
            <Button onClick={retry}>{t('error.retry')}</Button>
          </div>
        </div>
      )}
    >
      {children}
    </ErrorBoundary>
  )
}
