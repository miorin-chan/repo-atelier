import { useEffect, useState } from 'react'
import type { OperationDetail, OperationPage } from '../core/operations.js'
import { failureOf, type ApiFailure } from './api.js'
import { errorMessage } from './format.js'
import type { Translate } from './translate.js'
import { Button } from './ui.jsx'

export const PAGE_SIZE = 50

type Page = OperationPage | OperationDetail
type Read<P extends Page> = (previous: P | null, signal: AbortSignal) => Promise<P>

/** Each continuation belongs to the exact query that produced its cursor. */
export function useOperationPages<P extends Page>(read: Read<P>) {
  const [request, setRequest] = useState<{ read: Read<P>; previous: P | null } | null>(null)
  const [answer, setAnswer] = useState<{
    read: Read<P>; request: typeof request; page: P | null; error: ApiFailure | null
  } | null>(null)
  const previous = request?.read === read ? request.previous : null
  const result = answer?.read === read && answer.request === request ? answer : null
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void read(previous, signal).then(page => {
      if (!signal.aborted) setAnswer({ read, request, page, error: null })
    }, error => {
      if (!signal.aborted) setAnswer({ read, request, page: previous, error: failureOf(error) })
    })
    return () => controller.abort()
  }, [read, request, previous])
  const page = result?.page ?? previous
  return {
    page, error: result?.error ?? null, loading: result === null,
    loadMore: () => setRequest({ read, previous: result?.error?.code === 'ref-stale' ? null : page }),
  }
}

/** The first read, retry and continuation share the same spot at the end of either list. */
export function OperationPageEnd({ page, loading, error, loadMore, t }: {
  page: Page | null
  loading: boolean
  error: ApiFailure | null
  loadMore: () => void
  t: Translate
}) {
  if (!loading && !error && !page?.truncated && page?.next == null) return null
  return (
    <div className="vcs-timeline-note">
      {page?.truncated && <span>{t('operations.truncated')}</span>}
      {error && <span role="alert" className="vcs-timeline-error">
        {error.code === 'diverged' ? t('operations.diverged') : error.code === 'ref-stale' ? t('recovery.stale') : errorMessage(t, error)}
      </span>}
      {loading && !page ? <span role="status">{t('history.loading')}</span> : (
        (error || page?.next != null) && <Button className="vcs-operation-more" disabled={loading} onClick={loadMore}>
          {loading ? t('history.loadingMore') : error ? t('error.retry') : t('history.loadMore')}
        </Button>
      )}
    </div>
  )
}
