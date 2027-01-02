/**
 * Tiny locale-independent formatting leaves shared by startup shells (`shell.ts`,
 * `tab-title.ts`) and the full panel formatter (`format.ts`).
 */

import type { Translate } from './translate.js'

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
