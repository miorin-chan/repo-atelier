/**
 * The repository discovery dialog: the configured scan directories and
 * repository paths, the add form with one preview before a path is added, the
 * repository limit, and the discovered repositories with their backend choices.
 * What is configured comes first; the limit sits beside the list it bounds.
 *
 * The Host owns validation, revision checks, and persistence; this component
 * only edits a draft and reports the save outcome.
 */

import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { Translate } from './translate.js'

import {
  BATCH_CONCURRENCY_DEFAULT, BATCH_CONCURRENCY_MAX, BATCH_CONCURRENCY_MIN,
  DIRECTORY_CHECK_MAX, parseBatchConcurrency, parseRepositoryLimit, REPOSITORY_CONFIG_PATH_MAX, REPOSITORY_LIMIT_DEFAULT,
} from '../core/repository-config-limits.js'
import type { DiscoveryTruncation, RepositoryLimit } from '../core/repository-config-limits.js'
import { failureOf } from './api.js'
import type {
  Api, ApiFailure, RepositoryConfigAnswer, RepositoryConfigPath, RepositoryInfo, RepositoryPreviewAnswer, RepositoryScanAnswer, RepositorySource,
} from './api.js'
import { Dialog, DialogSelect, DialogTextInput } from './Dialog.jsx'
import { errorMessage, formatCount, formatPlural } from './format.js'
import { SegmentedControl, StateDot, Tooltip } from './primitives.js'
import { Button, Chevron, PlusIcon, RemoveIcon } from './ui.jsx'

/** The kind of discovery rule the dialog adds. */
type RuleKind = 'directory' | 'repository'

/** The two configured path lists the draft edits. */
type PathField = 'scanDirectories' | 'repositories'

/** One backend preference as the dialog writes it back. */
interface BackendPreference {
  path: string
  vcs: string
}

/** The editable configuration the dialog writes back. */
interface ConfigDraft {
  scanDirectories: RepositoryConfigPath[]
  repositories: RepositoryConfigPath[]
  repositoryLimit: RepositoryLimit
  backends: BackendPreference[]
  batchConcurrency: number
}

/** The limits the dialog offers; a saved count outside them is offered as well. */
const REPOSITORY_LIMIT_CHOICES: readonly RepositoryLimit[] = [REPOSITORY_LIMIT_DEFAULT, 100, 200, 500, 'unlimited']

/** What the discovered list says about each bound that stopped discovery. */
const TRUNCATION_KEYS: Readonly<Record<DiscoveryTruncation, string>> = Object.freeze({
  'repository-limit': 'repositoryConfig.repositoryLimitReached',
  'directory-limit': 'repositoryConfig.directoryLimitReached',
})

/**
 * React's synthetic keyboard event carries `isComposing` at runtime although
 * its declaration does not expose it.
 */
type ComposingKeyboardEvent = KeyboardEvent<HTMLInputElement> & { isComposing?: boolean }

/** Whether two path lists name the same paths in the same order. */
function sameEntries(a: readonly RepositoryConfigPath[], b: readonly RepositoryConfigPath[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry.path === b[index].path)
}

/** The session-relative path a backend preference stores, `"."` at the root. */
function repositoryKey(cwd: string | null | undefined, path: string): string {
  const root = cwd?.replaceAll('\\', '/').replace(/\/+$/u, '')
  const normalized = path.replaceAll('\\', '/')
  if (root === undefined || root === '') return normalized
  if (normalized === root) return '.'
  return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized
}

/** Whether two backend lists name the same preference for every path. */
function sameBackends(a: readonly BackendPreference[], b: readonly BackendPreference[]): boolean {
  if (a.length !== b.length) return false
  const byPath = new Map(b.map(entry => [entry.path, entry.vcs]))
  return a.every(entry => byPath.get(entry.path) === entry.vcs)
}

/** State and callbacks of one repository's backend choice. */
interface BackendChoiceProps {
  cwd: string | null | undefined
  repository: RepositoryInfo
  backends: readonly BackendPreference[]
  disabled: boolean
  onChange: (path: string, vcs: string) => void
  t: Translate
}

/** The backend choices a repository offers beside its discovery sources. */
function BackendChoice({ cwd, repository, backends, disabled, onChange, t }: BackendChoiceProps) {
  const available = Array.isArray(repository.availableVcs) ? repository.availableVcs : []
  if (typeof cwd !== 'string' || available.length < 2) return null
  const path = repositoryKey(cwd, repository.path)
  const stored = backends.find(entry => entry.path === path)?.vcs ?? null
  const value = stored !== null && available.includes(stored) ? stored : 'auto'
  const labels: Readonly<Record<string, string>> = {
    git: t('repositoryConfig.vcsGit'),
    jujutsu: t('repositoryConfig.vcsJujutsu'),
  }
  return (
    <label className="vcs-repository-backend">
      <span className="vcs-sr-only">{t('repositoryConfig.backend')}</span>
      <DialogSelect className="vcs-repository-backend-select" disabled={disabled} value={value}
        aria-label={t('repositoryConfig.backendLabel', { path })} onChange={event => { onChange(path, event.target.value) }}>
        <option value="auto">{t('repositoryConfig.vcsAuto')}</option>
        {available.map(id => <option key={id} value={id}>{labels[id] ?? id}</option>)}
      </DialogSelect>
    </label>
  )
}

/** The rows of one configured path list and the control that removes them. */
interface ConfigEntriesProps {
  title: string
  entries: readonly RepositoryConfigPath[]
  disabled: boolean
  onRemove: (path: string) => void
  t: Translate
}

/** One configured path list with a remove control per row. */
function ConfigEntries({ title, entries, disabled, onRemove, t }: ConfigEntriesProps) {
  if (entries.length === 0) return null
  return (
    <section className="vcs-repository-section">
      <h4>{title}</h4>
      <ul>
        {entries.map(entry => {
          const label = t('repositoryConfig.removePath', { path: entry.path })
          return (
            <li key={entry.path}>
              <div><code>{entry.path}</code>{entry.available ? null : <small className="vcs-repository-unavailable">{t('repositoryConfig.unavailable')}</small>}</div>
              <Tooltip label={label} side="top" delayMs={250}>
                <Button variant="ghost" size="sm" className="vcs-button-icon" disabled={disabled} icon={<RemoveIcon />}
                  aria-label={label} onClick={() => onRemove(entry.path)} />
              </Tooltip>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** The discovered repositories, their sources, and their backend choices. */
interface RepositorySourcesProps {
  cwd: string | null | undefined
  repositories: readonly RepositoryInfo[]
  /** The bound that stopped discovery; the count then reads `N+` and the reason follows. */
  truncation: DiscoveryTruncation | null
  backends: readonly BackendPreference[]
  disabled: boolean
  onChange: (path: string, vcs: string) => void
  t: Translate
}

/** The discovered-repository list with its backend choices. */
function RepositorySources({ cwd, repositories, truncation, backends, disabled, onChange, t, locale }: RepositorySourcesProps & { locale?: string }) {
  const [expanded, setExpanded] = useState(false)
  if (repositories.length === 0) return null
  const root = cwd?.replaceAll('\\', '/').replace(/\/+$/u, '')
  const count = `${formatCount(repositories.length, locale)}${truncation === null ? '' : '+'}`
  return (
    <section className="vcs-repository-section vcs-repository-discovered">
      <Button variant="ghost" size="sm" className="vcs-repository-disclosure" aria-expanded={expanded}
        aria-controls="vcs-repository-sources" onClick={() => setExpanded(value => !value)}>
        <span>{t('repositoryConfig.discovered')} <span className="vcs-repository-count">({count})</span></span>
        <Chevron open={expanded} />
      </Button>
      {truncation === null ? null : <p className="vcs-repository-hint vcs-repository-truncated">{t(TRUNCATION_KEYS[truncation])}</p>}
      <ul id="vcs-repository-sources" hidden={!expanded}>
        {repositories.map(repository => {
          const path = repository.path.replaceAll('\\', '/')
          const relativePath = root !== undefined && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : repository.path
          // A repository discovered by the enclosing walk declares no source;
          // the dialog names it the default one.
          const sources: readonly RepositorySource[] = repository.sources ?? [{ kind: 'default' }]
          return (
            <Tooltip key={repository.path} label={repository.path} side="top" delayMs={350} maxWidth={420}>
              <li>
                <div>
                  <code>{repository.name}</code>
                  {relativePath === repository.name ? null : <small>{relativePath}</small>}
                  {sources.map(source => (
                    <small key={`${source.kind}:${source.path ?? ''}`}>
                      {source.kind === 'directory' ? t('repositoryConfig.sourceDirectory', { path: source.path })
                        : source.kind === 'repository' ? t('repositoryConfig.sourceRepository', { path: source.path })
                          : t('repositoryConfig.sourceDefault')}
                    </small>
                  ))}
                </div>
                <BackendChoice cwd={cwd} repository={repository} backends={backends} disabled={disabled}
                  onChange={onChange} t={t} />
              </li>
            </Tooltip>
          )
        })}
      </ul>
    </section>
  )
}

/** Props of the repository-configuration dialog. */
export interface RepositoryConfigDialogProps {
  api: Api
  cwd: string | null | undefined
  repositories: readonly RepositoryInfo[]
  /** The bound that stopped the saved discovery, so `repositories` is incomplete. */
  truncation: DiscoveryTruncation | null
  onCancel: () => void
  onSaved: () => void
  t: Translate
  locale?: string
}

/** Edit the rules for this session root. The Host owns validation and revision checks. */
export function RepositoryConfigDialog({ api, cwd, repositories, truncation, onCancel, onSaved, t, locale }: RepositoryConfigDialogProps) {
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const pathRef = useRef<HTMLInputElement | null>(null)
  const scanButtonRef = useRef<HTMLButtonElement | null>(null)
  const scanAddAllRef = useRef<HTMLButtonElement | null>(null)
  const scanAddButtons = useRef(new Map<string, HTMLButtonElement>())
  const scanRequest = useRef<AbortController | null>(null)
  const previewRef = useRef<AbortController | null>(null)
  const savingRef = useRef(false)
  const lifetime = useRef<AbortController | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [config, setConfig] = useState<RepositoryConfigAnswer | null>(null)
  const [draft, setDraft] = useState<ConfigDraft | null>(null)
  const [loadError, setLoadError] = useState<ApiFailure | null>(null)
  const [saveError, setSaveError] = useState<ApiFailure | null>(null)
  const [saving, setSaving] = useState(false)
  const [kind, setKind] = useState<RuleKind>('directory')
  const [path, setPath] = useState('')
  const [preview, setPreview] = useState<RepositoryPreviewAnswer | null>(null)
  const [previewError, setPreviewError] = useState<ApiFailure | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [addedPath, setAddedPath] = useState<string | null>(null)
  const [scanAddedPath, setScanAddedPath] = useState<string | null>(null)
  const [scan, setScan] = useState<
    { status: 'idle' | 'scanning' } | { status: 'ready', result: RepositoryScanAnswer } | { status: 'error', error: ApiFailure }
  >({ status: 'idle' })
  const relativePath = path.startsWith('/') ? path : path.replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '')

  useEffect(() => {
    const controller = new AbortController()
    lifetime.current = controller
    api.repositoryConfig(controller.signal).then(result => {
      if (controller.signal.aborted) return
      setConfig(result)
      setDraft({
        scanDirectories: result.scanDirectories,
        repositories: result.repositories,
        repositoryLimit: parseRepositoryLimit(result.repositoryLimit) ?? REPOSITORY_LIMIT_DEFAULT,
        // The Host reports availability beside each choice; the write carries
        // only the preference itself.
        backends: Array.isArray(result.backends) ? result.backends.map(({ path, vcs }) => ({ path, vcs })) : [],
        batchConcurrency: parseBatchConcurrency(result.batchConcurrency) ?? BATCH_CONCURRENCY_DEFAULT,
      })
    }).catch(error => {
      if (!controller.signal.aborted) setLoadError(failureOf(error))
    })
    return () => {
      controller.abort()
      previewRef.current?.abort()
      scanRequest.current?.abort()
      scanRequest.current = null
    }
  }, [api, loadAttempt])

  const conflict = saveError?.code === 'repository-config-conflict'
  const configError = config?.error ? { code: config.error } : null
  const editable = draft !== null && configError === null && !conflict
  const editing = editable && !saving
  const savedLimit = parseRepositoryLimit(config?.repositoryLimit) ?? REPOSITORY_LIMIT_DEFAULT
  const savedConcurrency = parseBatchConcurrency(config?.batchConcurrency) ?? BATCH_CONCURRENCY_DEFAULT
  const changed = config !== null && draft !== null && (
    !sameEntries(draft.scanDirectories, config.scanDirectories)
    || !sameEntries(draft.repositories, config.repositories)
    || draft.repositoryLimit !== savedLimit
    || !sameBackends(draft.backends, config.backends ?? [])
    || draft.batchConcurrency !== savedConcurrency
  )
  // A count written by hand stays selectable; counts ascend and no limit comes last.
  const limitChoices = [...new Set([...REPOSITORY_LIMIT_CHOICES, savedLimit])]
    .sort((a, b) => (a === 'unlimited' ? 1 : b === 'unlimited' ? -1 : a - b))
  const limitLabel = (limit: RepositoryLimit) => limit === 'unlimited' ? t('repositoryConfig.limitUnlimited')
    : formatPlural(t, limit === REPOSITORY_LIMIT_DEFAULT ? 'repositoryConfig.limitDefault' : 'repositoryConfig.limitCount', limit, locale)
  const property = kind === 'directory' ? 'scanDirectories' : 'repositories'
  const duplicate = draft?.[property]?.some(entry => entry.path === relativePath)
  const canPreview = editing && relativePath !== '' && !duplicate && !previewing
  const ruleLimitReached = (draft?.[property].length ?? 0) >= REPOSITORY_CONFIG_PATH_MAX
  const canAdd = editing && !duplicate && !ruleLimitReached && preview !== null && (kind === 'directory' || preview.repositories.length === 1)
  const canSave = editing && changed
  const scanCapacity = REPOSITORY_CONFIG_PATH_MAX - (draft?.repositories.length ?? 0)
  const scanMatches = scan.status === 'ready'
    ? scan.result.roots.filter(root => !draft?.repositories.some(entry => entry.path === root.path))
    : []
  const firstScanPath = scanMatches[0]?.path
  const canAddAllScanned = editing && scanMatches.length > 1 && scanMatches.length <= scanCapacity

  useEffect(() => {
    const button = scanButtonRef.current
    if (button === null || button.ownerDocument.activeElement !== button || !editing || scanCapacity < 1 || firstScanPath === undefined) return
    // Results sit above the footer in tab order. Enter them only if the user is still on Scan.
    const firstAction = canAddAllScanned ? scanAddAllRef.current : scanAddButtons.current.get(firstScanPath)
    firstAction?.focus()
  }, [scan, editing, scanCapacity, firstScanPath, canAddAllScanned])

  const findUnlisted = async () => {
    if (!editing || scanRequest.current !== null) return
    const controller = new AbortController()
    scanRequest.current = controller
    setScanAddedPath(null)
    setScan({ status: 'scanning' })
    try {
      const result = await api.repositoryScan(controller.signal)
      if (!controller.signal.aborted) setScan({ status: 'ready', result })
    } catch (error) {
      if (!controller.signal.aborted) setScan({ status: 'error', error: failureOf(error) })
    } finally {
      if (scanRequest.current === controller) scanRequest.current = null
    }
  }

  const addScanned = (paths: readonly string[]) => {
    if (!editing || paths.length > scanCapacity) return
    setDraft(previous => {
      if (previous === null) return previous
      const entries = paths.filter(path => !previous.repositories.some(entry => entry.path === path))
      if (entries.length + previous.repositories.length > REPOSITORY_CONFIG_PATH_MAX) return previous
      return { ...previous, repositories: [...previous.repositories, ...entries.map(path => ({ path, available: true }))] }
    })
    const one = paths.length === 1 ? paths[0] : undefined
    setScanAddedPath(one ?? null)
    const index = scanMatches.findIndex(root => root.path === one)
    const remaining = index === -1 || scanCapacity === 1 ? undefined : scanMatches[index + 1] ?? scanMatches[index - 1]
    const nextButton = remaining === undefined ? undefined : scanAddButtons.current.get(remaining.path)
    ;(nextButton ?? scanButtonRef.current)?.focus()
  }

  const clearPreview = () => {
    previewRef.current?.abort()
    previewRef.current = null
    setPreview(null)
    setPreviewError(null)
    setPreviewing(false)
  }

  const reload = () => {
    headingRef.current?.focus()
    clearPreview()
    setPath('')
    setAddedPath(null)
    setConfig(null)
    setDraft(null)
    setLoadError(null)
    setSaveError(null)
    setScanAddedPath(null)
    setScan({ status: 'idle' })
    setLoadAttempt(value => value + 1)
  }

  const checkPath = async () => {
    if (!canPreview) return
    setAddedPath(null)
    clearPreview()
    const controller = new AbortController()
    previewRef.current = controller
    setPreviewing(true)
    try {
      const result = await api.repositoryPreview(relativePath, kind, controller.signal)
      if (!controller.signal.aborted) setPreview(result)
    } catch (error) {
      if (!controller.signal.aborted) setPreviewError(failureOf(error))
    } finally {
      if (previewRef.current === controller) {
        previewRef.current = null
        setPreviewing(false)
      }
    }
  }

  const add = () => {
    if (!canAdd) return
    setDraft(previous => (
      previous === null ? previous : {
        ...previous,
        [property]: [...previous[property], { path: relativePath, available: true }],
      }
    ))
    clearPreview()
    setAddedPath(relativePath)
    setPath('')
    pathRef.current?.focus()
  }

  const remove = (field: PathField, removedPath: string) => {
    if (addedPath === removedPath) setAddedPath(null)
    if (scanAddedPath === removedPath) setScanAddedPath(null)
    setDraft(previous => (
      previous === null ? previous : { ...previous, [field]: previous[field].filter(entry => entry.path !== removedPath) }
    ))
    pathRef.current?.focus()
  }

  const setLimit = (value: string) => {
    const limit = parseRepositoryLimit(value === 'unlimited' ? value : Number(value))
    if (limit === undefined) return
    setDraft(previous => (previous === null ? previous : { ...previous, repositoryLimit: limit }))
  }

  const setConcurrency = (value: number) => {
    const batchConcurrency = parseBatchConcurrency(value)
    if (batchConcurrency === undefined) return
    setDraft(previous => (previous === null ? previous : { ...previous, batchConcurrency }))
  }

  const setBackend = (backendPath: string, vcs: string) => {
    setDraft(previous => (
      previous === null ? previous : {
        ...previous,
        backends: vcs === 'auto'
          ? previous.backends.filter(entry => entry.path !== backendPath)
          : previous.backends.some(entry => entry.path === backendPath)
            ? previous.backends.map(entry => (entry.path === backendPath ? { path: backendPath, vcs } : entry))
            : [...previous.backends, { path: backendPath, vcs }],
      }
    ))
  }

  const save = async () => {
    if (!canSave || savingRef.current) return
    const controller = lifetime.current
    if (config === null || draft === null || controller === null) return
    savingRef.current = true
    headingRef.current?.focus()
    setAddedPath(null)
    clearPreview()
    setSaving(true)
    setSaveError(null)
    try {
      const result = await api.saveRepositoryConfig(config.revision, {
        scanDirectories: draft.scanDirectories.map(entry => entry.path),
        repositories: draft.repositories.map(entry => entry.path),
        repositoryLimit: draft.repositoryLimit,
        backends: draft.backends.map(({ path, vcs }) => ({ path, vcs })),
        batchConcurrency: draft.batchConcurrency,
      })
      if (!controller.signal.aborted) {
        if (result.error) setSaveError({ code: result.error })
        else onSaved()
      }
    } catch (error) {
      if (!controller.signal.aborted) setSaveError(failureOf(error))
    } finally {
      savingRef.current = false
      if (!controller.signal.aborted) setSaving(false)
    }
  }

  return (
    <Dialog className="vcs-repository-dialog" titleId="vcs-repository-config-title" busy={saving} onCancel={onCancel} onSubmit={save}>
      <h3 ref={headingRef} className="vcs-dialog-title" id="vcs-repository-config-title" tabIndex={-1} data-autofocus="">
        {t('repositoryConfig.manage')}
      </h3>
      {/* The folder name is the part that tells sessions apart, so a long path loses its start. */}
      {cwd ? (
        <Tooltip label={cwd} side="top" delayMs={350} onlyWhenClipped maxWidth={420}>
          <p className="vcs-dialog-text vcs-repository-scope">
            <span>{t('repositoryConfig.scopeLabel')}</span>
            <span className="vcs-repository-scope-path"><bdi>{cwd}</bdi></span>
          </p>
        </Tooltip>
      ) : null}
      <div className="vcs-repository-body">
        {config === null && loadError === null ? (
          <p className="vcs-dialog-busy" role="status"><StateDot state="ongoing" size={12} />{t('repositoryConfig.loading')}</p>
        ) : null}
        {draft === null || configError ? null : (
          <>
            {draft.scanDirectories.length === 0 && draft.repositories.length === 0 ? (
              <p className="vcs-repository-empty">{t('repositoryConfig.none')}</p>
            ) : null}
            <ConfigEntries title={t('repositoryConfig.directories')} entries={draft.scanDirectories} disabled={!editing}
              onRemove={removedPath => remove('scanDirectories', removedPath)} t={t} />
            <ConfigEntries title={t('repositoryConfig.repositories')} entries={draft.repositories} disabled={!editing}
              onRemove={removedPath => remove('repositories', removedPath)} t={t} />
          </>
        )}
        {editable ? (
          <section className="vcs-repository-editor">
            <span className="vcs-dialog-label">{t('repositoryConfig.addRule')}</span>
            <SegmentedControl
              id="vcs-repository-config-kind"
              className="vcs-repository-kind-switch"
              value={kind}
              label={t('repositoryConfig.addRule')}
              disabled={!editing}
              options={[
                { value: 'directory', label: t('repositoryConfig.directory') },
                { value: 'repository', label: t('repositoryConfig.repository') },
              ]}
              onChange={next => {
                clearPreview()
                setAddedPath(null)
                setKind(next)
              }}
            />
            <label className="vcs-dialog-label" htmlFor="vcs-repository-config-path">{t('repositoryConfig.path')}</label>
            <DialogTextInput ref={pathRef} id="vcs-repository-config-path" className="vcs-repository-path-input" disabled={!editing} value={path}
              aria-describedby={kind === 'directory' ? 'vcs-repository-config-hint' : undefined}
              onChange={event => {
                clearPreview()
                setAddedPath(null)
                setPath(event.target.value)
              }}
              onKeyDown={event => {
                const composing = (event as ComposingKeyboardEvent).isComposing
                if (event.key !== 'Enter' || event.nativeEvent?.isComposing || composing) return
                event.preventDefault()
                void checkPath()
              }} />
            {kind === 'directory' ? <p id="vcs-repository-config-hint" className="vcs-repository-hint">{t('repositoryConfig.directoryHint')}</p> : null}
            <div role="status" className="vcs-repository-feedback">
              {previewing ? <><StateDot state="ongoing" size={12} />{t('repositoryConfig.previewing')}</> : null}
              {preview !== null && (preview.repositories.length === 0 ? t('repositoryConfig.noMatches') : (
                <>{t('repositoryConfig.previewResult')} ({preview.repositories.length})</>
              ))}
              {preview?.truncated ? <> {t('repositoryConfig.previewTruncated')}</> : null}
              {addedPath !== null ? t('repositoryConfig.addedDraft', { path: addedPath }) : null}
            </div>
            <div className="vcs-dialog-actions vcs-repository-add-actions">
              <Button variant="outline" size="sm" aria-disabled={!canPreview} onClick={checkPath}>
                {t('repositoryConfig.preview')}
              </Button>
              <Tooltip label={t('repositoryConfig.add')} side="top" delayMs={250}>
                <Button variant="outline" size="sm" className="vcs-button-icon" disabled={!canAdd} icon={<PlusIcon />}
                  aria-label={t('repositoryConfig.add')} onClick={add} />
              </Tooltip>
            </div>
            {ruleLimitReached ? <p className="vcs-dialog-text">{t('repositoryConfig.ruleLimit', { limit: REPOSITORY_CONFIG_PATH_MAX })}</p> : null}
            {duplicate ? <p className="vcs-dialog-text">{t('repositoryConfig.duplicate')}</p> : null}
            {previewError === null ? null : <p className="vcs-dialog-error" role="alert">{errorMessage(t, previewError)}</p>}
            {preview?.repositories.length ? (
              <section className="vcs-repository-section vcs-repository-preview">
                <ul tabIndex={0} aria-label={t('repositoryConfig.previewResult')}>
                  {preview.repositories.map(entry => <li key={entry.path}><code>{entry.path}</code></li>)}
                </ul>
              </section>
            ) : null}
          </section>
        ) : null}
        {draft === null || configError ? null : (
          <>
            <section className="vcs-repository-section vcs-repository-limit">
              <label className="vcs-dialog-label" htmlFor="vcs-repository-config-limit">{t('repositoryConfig.limit')}</label>
              <DialogSelect id="vcs-repository-config-limit" disabled={!editing} value={String(draft.repositoryLimit)}
                aria-describedby="vcs-repository-config-limit-hint" onChange={event => { setLimit(event.target.value) }}>
                {limitChoices.map(limit => <option key={limit} value={String(limit)}>{limitLabel(limit)}</option>)}
              </DialogSelect>
              <p id="vcs-repository-config-limit-hint" className="vcs-repository-hint">
                {draft.repositoryLimit === 'unlimited'
                  ? t('repositoryConfig.limitUnlimitedHint', { limit: formatCount(DIRECTORY_CHECK_MAX, locale) })
                  : t('repositoryConfig.limitHint')}
              </p>
            </section>
            <section className="vcs-repository-section vcs-repository-concurrency">
              <div className="vcs-repository-slider-head">
                <label className="vcs-dialog-label" htmlFor="vcs-repository-config-concurrency">
                  {t('repositoryConfig.batchConcurrency')}
                </label>
                <output className="vcs-repository-slider-value" htmlFor="vcs-repository-config-concurrency">
                  {draft.batchConcurrency === BATCH_CONCURRENCY_DEFAULT
                    ? t('repositoryConfig.batchConcurrencyDefault', { count: formatCount(draft.batchConcurrency, locale) })
                    : formatCount(draft.batchConcurrency, locale)}
                </output>
              </div>
              <input
                id="vcs-repository-config-concurrency"
                className="vcs-dialog-range"
                type="range"
                min={BATCH_CONCURRENCY_MIN}
                max={BATCH_CONCURRENCY_MAX}
                step={1}
                disabled={!editing}
                value={draft.batchConcurrency}
                aria-describedby="vcs-repository-config-concurrency-hint"
                onChange={event => { setConcurrency(Number(event.target.value)) }}
              />
              <p
                id="vcs-repository-config-concurrency-hint"
                className="vcs-repository-hint"
                data-advisory={draft.batchConcurrency > BATCH_CONCURRENCY_DEFAULT ? '' : undefined}
              >
                {draft.batchConcurrency > BATCH_CONCURRENCY_DEFAULT
                  ? t('repositoryConfig.batchConcurrencyHighHint')
                  : t('repositoryConfig.batchConcurrencyHint')}
              </p>
            </section>
          </>
        )}
        <RepositorySources cwd={cwd} repositories={repositories} truncation={truncation} backends={draft?.backends ?? []}
          disabled={!editing} onChange={setBackend} t={t} locale={locale} />
      </div>
      {editable ? (
        <section id="vcs-repository-scan-results" className="vcs-repository-section vcs-repository-scan-results"
          data-idle={scan.status === 'idle' || undefined}>
          {scanMatches.length > 1 ? (
            <div className="vcs-dialog-actions vcs-repository-add-actions vcs-repository-scan-actions">
              <Button ref={scanAddAllRef} variant="outline" size="sm" disabled={!canAddAllScanned}
                onClick={() => { addScanned(scanMatches.map(root => root.path)) }}>{t('repositoryConfig.addScannedAll')}</Button>
            </div>
          ) : null}
          <div role="status" className="vcs-repository-feedback">
            {scan.status === 'scanning' ? <><StateDot state="ongoing" size={12} />{t('repositoryConfig.scanningUnlisted')}</> : null}
            {scan.status === 'ready' ? (
              <>
                {scan.result.roots.length === 0 ? t('repositoryConfig.noUnlisted')
                  : scanMatches.length === 0 ? t('repositoryConfig.unlistedInDraft')
                    : `${t('repositoryConfig.unlistedFound')} (${scanMatches.length})`}
                {scanAddedPath !== null ? <> {t('repositoryConfig.addedDraft', { path: scanAddedPath })}</> : null}
                {scanMatches.length > scanCapacity ? <> {t('repositoryConfig.scanCapacity', { available: scanCapacity })}</> : null}
                {scan.result.truncated ? <> {t('repositoryConfig.scanTruncated')}</> : null}
              </>
            ) : null}
          </div>
          {scan.status === 'error' ? <p className="vcs-dialog-error" role="alert">{errorMessage(t, scan.error)}</p> : null}
          {scanMatches.length > 0 ? (
            <ul aria-label={t('repositoryConfig.unlistedFound')}>
              {scanMatches.map(root => {
                const label = t('repositoryConfig.addScannedPath', { path: root.path })
                return (
                  <li key={root.path}>
                    <code>{root.path}</code>
                    <Tooltip label={label} side="top" delayMs={250}>
                      <Button variant="ghost" size="sm" className="vcs-button-icon" disabled={!editing || scanCapacity < 1}
                        icon={<PlusIcon />}
                        ref={button => {
                          if (button === null) scanAddButtons.current.delete(root.path)
                          else scanAddButtons.current.set(root.path, button)
                        }}
                        aria-label={label}
                        onClick={() => { addScanned([root.path]) }} />
                    </Tooltip>
                  </li>
                )
              })}
            </ul>
          ) : null}
        </section>
      ) : null}
      {saving ? <p className="vcs-dialog-busy" role="status"><StateDot state="ongoing" size={12} />{t('repositoryConfig.saving')}</p> : null}
      {loadError ?? configError ?? saveError ? (
        <p className="vcs-dialog-error" role="alert">{errorMessage(t, loadError ?? configError ?? saveError)}</p>
      ) : null}
      <div className="vcs-dialog-actions vcs-repository-footer">
        {editable ? (
          <Button ref={scanButtonRef} variant="outline" size="sm" className="vcs-repository-scan"
            aria-controls="vcs-repository-scan-results"
            aria-disabled={!editing || scan.status === 'scanning'} onClick={findUnlisted}>
            {t('repositoryConfig.scanUnlisted')}
          </Button>
        ) : null}
        {conflict || configError || loadError ? (
          <Button variant="outline" size="sm" onClick={reload}>
            {conflict ? t('repositoryConfig.discardReload') : t('error.retry')}
          </Button>
        ) : null}
        <Button variant="outline" size="sm" aria-disabled={saving} onClick={() => { if (!saving) onCancel() }}>
          {t('branch.cancel')}
        </Button>
        <Button type="submit" variant="primary" size="sm" className="vcs-repository-save" disabled={!canSave}>{t('repositoryConfig.save')}</Button>
      </div>
    </Dialog>
  )
}
