/** Look up one localized string by key, filling `{name}` placeholders from `params`. */
export type Translate = (key: string, params?: Record<string, unknown>) => string
