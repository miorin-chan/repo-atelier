/** Shared by the list and its stored reading position, including before the panel loads. */
export const FILTERS = ['unsaved', 'unique', 'diverged', 'behind', 'merged', 'stash', 'op'] as const
export type FilterId = typeof FILTERS[number]
export type RepositoryRule = 'active' | 'clean'
export type ListFilters =
  | { kind: 'repositories'; query: string; rule: RepositoryRule | null; state: FilterId | null }
  | { kind: 'turn'; query: string }

export const NO_LIST_FILTERS: ListFilters = Object.freeze({ kind: 'repositories', query: '', rule: null, state: null })

/** Turn filters require the live navigation payload, so they never cross scopes. */
export function restoreListFilters(value: unknown): ListFilters {
  if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'repositories') return NO_LIST_FILTERS
  const filter = value as Record<string, unknown>
  return {
    kind: 'repositories',
    query: typeof filter.query === 'string' ? filter.query : '',
    state: FILTERS.find(id => id === filter.state) ?? null,
    rule: filter.rule === 'active' || filter.rule === 'clean' ? filter.rule : null,
  }
}
