/** Merged German dictionary (`@miorin/workspace-repositories` beneath Repo Atelier copy). */
import ws from '@miorin/workspace-repositories/react/locales/de'
import own from './own/de.js'
import type { LocaleDict } from './types.js'

const dictionary: LocaleDict = Object.freeze({ ...ws, ...own })
export default dictionary
