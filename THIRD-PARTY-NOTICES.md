# Third-Party Notices

## Adapted Sources

1. **FileDiff staging wrapper and diff toolbar icons**
   - Files: `src/react/diff/FileDiff.ts`, `src/react/diff/useDiffLineSelection.ts`, `src/react/diff/staging.css`,
     `src/react/ui.tsx`
   - Source: Core `FileDiff` viewer and stylesheet are now imported from `@miorin/workbench-ui/diff` (adapted
     from DeepSeek Harness `@deepseek-ai/dsh-client-ui-deliverables`,
     `src/client/FileDiff.tsx` and `FileDiff.module.css`).
     This package retains the Git staging wrapper and toolbar/panel icon glyphs adapted
     from `@deepseek-ai/dsh-client-ui-primitives` (`compare-split-outline`, `wrap-fill`, `nowrap-fill`,
     `settings-outline`, `plus-outline`, and `ellipsis-outline`)
   - Copyright (c) 2026 DeepSeek — [MIT License](licenses/MIT-DeepSeek.txt)
2. **Commit graph layout**
   - File: `src/react/history/layout.ts`
   - Source: [git-graph-plus](https://github.com/the0807/git-graph-plus), `src/git/git-graph-builder.ts`,
     commit `c6c2a9a` — [Apache-2.0 License](licenses/Apache-2.0.txt)
   - That file states it is a port of SourceGit, Copyright (c) SourceGit contributors —
     [MIT License](licenses/MIT-SourceGit.txt).
     Its header is retained.
3. **Engine route and Git output parser design**
   - Reference: [dsh-git-view](https://github.com/shinchen6/dsh-git-view) `1.1.3` (Apache-2.0).
     Path containment, argument allowlisting, and the read-only route set in this package differ from that reference.
