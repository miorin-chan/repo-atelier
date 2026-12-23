/**
 * UI dictionaries for Repo Atelier.
 *
 * Composes shared repository-dialog strings from `@miorin/workspace-repositories/react`
 * beneath Repo Atelier's per-locale dictionaries so shared dialog copy has one
 * canonical home while Repo Atelier overrides panel-specific phrasing.
 */

import { WORKSPACE_REPO_DICTIONARIES } from '@miorin/workspace-repositories/react'

import en from './locales/en.js'
import zh from './locales/zh.js'
import ja from './locales/ja.js'
import es from './locales/es.js'
import fr from './locales/fr.js'
import de from './locales/de.js'
import ru from './locales/ru.js'
import pt from './locales/pt.js'

/** One UI dictionary: flat locale keys to localized copy. */
export type LocaleDict = Record<string, string>

const merge = (base: Readonly<Record<string, string>>, extra: LocaleDict): LocaleDict =>
  Object.freeze({ ...base, ...extra })

/** Dictionary set keyed by locale id. */
export const DICTIONARIES = (
  Object.freeze({
    en: merge(WORKSPACE_REPO_DICTIONARIES.en, en),
    zh: merge(WORKSPACE_REPO_DICTIONARIES.zh, zh),
    ja: merge(WORKSPACE_REPO_DICTIONARIES.ja, ja),
    es: merge(WORKSPACE_REPO_DICTIONARIES.es, es),
    fr: merge(WORKSPACE_REPO_DICTIONARIES.fr, fr),
    de: merge(WORKSPACE_REPO_DICTIONARIES.de, de),
    ru: merge(WORKSPACE_REPO_DICTIONARIES.ru, ru),
    pt: merge(WORKSPACE_REPO_DICTIONARIES.pt, pt),
  }) satisfies Readonly<Record<string, LocaleDict>>
)
