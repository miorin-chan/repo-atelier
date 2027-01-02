# Agent Guidelines

Package-specific rules for `@miorin/repo-atelier`, supplementing the enclosing workspace `AGENTS.md`,
`AGENTS.local.md`, and `packages/AGENTS.md`.

## Scope

Repo Atelier is a host-independent version control panel.
Host integration (DSH services, slots, the right sidebar, shortcuts, and turns) stays in each adapter,
such as `plugins/dsh-repo-atelier` in the workspace.

- `src/core/` (`./core`) holds pure modules shared by the engine and the panel, with no Node, DOM, or React at runtime.
- `src/node/` (`./node`) holds the Git/Jujutsu engine and routes: [host.ts](src/node/host.ts) defines the host port
  and [routes.ts](src/node/routes.ts) the route table.
- `src/react/` (`./react`) holds the panel components, request client, styles, themes, primitives, and dictionaries.

## Documentation and locales

- Read [DESIGN.md](DESIGN.md) before changing panel behavior; [IMPLEMENTATION.md](IMPLEMENTATION.md) covers layering,
  routes, data shapes, algorithms, limits, and reuse sources.
- Keep `README.md` (English) and `README.zh.md` (Chinese) for users, and write other development documents in Chinese.
  Third-party notices belong in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
- Maintain all eight locales (`en`, `zh`, `ja`, `de`, `es`, `fr`, `pt`, `ru`) together.

## Boundaries

- `package.json`, `src/`, `test/`, and `dist/` import nothing from `@deepseek-ai/*`.
  Annotate adapted upstream code with the package, version or commit, source path, and symbol name,
  and keep its license and attribution.
- Runtime dependencies point only from `react` and `node` to `core`.
  Declaration files reachable from `core` and `react` contain no Node types.
- Path containment, argv allowlists, environment sanitizing, timeouts, and output limits stay in this package;
  the host port provides only primitives.
- Style only with `--atelier-*` tokens; hosts supply their prefix through `atelierStyles(prefix)`
  and `provideAtelierTokenPrefix`.
- Route paths, request fields, status codes, and error codes are a public protocol.
  Update [IMPLEMENTATION.md](IMPLEMENTATION.md) and every host adapter when they change.
- Prefer recognizable icons for common action buttons, and use visible text only when an icon alone would be unclear.

## Build, check, and format

- `pnpm run build` compiles `src/` file by file into `dist/`, which Git ignores.
  `pnpm run check` builds, checks types, runs the tests, and compares the artifacts.
- Tests that rely on real file events are skipped, with the reason,
  where files cannot be watched (such as the Claude Code sandbox).
  Run them outside the sandbox after changing watcher code.
- After a UI change, rebuild the adapters that depend on this package, run their checks,
  and verify in a running host; the workspace provides `node tools/dsh-shots.mts` and `tools/dsh-web-drive`.
- Format edited Markdown with `docs/scripts/reflow md <path>`, and run `prek install` once
  after cloning, because Git does not copy hooks (in a restricted sandbox,
  commit with `PREK_HOME="${TMPDIR:?}/prek-dsh" git commit -m "..."`).
