/**
 * Repo Atelier's repository management dialog.
 *
 * Delegates shared `.dsh/repositories.json` editing, preview, discovered-list
 * display, Git/Jujutsu backend selection, and container-grouped unlisted scan
 * to `@miorin/workspace-repositories/react`, while appending Repo Atelier's
 * `batchConcurrency` slider.
 */

import { useCallback, useMemo, useRef, useState } from 'react'
import { groupUnlistedRoots } from '@miorin/workspace-repositories/core'
import { RepositoryConfigDialog as SharedRepositoryConfigDialog } from '@miorin/workspace-repositories/react'
import type { RepositoryConfigApi } from '@miorin/workspace-repositories/react'

import {
  BATCH_CONCURRENCY_DEFAULT,
  BATCH_CONCURRENCY_MAX,
  BATCH_CONCURRENCY_MIN,
  parseBatchConcurrency,
} from '../core/repository-config-limits.js'
import type { DiscoveryTruncation } from '../core/repository-config-limits.js'
import type { Api, RepositoryConfigAnswer, RepositoryInfo } from './api.js'
import { formatCount } from './format.js'
import type { Translate } from './translate.js'

export interface RepositoryConfigDialogProps {
  api: Api
  cwd: string | null | undefined
  repositories: readonly RepositoryInfo[]
  truncation: DiscoveryTruncation | null
  onCancel: () => void
  onSaved: () => void
  t: Translate
  locale?: string
}

/** Edit `.dsh/repositories.json` and `.dsh/repo-atelier.json`'s `batchConcurrency`. */
export function RepositoryConfigDialog({
  api,
  cwd,
  repositories,
  truncation,
  onCancel,
  onSaved,
  t,
  locale,
}: RepositoryConfigDialogProps) {
  const [savedConcurrency, setSavedConcurrency] = useState(BATCH_CONCURRENCY_DEFAULT)
  const [batchConcurrency, setBatchConcurrency] = useState(BATCH_CONCURRENCY_DEFAULT)
  const concurrencyRef = useRef(BATCH_CONCURRENCY_DEFAULT)
  concurrencyRef.current = batchConcurrency

  const dialogApi = useMemo<RepositoryConfigApi>(() => ({
    async getConfig(signal) {
      const result: RepositoryConfigAnswer = await api.repositoryConfig(signal)
      const parsed = parseBatchConcurrency(result.batchConcurrency) ?? BATCH_CONCURRENCY_DEFAULT
      setSavedConcurrency(parsed)
      setBatchConcurrency(parsed)
      concurrencyRef.current = parsed
      return result
    },
    previewRule: (path, kind, signal) => api.repositoryPreview(path, kind, signal),
    scanUnlisted: async signal => {
      const res = await api.repositoryScan(signal)
      return { ...res, directories: res.directories ?? groupUnlistedRoots(res.roots).directories }
    },
    saveConfig: (revision, rules) => api.saveRepositoryConfig(revision, { ...rules, batchConcurrency: concurrencyRef.current }),
  }), [api])

  const renderConcurrency = useCallback((disabled: boolean) => (
    <section className="ws-repo-section vcs-repository-concurrency">
      <div className="vcs-repository-slider-head">
        <label className="ws-repo-dialog-label" htmlFor="vcs-repository-config-concurrency">
          {t('repositoryConfig.batchConcurrency')}
        </label>
        <output className="vcs-repository-slider-value" htmlFor="vcs-repository-config-concurrency">
          {batchConcurrency === BATCH_CONCURRENCY_DEFAULT
            ? t('repositoryConfig.batchConcurrencyDefault', { count: formatCount(batchConcurrency, locale) })
            : formatCount(batchConcurrency, locale)}
        </output>
      </div>
      <input
        id="vcs-repository-config-concurrency"
        className="vcs-dialog-range"
        type="range"
        min={BATCH_CONCURRENCY_MIN}
        max={BATCH_CONCURRENCY_MAX}
        step={1}
        disabled={disabled}
        value={batchConcurrency}
        aria-describedby="vcs-repository-config-concurrency-hint"
        onChange={event => {
          const next = parseBatchConcurrency(Number(event.target.value))
          if (next !== undefined) setBatchConcurrency(next)
        }}
      />
      <p
        id="vcs-repository-config-concurrency-hint"
        className="ws-repo-hint vcs-repository-hint"
        data-advisory={batchConcurrency > BATCH_CONCURRENCY_DEFAULT ? '' : undefined}
      >
        {batchConcurrency > BATCH_CONCURRENCY_DEFAULT
          ? t('repositoryConfig.batchConcurrencyHighHint')
          : t('repositoryConfig.batchConcurrencyHint')}
      </p>
    </section>
  ), [batchConcurrency, locale, t])

  return (
    <SharedRepositoryConfigDialog
      api={dialogApi}
      cwd={cwd}
      repositories={repositories}
      truncation={truncation}
      showBackendChoice
      renderExtra={renderConcurrency}
      extraChanged={batchConcurrency !== savedConcurrency}
      onCancel={onCancel}
      onSaved={onSaved}
      t={t}
      locale={locale}
    />
  )
}
