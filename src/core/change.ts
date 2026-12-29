/** User input limit before Jujutsu adds the terminating newline. */
export const CHANGE_DESCRIPTION_BYTES = 65_536

/** Preserve blank lines, including an explicitly cleared description. */
export function recordedDescription(value: string): string {
  return value === '' || value.endsWith('\n') ? value : `${value}\n`
}

/** A local name chosen as the second parent, checked again before merging. */
export interface MergeReference {
  kind: 'bookmark' | 'tag'
  name: string
}

export type ChangeCommand =
  | { action: 'new' }
  | { action: 'describe'; description: string }
  | { action: 'edit' }
  | { action: 'merge'; reference?: MergeReference }
