# Repo Atelier

English | [中文](README.zh.md)

A version control panel for **Git** and **Jujutsu** that any host can embed.
Two columns read left to right: a Repositories column (which tiles
into side-by-side repositories) shows the branches, worktrees, and stashes across many repositories,
and a History column shows working changes and history with a lane graph.
The selected revision opens its change tree and diffs below its own row, and the lanes run on beside them.
Press `f` on a line to open its whole file there, or `/` to search that version by file name and content.
The file takes the place of the whole History column until `Esc` returns to the same line of the diff.
You can edit working tree files in place and create, rename, move, or delete them in the file tree.
Undo is available until you close or reload the panel.
A draft at the destination blocks a move or its undo.

Repositories with `.jj` use Jujutsu, including those with `.git` alongside it.
Select one colocated workspace and choose **View Git** in History to browse local commits in read-only mode.
Choose **Refresh and view** to compare `HEAD` with the index and the index with the files on disk.
Open a staged file to read or copy its indexed text, even if the file has changed again on disk.
**Back to Jujutsu** leaves `@` unchanged. If the selected repository's entry workspace passes the checks,
**Review and update in Jujutsu** checks it again and asks for confirmation before recording changes.
This view requires Git with `--no-lazy-fetch` and never downloads missing objects.
It disables external filters, so an LFS pointer in the index may differ from the file on disk.

Open **Branches and tags** from a Git repository or its History header to find a name beyond the current history page.
Select a name to locate its commit, or use `…` or `Shift+F10` to open its actions.
You can start a worktree at a release tag and push the fix to a chosen remote without switching the original checkout.

To review a merge from a branch, a commit, or a pull from a specific remote branch,
choose **Create a merge commit** and check **Pause before committing**.
Review the staged changes, then run `git commit` to finish or `git merge --abort` to cancel.
Pulling a specific branch requires `git fetch --porcelain` to identify the exact commit fetched.
Use Git in a terminal to squash when the repository requires signature verification.

The Node engine reads and writes repositories through narrow host ports.
Upgrade the panel and engine together.
Expose `GET /api/vcs.refs` and `POST /api/vcs.remote-tags` alongside the existing routes.
Direct callers should follow the [request contracts](IMPLEMENTATION.md#注册与路由) for confirmation fields.
Use the raw tag object ID for tag operations, including when an annotation and its commit have different IDs.
Pushes need read access to the push destination for a ref check.
Signed tags use the configured Git signer.
DeepSeek Harness embeds the same panel in the session sidebar and the global workbench.
Other hosts can embed it in an editor extension.

## Subpath exports

- `@miorin/repo-atelier` / `@miorin/repo-atelier/core`: runtime-pure modules shared by the engine and the panel,
  with no Node, DOM, or React dependency.
- `@miorin/repo-atelier/node`: the host ports (`AtelierHost`), `createAtelierRoutes` with every HTTP route,
  the Git and Jujutsu backends, repository discovery, staging, writes, and refresh signals.
- `@miorin/repo-atelier/react`: the `<RepoAtelier>` panel, its request client, `atelierStyles()`, theme tokens,
  `<AtelierProvider>`, and pluggable host primitives.
- `@miorin/repo-atelier/react/shell`: lightweight startup helpers (`AtelierProvider`, token and primitive hooks,
  tab title and turn summary stores, reading handoff, panel commands, and workspace cache helpers) with no panel,
  API validator, CodeMirror, stylesheet, or dictionary dependency.
- `@miorin/repo-atelier/react/editor`: standalone CodeMirror adapter (`createEditor`) for lazy loading
  via `RepoAtelierProps.loadEditor`.
- `@miorin/repo-atelier/react/diff`: VCS staging-aware `FileDiff` wrapper and stylesheet built
  on `@miorin/workbench-ui/diff`.
- `@miorin/repo-atelier/react/locales` and `@miorin/repo-atelier/react/locales/<lang>`:
  all eight merged dictionaries (`DICTIONARIES`) or one language (`en`, `zh`, `ja`, `de`,
  `es`, `fr`, `pt`, `ru`) without bundling the other seven.

## Hosting the panel

A host supplies three things. On the server, it implements `AtelierHost` (filesystem,
subprocess, and scope lookup, plus optional agent activity, turn records, web access for author pictures,
and logging) and serves the routes from `createAtelierRoutes(host, { signal })`.
Reuse one `subprocess` object across requests so Git runners share capacity.
Each handle must expose `done` for the direct result, idempotent `terminate()`
and `waitForExit()` for the entire managed range.
The spawn signal must request termination of that same range.
In the browser, it renders `<RepoAtelier scopeId={scope} t={translate} />` (or wraps it
in `<AtelierProvider tokenPrefix={prefix} primitives={primitives}>`) after injecting `atelierStyles(prefix)`
and passing `loadEditor={() => import('@miorin/repo-atelier/react/editor').then(m => m.createEditor)}`
(or a host chunk loader) so CodeMirror downloads only when a text file opens;
omitting `loadEditor` renders an error state for text files instead of bundling CodeMirror into `./react`.
The host resolves each scope identity to the directory the panel may read.
Forward the [read-only Git queries](IMPLEMENTATION.md#临时-git-只读请求) and the `/api/vcs.watch` event stream unchanged.

Return `kind: 'session'` for a session scope and pass `sessionScope` to its panel.
For a registered workspace, return `kind: 'workspace'` and omit the prop.
Both scopes support Jujutsu actions on the repository open in History.
Register both methods of `/api/vcs.change` for creating a child, editing a change
or its description, and creating a two-parent merge.
Register `GET` and `POST` on `/api/vcs.revision` for duplicate, insert before or after,
rebase, squash, file-level split, revert and abandon.
Both routes require selecting only the workspace at the repository entry path (`selected: [repo]`).
Register `GET` and `POST` on `/api/vcs.snapshot` for both automatic and manual snapshots.
When the session panel opens or becomes visible again with only its own colocated Jujutsu workspace selected,
it checks the checkout and records changes in `@` if safe, unless `pendingGitMigration` is set.
Manual recording works in either scope and asks for confirmation.
Refreshing that checkout or ending a turn reads the recorded `@` even when the working files have changed.
Forward the `action=describe` query and the `error.snapshotRecorded` flag to the panel.
Writes that can replace a colocated checkout check its entire Git index.
Independent operations such as duplicate and revert remain available with staged changes.
Register both methods of `/api/vcs.name` so users can name a revision while viewing several workspaces
when the impact check allows it.
The History header starts a child of `@`.
Row and detail menus act on the exact revision that opened the menu.
Local bookmarks and tags can also select the second parent.
Resolve conflicts externally and refresh the panel.

Forward `migration.gitPaths` from the discovery settings and `pendingGitMigration` from the repository list.
When the user confirms migration, send `migrate: true` with the configuration revision and discovery rules.
See the [request contracts](IMPLEMENTATION.md) for details.

Serve `GET /api/vcs.operations` and `GET /api/vcs.operation` for Git reflogs and the Jujutsu operation log.
Both views use `capabilities.operationHistory`.
Register `POST /api/vcs.recovery` for preview and confirmation.
Only a conversation with its own checkout selected can recover.
Refreshing operation history never requests a snapshot.

To share data between mounts, supply `createWorkspaceCache({ createStore })` as the `cache` prop.
The host implements `WorkspaceCacheOptions['createStore']` and passes the known working directory as `workspaceKey`.
When the host manages visibility, unmount hidden panels, pass `refresh={null}` initially,
and send `{ reason, revision }` with a new revision on each refresh.
Reserve `reason: 'manual'` for explicit user actions because it can snapshot non-colocated Jujutsu working copies.

The DeepSeek Harness adapter, `dsh-repo-atelier`, is the reference host.
The host contract, invariants, and route table are in [IMPLEMENTATION.md](IMPLEMENTATION.md);
the product design is in [DESIGN.md](DESIGN.md).

## Development

Use Node.js 22.18 or later.

```sh
pnpm install --frozen-lockfile # install dependencies and build dist/
npm run check                  # build, typecheck, tests, and dist freshness
npm pack --dry-run             # preview package contents
```

Changelog: [CHANGELOG.md](CHANGELOG.md) · License: MIT ([LICENSE](LICENSE),
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md))
