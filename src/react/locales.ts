/**
 * All eight UI dictionaries for Repo Atelier (`@miorin/repo-atelier/react/locales`).
 *
 * Hosts that code-split by locale should import the matching single-locale
 * subpath `@miorin/repo-atelier/react/locales/<lang>` instead so the other
 * seven dictionaries stay out of the bundle.
 */

import en from './locales/en.js'
import zh from './locales/zh.js'
import ja from './locales/ja.js'
import es from './locales/es.js'
import fr from './locales/fr.js'
import de from './locales/de.js'
import ru from './locales/ru.js'
import pt from './locales/pt.js'
import type { LocaleDict } from './locales/types.js'

export type { LocaleDict }

/** Dictionary set keyed by locale id. */
export const DICTIONARIES = Object.freeze({
  en,
  zh,
  ja,
  es,
  fr,
  de,
  ru,
  pt,
}) satisfies Readonly<Record<string, LocaleDict>>
