/** Merged Spanish dictionary (`@miorin/workspace-repositories` beneath Repo Atelier copy). */
import ws from '@miorin/workspace-repositories/react/locales/es'
import own from './own/es.js'
import type { LocaleDict } from './types.js'

const dictionary: LocaleDict = Object.freeze({ ...ws, ...own })
export default dictionary
