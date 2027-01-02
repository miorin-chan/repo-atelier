/** Merged Portuguese dictionary (`@miorin/workspace-repositories` beneath Repo Atelier copy). */
import ws from '@miorin/workspace-repositories/react/locales/pt'
import own from './own/pt.js'
import type { LocaleDict } from './types.js'

const dictionary: LocaleDict = Object.freeze({ ...ws, ...own })
export default dictionary
