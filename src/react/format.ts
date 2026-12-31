/**
 * Pure display helpers shared by the Changes and History panes.
 *
 * Git data arrives normalized (epoch milliseconds, repository-relative POSIX
 * paths, single-letter statuses); this module turns it into strings and tree
 * shapes without touching the DOM.
 */

import type { Translate } from './translate.js'
import type { MergeOutcome } from '../core/refs.js'
import type { ApiFailure, BranchOpAnswer, CommitMenuAction, CommitOpAnswer } from './api.js'
import type { BranchOpAction } from './branch.js'
import type { SyncMode } from './sync.js'

export type { BranchOpAction, BranchOpAnswer as BranchOpResult, CommitMenuAction as CommitOpAction, CommitOpAnswer as CommitOpResult }

/** One stable status letter the panel renders. */
const STATUS_KEYS: Readonly<Record<string, string>> = {
  M: 'status.modified',
  A: 'status.added',
  D: 'status.deleted',
  R: 'status.renamed',
  C: 'status.copied',
  U: 'status.conflict',
}

/**
 * Translation key for one Git status letter. An untracked row shows the same
 * `U` as a conflict but says "untracked", so the two read differently.
 */
export function statusKey(status: string, untracked = false): string {
  if (untracked) return 'status.untracked'
  return STATUS_KEYS[status] ?? 'status.changed'
}

/** Split a path into its directory and base name. */
export function splitPath(path: string): { dir: string; base: string } {
  const cut = path.lastIndexOf('/')
  if (cut < 0) return { dir: '', base: path }
  return { dir: path.slice(0, cut + 1), base: path.slice(cut + 1) }
}

/** Show a repository relative to the session directory when one contains the other. */
export function sessionRelativePath(cwd: string | null | undefined, path: string): string {
  if (!cwd) return path
  const windows = /^(?:[a-z]:|\\\\)/i.test(cwd)
  const root = (windows ? cwd.replaceAll('\\', '/') : cwd).replace(/\/+$/u, '')
  const normalized = (windows ? path.replaceAll('\\', '/') : path).replace(/\/+$/u, '')
  if (normalized === root) return '.'
  if (normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1)
  if (root.startsWith(`${normalized}/`)) return root.slice(normalized.length + 1).split('/').map(() => '..').join('/')
  return path
}

/**
 * Split a repository's title into the directory it sits in and its own name.
 * A repository inside the workspace is titled by its relative path; one at the
 * workspace root, above it, or elsewhere has no such path and keeps its name.
 */
export function repositoryTitle(
  cwd: string | null | undefined, repository: { readonly path: string, readonly name: string },
): { dir: string; base: string } {
  const path = sessionRelativePath(cwd, repository.path)
  const outside = path === '.' || path === '..' || path.startsWith('../') || path === repository.path
  return outside ? { dir: '', base: repository.name } : splitPath(path)
}

/** Shorten a commit id to Git's usual seven characters. */
export function shortSha(sha: string): string {
  return typeof sha === 'string' ? sha.slice(0, 7) : ''
}

/** Shorten a change id for a dense row; the detail shows the full short id. */
export function shortChangeId(changeId: string): string {
  return typeof changeId === 'string' ? changeId.slice(0, 8) : ''
}

/** Format a count with the active locale's digit grouping. */
export function formatCount(value: number, locale?: string): string {
  try {
    return new Intl.NumberFormat(locale).format(value)
  } catch {
    return String(value)
  }
}

/**
 * CLDR plural categories each shipped dictionary supplies for a pluralized key.
 *
 * DSH's locale service does flat `{name}` interpolation with no plural rules.
 * `es`, `fr`, and `pt` omit CLDR's `many` category because it only applies to
 * compact words ("1 million de ..."), not digit-formatted counts; any category
 * outside the resolved dictionary's set falls back to `other`.
 */
/** The CLDR plural categories one dictionary supplies for a pluralized key. */
export type PluralCategory = 'one' | 'few' | 'many' | 'other'

/** Freeze the category table while pinning each list's literals to `PluralCategory`. */
function freezeCategories(lists: Record<string, readonly PluralCategory[]>): Readonly<Record<string, readonly PluralCategory[]>> {
  return Object.freeze(lists)
}

export const PLURAL_CATEGORIES = freezeCategories({
  zh: Object.freeze(['other']),
  ja: Object.freeze(['other']),
  en: Object.freeze(['one', 'other']),
  de: Object.freeze(['one', 'other']),
  es: Object.freeze(['one', 'other']),
  fr: Object.freeze(['one', 'other']),
  pt: Object.freeze(['one', 'other']),
  ru: Object.freeze(['one', 'few', 'many', 'other']),
})

const pluralRulesCache = new Map<string, Intl.PluralRules>()

/**
 * Resolve the shipped dictionary and BCP 47 tag used to select a plural form.
 *
 * Unknown locales (including an external language pack whose fallback ends at
 * English, or an omitted locale in tests) fall back to English so the selected
 * plural key always matches the dictionary DSH will read. Regional variants of
 * a shipped language keep their full tag for `Intl.PluralRules` while clamping
 * to the primary dictionary's shipped categories.
 */
function resolvePluralLocale(locale: string | undefined): { dict: string; tag: string } {
  if (typeof locale !== 'string') return { dict: 'en', tag: 'en' }
  const trimmed = locale.trim().replaceAll('_', '-')
  const normalized = trimmed.toLowerCase()
  if (normalized === '') return { dict: 'en', tag: 'en' }
  if (Object.hasOwn(PLURAL_CATEGORIES, normalized)) return { dict: normalized, tag: normalized }
  const primary = normalized.split('-')[0]
  if (Object.hasOwn(PLURAL_CATEGORIES, primary)) return { dict: primary, tag: trimmed }
  return { dict: 'en', tag: 'en' }
}

/** Cached `Intl.PluralRules` instance for a validated BCP 47 tag. */
function pluralRulesFor(tag: string): Intl.PluralRules {
  let rules = pluralRulesCache.get(tag)
  if (rules === undefined) {
    rules = new Intl.PluralRules(tag)
    if (pluralRulesCache.size >= 32) pluralRulesCache.clear()
    pluralRulesCache.set(tag, rules)
  }
  return rules
}

/**
 * Pick the CLDR plural category for a count within the categories shipped by
 * the resolved dictionary.
 */
export function pluralCategory(count: number, locale?: string): PluralCategory {
  const { dict, tag } = resolvePluralLocale(locale)
  const allowed = PLURAL_CATEGORIES[dict]
  if (allowed.length === 1) return allowed[0] ?? 'other'
  if (typeof count !== 'number' || !Number.isFinite(count)) return 'other'
  let category: PluralCategory = 'other'
  try {
    category = pluralRulesFor(tag).select(count) as PluralCategory
  } catch {
    try {
      category = pluralRulesFor(dict).select(count) as PluralCategory
    } catch {
      category = count === 1 ? 'one' : 'other'
    }
  }
  return allowed.includes(category) ? category : 'other'
}

/** Resolve the pluralized dictionary key for a base key and numeric count. */
export function pluralKey(baseKey: string, count: number, locale?: string): string {
  return `${baseKey}.${pluralCategory(count, locale)}`
}

/**
 * Translate a pluralized count phrase, selecting the locale's plural form and
 * formatting `{count}` with the active locale's digit grouping.
 */
export function formatPlural(t: Translate, baseKey: string, count: number, locale?: string, vars?: Record<string, string>): string {
  const formatted = formatCount(count, locale)
  const params = vars === undefined ? { count: formatted } : { ...vars, count: formatted }
  return t(pluralKey(baseKey, count, locale), params)
}

/** Format an instant as a date and a time. */
export function formatDateTime(ms: number, locale?: string): string {
  if (!Number.isFinite(ms)) return ''
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms))
  } catch {
    try {
      return new Date(ms).toISOString()
    } catch {
      return ''
    }
  }
}

/** Pick a relative-time unit from an elapsed second count. */
function relativeUnit(seconds: number): [Intl.RelativeTimeFormatUnit, number] {
  if (seconds < 60) return ['second', Math.max(1, Math.round(seconds))]
  if (seconds < 3600) return ['minute', Math.round(seconds / 60)]
  if (seconds < 86400) return ['hour', Math.round(seconds / 3600)]
  return ['day', Math.round(seconds / 86400)]
}

/**
 * Format a commit time the way a history list reads it: relative while recent,
 * absolute once it leaves the last week.
 */
export function formatCommitTime(ms: number, now = Date.now(), locale?: string): string {
  if (!Number.isFinite(ms)) return ''
  const seconds = Math.max(0, (now - ms) / 1000)
  if (seconds < 7 * 86400) {
    const [unit, value] = relativeUnit(seconds)
    try {
      return new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' }).format(-value, unit)
    } catch {
      // Fall through to an absolute format when RelativeTimeFormat is unavailable.
    }
  }
  return formatDateTime(ms, locale)
}

/** Format an instant with the fields given, and with its year unless that is this one. */
function formatThisYear(ms: number, now: number, locale: string | undefined, fields: Intl.DateTimeFormatOptions): string {
  if (!Number.isFinite(ms)) return ''
  const date = new Date(ms)
  const year = date.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' as const }
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', ...year, ...fields }).format(date)
}

/** The time at the end of a closed row: how long ago for a week, and then the day. */
export function formatRowTime(ms: number, now = Date.now(), locale?: string): string {
  return now - ms < 7 * 86_400_000 ? formatCommitTime(ms, now, locale) : formatThisYear(ms, now, locale, {})
}

/** The exact time an open row gives, as short as it can be. */
export function formatExactTime(ms: number, now = Date.now(), locale?: string): string {
  return formatThisYear(ms, now, locale, { hour: 'numeric', minute: '2-digit' })
}

/** The number of changed lines a file row states, or nulls when unknown. */
export function lineCounts(entry: { added?: number; deleted?: number } | null | undefined): { added: number | null; deleted: number | null } {
  if (entry === null || entry === undefined) return { added: null, deleted: null }
  return {
    added: typeof entry.added === 'number' ? entry.added : null,
    deleted: typeof entry.deleted === 'number' ? entry.deleted : null,
  }
}

/** Stable Host error codes mapped to localized copy. */
const ERROR_KEYS: Readonly<Record<string, string>> = {
  'no-session': 'error.noSession',
  'no-cwd': 'error.noCwd',
  'not-a-repo': 'error.notARepo',
  'not-found': 'error.notFound',
  timeout: 'error.timeout',
  'output-too-large': 'error.outputTooLarge',
  network: 'error.network',
  'bad-request': 'error.badRequest',
  internal: 'error.internal',
  forbidden: 'error.forbidden',
  busy: 'error.busy',
  'git-capacity': 'error.gitCapacity',
  'stale-diff': 'error.staleDiff',
  'file-changed': 'error.fileChanged',
  'file-not-editable': 'error.fileNotEditable',
  'file-outside-scope': 'error.fileOutsideScope',
  'file-too-large': 'error.fileTooLarge',
  'file-write-failed': 'error.fileWriteFailed',
  'file-exists': 'error.fileExists',
  'file-nested-repository': 'error.fileNestedRepository',
  'file-conflicted': 'error.fileConflicted',
  'file-in-use': 'error.fileInUse',
  'file-undo-stale': 'error.fileUndoStale',
  'file-action-failed': 'error.fileActionFailed',
  'staging-unsupported': 'error.stagingUnsupported',
  'staging-failed': 'error.stagingFailed',
  'stage-history-stale': 'error.stageHistoryStale',
  'stage-history-unavailable': 'error.stageHistoryUnavailable',
  'stage-history-busy': 'error.stageHistoryBusy',
  'no-upstream': 'error.noUpstream',
  'no-remote': 'error.noRemote',
  'multiple-remotes': 'error.multipleRemotes',
  // Git's branch divergence is handled by the sync action. A read cannot reconcile Jujutsu operation heads.
  diverged: 'snapshot.diverged',
  'pull-blocked': 'error.pullBlocked',
  'remote-failed': 'error.remoteFailed',
  'fetch-refspec-unsupported': 'error.fetchRefspecUnsupported',
  'switch-blocked': 'error.switchBlocked',
  'switch-failed': 'error.switchFailed',
  'branch-invalid': 'error.branchInvalid',
  'branch-exists': 'error.branchExists',
  'branch-not-fast-forward': 'error.branchNotFastForward',
  'branch-unmerged': 'error.branchUnmerged',
  'branch-in-use': 'error.branchInUse',
  'ref-stale': 'refForm.changed',
  'remote-unsafe': 'error.remoteUnsafe',
  'upstream-failed': 'error.upstreamFailed',
  'merge-blocked': 'error.mergeBlocked',
  'rebase-blocked': 'error.rebaseBlocked',
  'branch-failed': 'error.branchFailed',
  'tag-invalid': 'error.tagInvalid',
  'tag-exists': 'error.tagExists',
  'tag-missing': 'error.tagMissing',
  'tag-conflict': 'error.tagConflict',
  'tag-sign-failed': 'error.tagSignFailed',
  'tag-fetch-failed': 'error.tagFetchFailed',
  'tag-delete-failed': 'error.tagDeleteFailed',
  'remote-missing': 'error.remoteMissing',
  'publish-stale': 'error.publishStale',
  'remote-branch-missing': 'error.remoteBranchMissing',
  'remote-branch-stale': 'error.remoteBranchStale',
  'tag-push-failed': 'error.tagPushFailed',
  'tag-failed': 'error.tagFailed',
  'checkout-blocked': 'error.checkoutBlocked',
  'checkout-obstructed': 'error.checkoutObstructed',
  'checkout-stale': 'error.checkoutStale',
  'commit-not-on-branch': 'error.commitNotOnBranch',
  'commit-conflict': 'error.commitConflict',
  'commit-blocked': 'error.commitBlocked',
  'commit-drop-nonlinear': 'error.commitDropNonlinear',
  'commit-failed': 'error.commitFailed',
  'stash-missing': 'error.stashMissing',
  'stash-empty': 'stash.saveEmpty',
  'stash-blocked': 'error.stashBlocked',
  'stash-conflict': 'error.stashConflict',
  'stash-failed': 'error.stashFailed',
  'repository-config-invalid': 'error.repositoryConfigInvalid',
  'repository-config-conflict': 'error.repositoryConfigConflict',
  'repository-config-write-failed': 'error.repositoryConfigWriteFailed',
  'repository-path-unavailable': 'error.repositoryPathUnavailable',
  'worktree-protected': 'error.worktreeProtected',
  'worktree-in-use': 'error.worktreeInUse',
  'worktree-locked': 'error.worktreeLocked',
  'worktree-dirty': 'error.worktreeDirty',
  'worktree-unreferenced': 'error.worktreeUnreferenced',
  'worktree-unsupported': 'error.worktreeUnsupported',
  'worktree-failed': 'error.worktreeFailed',
  'worktree-partial': 'error.worktreePartial',
  'worktree-path-invalid': 'error.worktreePathInvalid',
  'worktree-revision-invalid': 'error.worktreeRevisionInvalid',
  'worktree-exists': 'error.worktreeExists',
  'worktree-stale': 'error.worktreeStale',
}

/** Localized text for one API failure, falling back to the Host message. */
export function errorMessage(t: Translate, error: ApiFailure | null | undefined): string {
  const reason = failureReason(t, error)
  if (error?.fetched === undefined) return reason
  const key = error.code === 'timeout' || error.code === 'internal' ? 'error.pullUnverified' : 'error.pullPartial'
  return t(key, { sha: error.fetched ? shortSha(error.fetched) : '—', reason })
}

function failureReason(t: Translate, error: ApiFailure | null | undefined): string {
  if (error?.code === 'merge-blocked') {
    if (error.path) return t('error.mergeObstructed', { path: error.path })
    if (error.mergeReason === 'conflict') return t('error.commitConflict')
    if (error.mergeReason === 'ff-only') return t('error.mergeDiverged')
    if (error.mergeReason === 'verify-signatures') return t('error.squashVerify')
  }
  if (error?.code === 'worktree-trash') {
    return error.paths?.length ? t('error.worktreeTrash', { paths: error.paths.join(' · ') }) : t('error.worktreeTrashUnknown')
  }
  if (error?.code === 'checkout-stale' && error.currentRef !== undefined) {
    return `${t('error.checkoutStale')} ${error.currentRef ?? 'HEAD'} · ${error.currentHead ? shortSha(error.currentHead) : '—'}`
  }
  const key = error?.code === undefined ? undefined : ERROR_KEYS[error.code]
  if (key !== undefined) return error?.path === undefined ? t(key) : t(key, { path: error.path })
  return error?.message ?? t('error.internal')
}

/**
 * Localized outcome of one sync, pull, pull-rebase, or push: what moved, and to or from which upstream.
 */
export function syncMessage(
  t: Translate,
  result: { upstream?: string; pulled?: number; pushed?: number; rebased?: boolean; published?: boolean } | null | undefined,
  locale?: string,
  mode?: SyncMode,
): string {
  const upstream = typeof result?.upstream === 'string' ? result.upstream : ''
  const pushed = typeof result?.pushed === 'number' && Number.isSafeInteger(result.pushed) ? result.pushed : 0
  const pulled = typeof result?.pulled === 'number' && Number.isSafeInteger(result.pulled) ? result.pulled : 0
  if (result?.published === true) return t('sync.published', { upstream })
  if (result?.rebased === true) return t('sync.rebased', { upstream })
  if (pushed > 0) return formatPlural(t, 'sync.pushed', pushed, locale, { upstream })
  if (pulled > 0) return formatPlural(t, 'sync.pulled', pulled, locale, { upstream })
  if (mode === 'pull' || mode === 'pull-rebase') return t('sync.pullLevel', { upstream })
  return t('sync.level', { upstream })
}

/** Localized outcome of one branch switch: the branch now checked out. */
export function switchMessage(t: Translate, result: { branch?: unknown } | null | undefined, requested: string): string {
  const branch = typeof result?.branch === 'string' && result.branch !== '' ? result.branch : requested
  return t('switch.done', { branch })
}

/** Git settings can request a pause or squash even when the form used the default. */
const MERGE_RESULTS: Record<MergeOutcome, string> = {
  merged: 'branch.merged', 'fast-forward': 'branch.fastForwarded', 'up-to-date': 'branch.upToDate',
  'merge-pending': 'refs.mergePending', squashed: 'refs.squashed',
}

function mergeMessage(t: Translate, current: string, branch: string, result: MergeOutcome = 'merged'): string {
  return t(MERGE_RESULTS[result], { current, branch })
}

/** Localized outcome of one branch action: what changed and where. */
export function branchOpMessage(t: Translate, action: BranchOpAction, branch: string, result: BranchOpAnswer | null | undefined): string {
  const current = typeof result?.current === 'string' && result.current !== '' ? result.current : branch
  if (action === 'rename') {
    const from = typeof result?.from === 'string' && result.from !== '' ? result.from : branch
    const to = typeof result?.branch === 'string' && result.branch !== '' ? result.branch : branch
    return t('branch.renamed', { from, branch: to })
  }
  if (action === 'delete') return t('branch.deleted', { branch })
  if (action === 'checkout-remote') {
    const local = typeof result?.local === 'string' && result.local !== '' ? result.local : branch
    if (result?.result === 'fast-forward') {
      return result.switched === false
        ? t('branch.fastForwarded', { current: local, branch })
        : t('branch.fastForwardedRemoteCheckout', { branch, local })
    }
    if (result?.result === 'up-to-date') {
      return result.switched === false
        ? t('branch.checkedOutRemoteUpToDateCurrent', { branch, local })
        : t('branch.checkedOutRemoteUpToDate', { branch, local })
    }
    return t('branch.checkedOutRemote', { branch, local })
  }
  if (action === 'delete-remote') return t('branch.deletedRemote', { branch })
  if (action === 'merge' || action === 'merge-remote' || action === 'pull-remote') {
    const source = result?.fetched ? `${branch} (${shortSha(result.fetched)})` : branch
    return mergeMessage(t, current, source, result?.result)
  }
  if (action === 'rebase') return t('branch.rebased', { current, branch })
  const upstream = typeof result?.upstream === 'string' && result.upstream !== '' ? result.upstream : branch
  return result?.pushed === false
    ? t('branch.pushLevel', { branch, upstream })
    : t('branch.pushed', { branch, upstream })
}

/** Localized outcome of one tag action: what changed and where. */
export function tagOpMessage(t: Translate, action: 'delete' | 'push', tag: string, result: { remote?: string; pushed?: boolean } | null | undefined): string {
  if (action === 'delete') return t('tag.deleted', { tag })
  const remote = typeof result?.remote === 'string' && result.remote !== '' ? result.remote : tag
  return result?.pushed === false
    ? t('tag.pushLevel', { tag, remote })
    : t('tag.pushed', { tag, remote })
}

/** Explicit reset mode label keys for commitOpMessage. */
const RESET_LABEL_KEYS: Readonly<Record<string, string>> = {
  soft: 'commit.resetSoft',
  mixed: 'commit.resetMixed',
  hard: 'commit.resetHard',
}

/** Localized outcome of one commit action: what changed and where. */
export function commitOpMessage(t: Translate, action: CommitMenuAction, target: { sha: string; name?: string }, result: CommitOpAnswer | null | undefined): string {
  const sha = shortSha(typeof result?.sha === 'string' && result.sha !== '' ? result.sha : target.sha)
  if (action === 'tag') {
    const tag = typeof result?.tag === 'string' && result.tag !== '' ? result.tag : target.name
    return t('commit.tagAdded', { tag, sha })
  }
  if (action === 'branch') {
    const branch = typeof result?.branch === 'string' && result.branch !== '' ? result.branch : target.name
    return t(result?.checkedOut === true ? 'commit.branchCreatedCheckedOut' : 'commit.branchCreated', { branch, sha })
  }
  if (action === 'checkout') return t('commit.checkedOut', { sha })
  const current = typeof result?.current === 'string' && result.current !== '' ? result.current : ''
  if (action === 'cherry-pick') return t('commit.cherryPicked', { sha, current })
  if (action === 'revert') return t('commit.reverted', { sha, current })
  if (action === 'drop') return t('commit.dropped', { sha, current })
  if (action === 'merge') return mergeMessage(t, current, sha, result?.result)
  if (action === 'rebase') return t('commit.rebased', { sha, current })
  const mode = typeof result?.mode === 'string' ? result.mode : 'mixed'
  const modeLabel = t(RESET_LABEL_KEYS[mode] ?? 'commit.resetMixed')
  return t('commit.resetDone', { sha, current, mode: modeLabel })
}
