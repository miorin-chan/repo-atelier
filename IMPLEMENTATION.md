# 实现：Repo Atelier

本文记录实现契约：分层与宿主端口、引擎路由与安全边界、核心数据形状、资源上限、面板构建与宿主接口、图与变更树管线，
以及代码复用来源。 文中的 Host 指引擎所在的服务端一半，Client 指浏览器里的面板。

## 分层与宿主端口

### 三层子路径

本包以单一 ESM 加类型声明包导出三层子路径，`.` 重导出 `./core`。

| 子路径 | 运行环境 | 内容 |
| --- | --- | --- |
| `./core` | 全环境，运行时零 Node、DOM 与 React | 引擎与面板共用的纯模块与线协议类型：错误分类、能力声明、共用线协议形状、diff/状态/目录解析、贮藏与活动形状、抓取调度、单飞读取。 |
| `./node` | Node.js 22.18+ / 24+ | 宿主端口类型、`CommandRunner`、Git/Jujutsu 后端、仓库发现与配置、暂存与 index 事务、写入操作、刷新信号中心与路由表。 |
| `./react` | 浏览器，React 18–19 | `<RepoAtelier>` 面板、请求客户端、样式表、主题 token、可插拔原语、词条，以及页签标题、面板命令与回合摘要的辅助模块。 |

运行时与类型声明依赖都只能从 `react` 与 `node` 单向指向 `core`：共用的线协议形状集中在 `core/protocol.ts`，
`core` 与 `react` 的运行时与声明文件均不引用 `node`，可达的声明中也不得出现 Node 环境类型；
[隔离测试](test/isolation.test.mts)检查这几条约束。

### 宿主端口

引擎只经 [`AtelierHost`](src/node/host.ts) 碰宿主：

- **`fs`**：DSH `FileSystem` 中引擎实际使用的子集（`resolve`、`processPath`、
  可选的 `processPathFromHostPath`、`contains`、`stat`、`lstat`、`readBytes`、
  `streamText`、`listDir` 与带新鲜度守卫、返回写入后 `version` 的 `writeText`）。
  路径授权与宿主/进程路径映射由端口实现承担，写入策略带作用域，供宿主归属写入。
- **`subprocess`**：`resolveExecutable` 与 `spawn`。
  句柄的接入要求见[接入面板](README.zh.md#接入面板)。
  argv 白名单、环境清洗、截止时间与输出上限留在 `CommandRunner`。
- **`scopes`**：`get(id)` 把作用域身份解析成工作目录，`directories()` 列出仍在使用的目录，工作树移除据此拒绝删除。
- **`activity`（可选）**：代理活动事件流，包括写文件调用与结果（带目标路径）、改动记录与回合结束，以及作用域释放。
  刷新中心据此只刷新受影响的工作树，回合结束后只为纯 Jujutsu 工作区安排快照。
- **`turns`（可选）**：`head(scope, turn)` 读回合头指针，`summary(scope, seq)` 读回合改动汇总，供 `vcs.turn` 路由回答。
  汇总可带 `files`（按记录顺序的路径与增删行数）。
  `vcs.turn` 保留整轮合计，分组只返回原始下标和组内增删行数。
  `outside` 收录当前作用域和所有已列工作树之外的路径。
  归仓最多检查前 500 项，每项从所在目录向上最多查 64 层，遇到未列出的嵌套仓库就停止。
  每个 Git 工作树按查询时的索引和忽略规则批量执行 `git check-ignore -z --stdin`，
  命中项按原顺序归入 `ignored`，其余项按提交图汇总为 `graphs`。
  单棵树查询失败时记录警告，该树沿用原归仓结果。
- **`web`（可选）**：`fetch(url, init)` 读网页，`cacheDirectory` 是只属于本引擎的目录，用来跨次保存答案，
  不给时只存在内存里。 目前只有[作者头像](#取作者头像)用它；没有这个端口时面板不出现对应的选项。
- **`logger`（可选）**：引擎日志不带宿主前缀，前缀由宿主加。

### 浏览器接口

- **请求客户端。** `createApi(scope, { base, fetchImpl, EventSourceImpl, clientId })` 发出下文路由表的请求；
  非浏览器宿主（如编辑器 webview）可用消息通道实现 `fetch` 与 `EventSource`。
- **共享宿主无关组件。** 通用主题工具、提示、对话框、浮层菜单、行标记、
  布局与差异视图核心来自 `@miorin/workbench-ui`（`./theme`、`./tooltip`、`./primitives`、`./dialog`、`./menu`、
  `./marks`、`./layout`、`./diff`）；本包保留 VCS 暂存包装（`./react/diff`，由 `src/react/diff/FileDiff.ts`、
  `useDiffLineSelection.ts` 与 `staging.css` 组成），并按模块拆解了 `RepoAtelier`（`useRepositoryData`、
  `usePanelFocus`、`useTileController`、`useUntrackedDirectories`、`RepoDialogs`）、
  `ChangeTree`（`rowStaging`、`useTreeScrollAnchor`、`useChangeTreeNavigation`、`useFileComparison`、
  `FileCardBody`）与 `useRepoActions`（`actions/*`）。
- **原语。** `<AtelierProvider primitives={primitives}>`（或 `RepoAtelierProps.primitives`）通过 React Context
  向子树提供宿主的控件（含 `Tooltip`）、`HostIconName` 列出的宿主产品图标（搜索与「渲染」菜单的暂存层、左右对比、
  自动换行）、`languageForPath` 与 `useCodeHighlighter`，并同步透传给 `<WorkspaceRepositoriesProvider>`；
  `useAtelierPrimitives()`、`useHasHostTooltip()` 与 `useLanguageForPath()` 读取当前子树配置，
  省略参数时继承外层 Provider，传 `null` 退回本地实现（`Tooltip` 缺失时退回锚点原生 `title` 属性）。
  缺失的成员各自退回 `[data-vcs-fallback]` 的本地实现。
  宿主的 `Tooltip` 存在时，所有按钮、菜单触发器、徽章与行项统一走 `portal: true` 的宿主气
  泡并省略原生 `title` 避免双重提示（下拉菜单打开期间经 `disabled` 抑制触发器气泡）；
  差异行与全文改动标记等数千行级槽位改用 `useDelegatedTooltip` 单个委托的 `document.body` 气泡，
  避免每行分配 React 节点并逃逸 `.vcs-tree` 的 `container-type: inline-size` 裁剪。
  两条路径都只响应指针，见 [DESIGN.md](DESIGN.md#工具栏图标和提示)。 委托气泡只监听指针事件；
  宿主 `Tooltip` 在键盘聚焦时总会排一次显示且没有只悬停的开关，
  包装层因此把 `focusDelayMs` 固定为 `TOOLTIP_FOCUS_DELAY_NEVER_MS`（`2 ** 31 - 1`，浏览器计时器不回绕的最大值），
  失焦、点击、指针进入与卸载都会取消它；`PrimitiveTooltipProps` 不再接受 `focusDelayMs`。
- **主题。** 样式源码只写 `--atelier-*` token，且仅包含面板本体样式（不包含特定宿主的入口样式）。
  `atelierStyles(prefix)` 返回样式文本，把 token 前缀换成宿主的前缀；
  `<AtelierProvider tokenPrefix={prefix}>`（或 `RepoAtelierProps.tokenPrefix`）经 React Context 让内联
  SVG 颜色通过 `useTokenVar()` 解析到同一前缀（无状态 `tokenVar(name, prefix)` 仍可用于纯函数场景）。
  引用在使用处解析，原有回退值保留。
- **词条与分包。** `Translate` 是 `(key, params?) => string`；八语词条从 `./react/locales`（`DICTIONARIES`）
  或单语言 `./react/locales/<lang>` 导出（已移除 `./react` 上的 `DICTIONARIES`），宿主负责查找与回退。
  启动期仅需的 Provider、Hooks（含 `useAtelierPrimitives`、`useHasHostTooltip` 与 `Tooltip`，
  经轻量 `tooltip.ts` 导出而不再引入 `primitives.ts` 里的控件、图标与高亮 Hook）、
  页签标题与回合摘要存储（经轻量 `transport.ts` 直调 `/api/vcs.turn`；`formatCount`、
  `formatPlural`、`shortChangeId` 位于 `format-core.ts`，`workingCopyLabel` 位于 `state.ts`，
  `stashFailureFields` 位于 `transport.ts`）、阅读交接与面板命令单独从 `./react/shell` 导出，不依赖 `api.ts`、
  `format.ts`、`primitives.ts`、`stash.ts`、`worktrees.ts`、重型面板模块、CodeMirror、样式表或词条；
  `state.ts` 与 `handoff.ts` 的纯键校验、常量与类型收拢于零依赖 `state-schema.ts`。
  CodeMirror 适配器仅从 `./react/editor` 导出，由宿主经 `RepoAtelierProps.loadEditor`（例
  如 `() => import('@miorin/repo-atelier/react/editor').then(m => m.createEditor)` 或宿主分片加载器）与文件
  读取并行懒加载并按 loader 函数缓存；`./react` 不含任何对 CodeMirror 的静态或动态导入，
  省略 `loadEditor` 时若存在 `globalThis.__TEST_EDITOR__` 则同步使用，否则文本文件直接进入错误状态（不提供重试按钮）。
- **头部插槽、视图跳转与阅读态交接。** `RepoAtelierProps` 接受可选的 `headerLeading?: ReactNode`（仓库栏头部的主题位置，
  取代面板名称；传 `false` 时以仓库计数作为栏标题）、
  `repositoryActions?: (repository: RepositoryActionTarget) => ReactNode`
  （单仓库历史栏标题行右端、排版按钮左侧的 `.vcs-title-trailing` 容器，仅在
  `!allScope && !showingOperations && !showingGitView && !covered && repositories.status === 'ready' && repoInfo !== null`
  时调用并传入 `{ name: repoInfo.name, path: repoInfo.path }`）与 `viewJump?: ViewJump`（`{ direction: 'up-left' | 'down-right', label, title, onJump }`）；
省略时不产生额外 DOM。 `viewJump` 是排版菜单（`LayoutMenu`）最后的 `.vcs-view-jump` 菜单项，
以 `DiagonalArrowIcon` 画方向，`title` 作悬停提示；名称与短 SHA 不承担跳转。
`handoffReadingState(fromScopeId, toScopeId, { preserveTiled })` 在两个作用域之间交接阅读内容（仓库、
工作树、选中节点与它是否展开、历史范围、仓库列表筛选、文件树里打开的目录、diff 展开、
滚动锚点、全部仓库活动选择与可选平铺态），同时保留目标表面自身的布局几何（排版与仓库栏宽度、显示开关）；
来源未就绪时拒绝覆盖，目标未挂载时写入 `sessionStorage` 并排队挂起以便首页外提交自动续载，已挂载时同步刷新。

### 分发

DSH 插件把本包列为 `devDependencies`（本地联调用 `link:`），
由插件的 esbuild 构建分别内联进 `client.js` 与单一 Host 模块 `lib/repo-atelier.js`，
保持错误类与刷新中心单例。 其他宿主直接以运行时依赖导入 `dist/`。

### 不变量

1. **零 DSH 依赖。** `package.json`、`src/`、`test/` 与 `dist/` 不 import 任何 `@deepseek-ai/*`；
   改编代码在注释里标注上游包名与路径。
2. **安全边界在包内。** 路径包含、argv 白名单、环境清洗、超时与输出上限由包实现，端口只提供原语。
3. **线协议稳定。** 路由路径、查询与正文字段、状态码与错误码是包的公开协议，变更需单独设计。
4. **八语同步。** 词条维护 `en`、`zh`、`ja`、`de`、`es`、`fr`、`pt`、`ru` 八语键名与占位符一致。

## 引擎路由、安全与后端

### 注册与路由

`createAtelierRoutes(host, { signal })` 返回下表的全部路由，每条带路径、方法与处理函数；
宿主把它们注册在自己的认证栅栏内（DSH 插件经 `ctx.connection.fetch`，见 `plugins/dsh-repo-atelier/IMPLEMENTATION.md`）。
读取的请求 `signal` 与引擎生命周期 `signal` 组合，取消的请求保留 `AbortError`，不转为错误 JSON。
路由在读取返回前保留原始 `Request`，避免 Node 回收取消信号所依赖的弱引用，并在交付应答前再次检查取消状态。
写路由只接引擎生命周期的 `signal`，客户端离开时已开始的写操作继续执行。
`watch` 直接用原始请求维持订阅，`fetch` 在预检阶段随客户端离开取消。
请求里的 `scopeId` 是作用域身份，引擎经 `host.scopes.get` 解析成工作目录。

| 路由 | 查询参数 | 应答字段 |
| --- | --- | --- |
| `GET /api/vcs.repositories` | `scopeId` | `cwd`、`repositories[]`（`path`、`name`、`enclosing`、`vcs`、`availableVcs`、`capabilities`、`sources[]`、`worktrees[]` 含 `path`、`name`、`head`、Git 的 `branch`，以及 `primary?`、`locked?`、`inUse?`、`canRemove?`、`canForget?`）、`truncation`（`repository-limit`、`directory-limit` 或 `null`）、`worktreesTruncated`、`batchScope`、`batchConcurrency`、`configRevision`、`configError?`、`avatars`（宿主能否取作者头像） |
| `GET /api/vcs.repository-config` | `scopeId` | `revision`、`scanDirectories[]`、`repositories[]`（条目含 `path`、`available`）、`repositoryLimit`（1–1,000 的整数或 `"unlimited"`）、`batchScope`（`all`、`active` 或 `clean`）、`batchConcurrency`（1–6 的整数）、`error?` |
| `GET /api/vcs.repository-preview` | `scopeId`、`path`、`kind`（`directory` 或 `repository`） | `repositories[]`（相对 `path`、`name`、`vcs`、`availableVcs`）、`truncated` |
| `POST /api/vcs.repository-config` | JSON `{ scopeId, revision, scanDirectories, repositories, repositoryLimit?, batchConcurrency? }`（上限和并发数分别默认为 50 与 4，保留已存批量范围） | 同配置 GET |
| `POST /api/vcs.batch-scope` | JSON `{ scopeId, revision, batchScope }`（范围值为 `all`、`active` 或 `clean`；省略默认值时不写 `batchScope` 字段） | `{ batchScope, revision }` |
| `GET /api/vcs.repository-scan` | `scopeId` | `{ roots: [{path, vcs}], directories: [{path, count, roots}], truncated }`，纯文件系统发现，路径相对作用域目录；仅由设置中的扫描按钮触发 |
| `GET /api/vcs.overview` | `scopeId`、`repo?`（至多一个，须是已发现的仓库）、`fresh?`（`1` 强制重读 Git 状态） | NDJSON：先 `scope`（`cwd`、`repositories`），每个仓库读完一行 `repository`（`OverviewRepository`）或 `error`（`path`、`error.code`），最后 `done`；见[全景读取](#全景读取) |
| `GET /api/vcs.activity` | `scopeId`、`until?`（含该秒）、`limit?` | `ActivityAnswer`：`entries[]`、`next`、`failures[]`；见[全部仓库活动读取](#全部仓库活动读取) |
| `GET /api/vcs.status` | `scopeId`、`repo`、`worktree?`、`readOnly?`（`1` 跳过纯 Jujutsu 快照，共置始终跳过）、`fresh?`（`1` 强制重读 Git 状态） | `repo`、`vcs`、`capabilities`、`defaultNode`、`branch`、`workingCopy?`（共置带 `colocated: true`）、`groups`、`total`、`checkout?`（Git 的 `dirty`、`operation`）、`untrackedTotal`、`untrackedAdded`、`truncated`、`stageHistory` |
| `GET /api/vcs.watch` | `scopeId`、`repo?`、`worktree?`（可重复）、`client?` | SSE `ready` 与 `invalidate`（`domains[]`、`worktrees?`、`origin?`） |
| `GET /api/vcs.branches` | `scopeId`、`repo` | 快速切换用的 `branches[]`（`name`、`current`、`occupied`、`checkout`、`sha`、`upstream`）、`truncated`（`capabilities.branchSwitch`） |
| `GET /api/vcs.refs` | `scopeId`、`repo`、`kind=branch\|remote\|tag`，可选 `search`、`offset`，或 `name`、`base` | 本地 `entries[]`、`more`、`remotes[]`、`head`、`current`，按需返回 `comparison` |
| `POST /api/vcs.remote-tags` | JSON `{ scopeId, repo, remote }` | 用户选定远端的只读快照 `{ remote, tags: [{ name, oid }] }`，可取消 |
| `GET /api/vcs.remotes` | `scopeId`、`repo`，首次推送预览加 `publish=1` | 默认返回 `remotes[]`、`truncated`（`capabilities.tagOps` 或 `capabilities.branchOps`）。预览返回 `{ branch, remote }`（`capabilities.sync`） |
| `GET /api/vcs.untracked` | `scopeId`、`repo`、`worktree?`、`path`（`/` 结尾） | `path`、`entries[]`（`name`、`path`、`type`）、`truncated`（仅 `capabilities.untracked` 为真时可用） |
| `GET /api/vcs.diff` | `scopeId`、`repo`、`worktree?`、`scope`、`path`、`oldPath?`、`rev?` | `VcsFileDiff` |
| `GET /api/vcs.file` | `scopeId`、`repo`、`worktree?`、`scope`（`worktree`、`index`、`commit`、`stash`、`stash-untracked`）、`path`、`rev?` | `FileContent`，见[全文读取](#全文读取)（仅 `capabilities.contentRead` 为真时可用） |
| `GET /api/vcs.edit` | `scopeId`、`repo`、`path` | `EditableFile`：`path`、`text`（LF）、`lineEnding`（`lf` 或 `crlf`）、`version`，见[编辑工作区文件](#编辑工作区文件)（仅 `capabilities.fileEdit` 为真时可用） |
| `POST /api/vcs.edit` | JSON `{ scopeId, repo, path, text, lineEnding, version }` | `{ path, version }`（仅 `capabilities.fileEdit` 为真时可用） |
| `POST /api/vcs.files` | JSON `{ scopeId, repo, action, … }`，`action` 为 `create`、`move`、`delete` 或 `undo` | `FileAnswer`，见[整理工作区文件](#整理工作区文件)（仅 `capabilities.fileEdit` 为真时可用） |
| `GET /api/vcs.tree` | `scopeId`、`repo`、`worktree?`、`scope`（`worktree`、`commit`、`stash`）、`path`（空串为根，其余以 `/` 结尾）、`rev?` | `TreeListing`，见[目录读取与搜索](#目录读取与搜索)（仅 `capabilities.browse` 为真时可用） |
| `GET /api/vcs.tree-search` | `scopeId`、`repo`、`worktree?`、`scope`、`rev?`、`query`（1–200 个字符，不能只有空白） | `TreeSearchAnswer`（同上） |
| `GET /api/vcs.content-search` | `scopeId`、`repo`、`worktree?`、`scope`、`rev?`、`query` | `ContentSearchAnswer`：按文件分组的行，至多 500 行 |
| `GET /api/vcs.compare` | `scopeId`、`repo`、`worktree?`、`path`、`baseScope`、`baseRev?`、`scope`、`rev?`（两侧不能都是 `worktree`） | `VersionComparison`，见[两个版本之间的比较](#两个版本之间的比较)（同上） |
| `GET /api/vcs.log` | `scopeId`、`repo`、`worktree?`（可重复）、`ref`、`limit`、`skip` | `commits[]`、`truncated`、`nextSkip`；传入工作树时另有 `worktreeHeads[]`（`path`、`head`）；Git 首页另有 `stashes[]` 与 `stashesTruncated` |
| `GET /api/vcs.operations` | `scopeId`、`repo`、`worktree?` 与 `OperationQuery` | `OperationPage`，含日志记录、筛选范围、分页锚点与截断标记 |
| `GET /api/vcs.operation` | `scopeId`、`repo`、`worktree?` 与 `OperationView` | `OperationDetail`，含比较两端、原生差异或历史图节点 |
| `POST /api/vcs.recovery` | JSON `{ scopeId, repo, selected: [repo], ...RecoveryQuery, fingerprint? }` | 省略指纹时预演并返回 `RecoveryImpact`，带指纹时执行并返回 `RecoveryResult` |
| `GET /api/vcs.commit` | `scopeId`、`repo`、`worktree?`、`sha` | `commit`（`CommitDetail`，不含 patch；`refs` 含 `current`、分离 `head` 及 `remote`/`branch` 标注）、`truncated` |
| `GET /api/vcs.avatar` | `scopeId`、`repo`、`sha`（完整提交号） | `{ image }`，图片的 data URL 或 `null`，见[取作者头像](#取作者头像) |
| `GET /api/vcs.stash` | `scopeId`、`repo`、`sha` | `{ stash: StashDetail, truncated }`（仅 `capabilities.stashOps` 为真时可用） |
| `GET /api/vcs.stash-check` | `scopeId`、`repo`、`sha`、`mode`（`apply` 或 `branch`）、`index`（`0` 或 `1`） | `StashCheck`（同上） |
| `GET /api/vcs.turn` | `scopeId`、`turn`、`seq?` | `turn`、`head`（`TurnHead \| null`）、`changed`、`added`、`deleted`、`graphs?`（`{ path, name, files }[]`）、`ignored?`、`outside?`（`{ files, added, deleted }`，`files` 是记录列表中的下标） |
| `POST /api/vcs.fetch` | JSON `{ scopeId, repo, mode: 'auto' \| 'manual', remote? }` | `{ outcome: 'fetched' \| 'skipped', remote?, remotes?, nextEligibleAt? }`，时间为 Unix 毫秒 |
| `POST /api/vcs.sync` | JSON 请求体 `{ scopeId, repo, mode?: 'sync' \| 'pull' \| 'pull-rebase' \| 'push', publish?: { branch, remote } }` | `upstream`、`pulled`、`pushed`、`rebased?`、`published?`（仅 `capabilities.sync` 为真时可用） |
| `POST /api/vcs.switch` | JSON `{ scopeId, repo, branch, expectedTip? }` | `{ branch }`（`capabilities.branchSwitch`） |
| `GET /api/vcs.change` | `scopeId`、`repo`、单个 `selected`、完整提交 `head`、可选完整提交 `target`，修改描述时带 `action=describe` | `ChangeImpact`，指定目标时为 `ChangeTargetImpact` |
| `POST /api/vcs.change` | JSON `{ scopeId, repo, selected: [repo], head, workspace, action: 'new' \| 'describe' \| 'edit' \| 'merge', ... }` | `NewChangeResult`，指定目标时为 `ChangeTargetResult` |
| `GET /api/vcs.snapshot` | `scopeId`、`repo`、单个 `selected`、完整提交 `head` | `SnapshotImpact { workspace, head, changeId, fingerprint }` |
| `POST /api/vcs.snapshot` | JSON `{ scopeId, repo, selected: [repo], head, workspace, fingerprint }` | `SnapshotResult { workspace, head, changeId, changed }` |
| `GET /api/vcs.name` | `scopeId`、`repo`、可重复的 `selected`、完整提交 `target`、`action`、可选 `name` | `NameImpact`，含严格祖先候选、原落点、影响、拒绝原因和指纹 |
| `POST /api/vcs.name` | JSON `{ scopeId, repo, selected, target, action: 'bookmark' \| 'advance' \| 'tag', name, head, workspace, fingerprint }` | `NameResult`，返回名称、目标与实际工作副本 |
| `GET /api/vcs.revision` | `scopeId`、`repo`、单个 `selected` 和 `RevisionQuery` | `RevisionImpact`，含工作区、版本、影响范围、拒绝原因与确认指纹 |
| `POST /api/vcs.revision` | JSON `{ scopeId, repo, selected: [repo], ...RevisionWrite }` | `RevisionResult`，含实际工作位置、定位目标、拆分子提交和冲突提交列表 |
| `POST /api/vcs.worktree` | JSON `{ scopeId, repo, action: 'create', path, mode?, name?, revision?, source? }` 或 `{ scopeId, repo, action: 'remove' \| 'forget', worktree, expectedName?, expectedBranch?, expectedHead? }` | `{ path }`（分别由 `capabilities.worktreeCreate`、`worktreeRemove`、`worktreeForget` 控制） |
| `POST /api/vcs.branch` | JSON `{ scopeId, repo, action, branch, ... }`，按下文分支动作补字段 | `{ branch, ... }`，按动作返回旧名、接收分支、上游或执行结果（`capabilities.branchOps`） |
| `POST /api/vcs.tag` | JSON `{ scopeId, repo, action, tag, expectedTip, remote?, name?, sha?, resign? }` | `{ tag, oid?, remote?, pushed? }`（`capabilities.tagOps`） |
| `POST /api/vcs.commit-op` | JSON `{ scopeId, repo, action, sha, source?, name?, message?, tagType?, mode?, checkout?, expected? }` | `tag` → `{ tag, sha, oid }`、`branch` → `{ branch, sha, checkedOut?: true }`、`checkout` → `{ sha }`、`cherry-pick` / `revert` / `drop` / `rebase` → `{ sha, current }`、`merge` → `{ sha, current, result }`、`reset` → `{ sha, current, mode }`（`capabilities.commitOps`） |
| `POST /api/vcs.stash` | JSON 请求体含 `scopeId`、`repo`、`action`；`push` 带 `message?`、`untracked`，`apply` 带 `sha`、`index`、`drop`，`branch` 带 `sha`、`name`，`drop` 带 `sha` | 均返回 `{ sha, selector }`；`apply` 另带 `dropped`，`branch` 另带 `branch`（仅 `capabilities.stashOps` 为真时可用） |
| `POST /api/vcs.stage` | JSON 请求体 `{ scopeId, repo, scope, path, oldPath?, fingerprint?, lines? }`，或目录与分组的 `{ scopeId, repo, scope, files }` | `{ scope, path, fileCount? }`（仅 `capabilities.stageOps` 为真时可用） |
| `POST /api/vcs.stage-history` | JSON 请求体 `{ scopeId, repo, action: 'undo' \| 'redo', id }` | `{ action, stageHistory }`（仅 `capabilities.stageOps` 为真时可用） |

### 临时 Git 只读请求

[临时查看 Git](DESIGN.md#临时查看-git) 复用上述 `/api/vcs.*` 路由。
`GET` 带 `view=git-readonly`、`scopeId` 和 `repo`（已获准的 Jujutsu 入口绝对路径）。
可选的 `worktree` 指定一棵关联树的绝对路径，缺省使用入口树。
每个字段只能给一次。[分派器](src/node/git/view.ts)只接受下表中的读取。
未支持的操作和在 URL 或 JSON 中带 `view` 或 `viewKey` 的写入返回 `403 forbidden`，
未知或重复的查询字段返回 `400 bad-request`。
普通 `status` 的 `readOnly=1` 只控制快照，`operation` 原有的 `view` 仍选择操作详情的比较侧。

| 路由后缀 | 其他查询字段 | 临时页的读取范围 |
| --- | --- | --- |
| `status` | `probe=1` 或普通状态查询（可带 `readOnly=1`） | 探测只返回 `{ repo, viewKey }`。完整状态带 `vcs: 'git'`、`GIT_VIEW_CAPABILITIES`、分组、`fileVersions` 和 `gitUpdate`，省略 `stageHistory` |
| `watch` | `client?` | 单树 SSE，`ready` 带 `manual: true` 时提示手动刷新 |
| `log` | `ref?`、`limit?`、`skip?`、`historyVersion?` | `all`（默认）取本地历史，`HEAD` 只从所选检出开始。返回 `historyVersion` 和仅含所选树的 `worktreeHeads`，无贮藏 |
| `refs` | `kind=branch` 或 `tag`，可给 `search`、`offset` 或精确 `name` | 本地分支和提交标签，不含上游或其他工作树路径 |
| `commit` | `sha` | 本地历史可达的完整提交 ID |
| `diff` | `scope`、`path`、`oldPath?`、`fileVersion?`、`rev?` | `staged`、`unstaged`、`untracked` 或 `commit`。可带 `indexOid`，无 `lineStaging` 或 `fingerprint` |
| `file` | `scope`、`path`、`fileVersion?`、`rev?` | `index`、`worktree` 或 `commit` |
| `untracked` | `path?` | 展开未跟踪目录 |
| `tree`、`tree-search`、`content-search` | `scope`、`rev?`，列目录用 `path?`，搜索用 `query` | `worktree` 或 `commit`。排除仓库元数据，工作树不开放忽略项和子模块内部 |

**身份。** 每次请求重新核实作用域、仓库配置和入口目录的标记。
纯 Git 仓库请求临时视图时返回 `403 forbidden`。[登记检查](src/node/git/view-identity.ts)逐个固定当前操作头，
用 `--ignore-working-copy --at-op=<id>` 读取 Jujutsu 工作区登记，全部一致后才访问关联树。
核对两端的 Jujutsu 公共存储、`store/git_target`、Git 公共目录、工作树登记和独立 Git 目录的回指。
`viewKey` 绑定作用域、配置修订、入口、目标、登记和目录身份。
成功的 JSON 应答都带此值，后续请求和订阅可传回核对。
数据读取结束后或订阅就绪前再次核实，身份不符返回 `400 not-a-repo`。
客户端切换时另行作废旧请求，即使回到同一目标也不复用迟到结果。

**历史。** [历史读取](src/node/git/view-history.ts)先固定所选 `HEAD`、本地分支和剥离到提交的本地标签，
再将起点交给 `git log --stdin`，从同一份引用重建提交标记。
续页带回首页的 `historyVersion`，遇 `409 ref-stale` 重读首页。
仅 `scope=commit` 接受且要求 `rev`。
按 ID 读取提交、文件或搜索前重新检查本地可达性，越界返回 `404 not-found`。

**工作区。** [文件读取](src/node/git/view-files.ts)在读取前后核对 `indexVersion`，工作区应答返回该值。
版本取所选树的 `HEAD` 和私有索引文件的设备号、inode、模式、大小及纳秒级 `ctime`、`mtime` 的摘要。
从状态展开两段差异时均传回 `indexVersion`。
涉及磁盘的差异或文件另核对路径和文件元数据，已有 `fileVersions[path]` 时作为 `fileVersion` 传回。
失配返回 `409 stale-diff`，一起重查状态与两段差异。
从已暂存卡片打开原文时使用 `scope=index`，单独记录行号，不挂载工作树的文件查找器。
临时请求不与普通 Git 共享在途状态读取、文件正文、目录或差异缓存。

**更新提示。** 会话与全局作用域均按当前仓库的共置入口树检查。
预览关联树时返回 `gitUpdate: 'unavailable'`。
索引锁、进行中的操作、未合并和实际暂存分别对应 `locked`、`operation`、`conflict`、`staged`。
其余检查复用 `checkSnapshot`，受阻或无法核实返回 `blocked` 或 `unknown`。
只有 `ready` 附带 `updateHead`，不下发确认指纹。
回到 Jujutsu 后按[快照协议](#命令隔离与后端能力)重新发起 `GET /api/vcs.snapshot`，
确认后才发 `POST`，两次均不带临时标记。
确认期间保留临时订阅，执行前仍在锁内复查。

**本地命令。** [临时执行器](src/node/git/view-runner.ts)要求 Git 支持 `--no-lazy-fetch`，
禁用传输、替换对象、外部差异、文本转换、文件监视助手和子模块递归。
需要转换工作文件时，按生效配置为本次命令屏蔽 `clean`、`smudge` 和 `process` 过滤器，不修改用户配置。
无法安全覆盖时停止相关读取。配置探测与命令执行分属两个进程，外部程序仍可能在两者之间更改配置。

### 自动刷新订阅

- `vcs.watch` 使用同源 SSE。页签与文档可见时建立连接，隐藏或切换范围时关闭连接。
  Host 的观察流持有原始读取请求直到关闭，使 Node 的请求取消链在垃圾回收后仍有效。
  `ready` 后客户端补查，以覆盖隐藏期间和连接建立前的变化。
  自动刷新期间保留上次成功数据。
- `invalidate` 携带 `working`、`history` 或 `repositories`。
  客户端防抖合并域。同一域只运行一次读取，期间到达的通知合成一次待处理刷新。
  仓库列表刷新后，同一路径的后端变化会重置阅读状态与 diff 缓存，并以新的后端范围和仓库标识重开订阅。
  写入或对话期间暂缓读取。面板写入带 `X-VCS-Client`，若事件的 `origin` 匹配该面板，它使用操作完成后的显式刷新。
  有改动的 Agent 回合结束后，匹配的订阅另收到 `activity`，只刷新跨仓库历史，不改变订阅的仓库或工作树。
  `WatchHub` 按规范化 `cwd` 相等或包含关系匹配在线观察流，
  使 `ws:<workspaceId>` 与同工作区兄弟会话流同时收到活动与配置变更失效通知；
  `scope-disposed` 仍只关闭被销毁会话自身的流。
- 普通 Git 用独立的工作树监听与元数据监听。
  后者覆盖每棵工作树的 `HEAD`、index 和公共引用存储，动态监听当前分支与上游引用，并过滤锁文件与 Watchman cookie。
  公共目录的 `refs/stash` 与 `logs/refs/stash` 变化使 `history` 失效；丢弃非顶端的贮藏可能只更新引用日志。
  macOS 和 Windows 优先用原生递归监听，其他平台按目录数量设限。
  超出监听范围的变更可通过会话事件、重新激活或手动刷新发现。
- 多选 Git 工作树时，文件和私有索引通知可用 `worktrees` 指明本次 `working` 变化涉及的已选路径子集。
  Host 与面板分别合并同批路径。来源不明、路径超出订阅或缺少范围的 `working` 通知使整批覆盖全部已选树。
- 普通 Git 状态读取由 Host 按工作树根单飞。
  写入或工作树变更会使在途读取失效，后续请求等待一次新的共享读取。
  手动刷新用 `fresh=1` 对详情和全景中的每棵 Git 工作树直接重新读取，并使相应的旧在途读取失效。
- 临时 Git 页同时监听所选树的工作文件、`HEAD`、索引和 `index.lock`、公共引用及 Jujutsu 操作头。
  失效通知不按 `client` 过滤。收到 `repositories` 时重新核实目标，失效即关闭旧流。
- Jujutsu 监听 `op_heads/heads`，以操作头标识避免重复通知。
  自动状态请求带 `readOnly=1`，比较按不可变提交 ID 读取。
  有变更的回合结束或迟订阅时，Host 复查后端与目标树归属，按回合和树去重。
  实际根目录有 Git 标记时直接向选中该树的面板发送 `working`，无需操作头变化。
  已识别为共置树的订阅即使丢失 Git 标记也不启动快照，临时页已处理的回合不在重新订阅后补写。
  纯工作区走原快照路径。

### 远端抓取的调度

- 客户端只为当前 Git 仓库保留定时检查。
  页签、文档、窗口焦点、联网状态与仓库写入共同决定是否启动请求；仓库栏和平铺每次进入只取一次可见仓库样本。
  抓取成功后按目标仓库增量更新状态、历史和全景，不走手动本地刷新的重置路径。
- Host 按规范化的 Git 公共目录与远端保存成功时间和失败退避，不持久化。
  成功后三分钟内跳过，失败后依次等待 5、15、30 分钟。
  自动抓取最多全局两个在途，不排后台队列。
  同一 Git 存储的写入与抓取串行；已在等待的显式写入优先于新的自动抓取。
  手动抓取不受新鲜度与退避限制，可复用同目标的在途成功抓取；未指定 `remote` 且分支没有可用上游时，
  手动抓取依次抓取全部已配置的可用远端（没有配置远端时返回 `409 no-remote`）。
- 自动模式允许 HTTPS 或 SSH，不调用 Git 凭据助手，也不使用自定义 SSH 命令或配置；需要这些配置的远端可手动抓取。
  抓取只接受将 `refs/heads/` 映射到所选远端跟踪分支的 refspec，保留单分支与排除项，
  不导入标签、不清理引用、不递归子模块。
  同步按实时抓取后的差距决定下一步。`mode` 支持默认 `sync`、`pull`（仅快进）、
  `pull-rebase`（分叉时执行 `git rebase @{upstream}` 并在冲突时中止）和 `push`（直接推送到已配置的上游，
  首次推送须确认）。
  只有使用标准通配 refspec 的同步或拉取抓取给该远端续期，单分支拉取不续期。
- **首次推送**。`vcs.remotes?publish=1` 通过 `previewPublish` 只读本地配置。
  当前分支须有提交且未配置上游，即 `branch.<name>.remote` 和 `branch.<name>.merge` 都未设置。
  `pushTarget` 按 `branch.<name>.pushRemote`、`remote.pushDefault`、`checkout.defaultRemote` 的顺序取首个已设置的值。
  空值、带多余空白的值或不可用的目标均不回退。三者都缺省时只接受唯一可用的远端。
  成功返回 `PublishTarget`，包含本地分支短名 `branch` 和配置名 `remote`。
  `vcs.sync` 的 `mode: 'push'` 首次推送须带预览所得的 `publish`。
  锁内重新选择，拒绝目标变化、未确认或上游状态不符的请求。
  匹配后按 `refs/heads/<branch>:refs/heads/<branch>` 和 `--set-upstream` 推送。
  确认绑定的是远端名，无法识别同名配置背后的 URL 变化。
  其他模式传入 `publish` 或值格式错误均返回 `400 bad-request`。
- 自动请求在成为在途抓取之前可取消。获准启动后取 Host 生命周期，供同一仓库其他观察者复用。
  `FETCH_HEAD` 的修改时间仍只用于显示最近一次抓取的迹象，不参与调度。

### 输入校验与路径边界

客户端只传作用域标识与候选路径，不能凭请求参数让服务端读取任意目录或注入命令选项。

- **作用域与仓库范围**。宿主把 `scopeId` 解析为已获授权的 `cwd`，可来自活跃会话或已注册的工作区。
  列表由 `discoverRepositories` 枚举，单仓路由直接校验所传 `repo`，无需枚举目录。
  两者按[工作区配置](DESIGN.md#仓库发现与工作区配置)与默认规则确定范围。
  默认向上最多查 64 层，直属扫描跳过 `.git`、`.jj` 和 `node_modules`。
  候选目录经 `ctx.fs.resolve` 规范化，并保持在对应扫描目录内。
  标记用 `lstat` 检测，兼容 linked worktree 和 submodule 的 `.git` 文件；`.jj` 优先于 `.git`。
  共置仓库的 `vcs` 固定为 `jujutsu`。列表的 `sources` 保留 `default`、`directory` 和 `repository` 来源，
  后两种含配置中的相对 `path`；`availableVcs` 按标记优先级列出实际存在的后端。
  读取仓库文件另用 `containPath` 校验实际路径。
- **发现配置读写**：配置文件限为作用域目录内的常规 UTF-8 JSON 文件，Host 拒绝配置文件路径别名。
  读取限量并核对文件版本，`revision` 隐藏实际文件版本。
  保存后端使用 `ctx.fs.writeText` 的版本或创建前置条件原子写入，避免覆盖过期编辑；路径失效的已保存条目可保留或移除。
  未知字段（含旧 `backends` 与 `migrate`）返回 `repository-config-invalid`。
  `batchScope` 只接受 `all`、`active` 或 `clean`，省略为 `all`；`batchConcurrency` 只接受 1–6 的整数，
  省略为 `4`，默认值不写入文件，由 `runBatchSync` / `runBatchFetch` 作为客户端工作池并发度使用；
  `POST /api/vcs.batch-scope` 在版本匹配时只写 `batchScope` 一项并保留其余规则（含 `batchConcurrency`），
  默认值不写入文件，保存后同样失效仓库发现的合并读取并通知同工作区的观察流。
  `repository-config-invalid`、`repository-config-conflict`、
  `repository-config-write-failed` 和 `repository-path-unavailable` 分别表示无效、冲突、保存失败和路径不可用。
- **仓库分组与工作树白名单**：`groupRepositories` 以 8 路并发探测各发现根的后端能力与工作树（`mapLimited`），
  再按原始 `roots` 顺序归组，将验证为同一存储的工作树归组并以首个已授权工作树为入口（`repo`）；
  无法验证归属的独立发现根不合并。
  并发请求（`repositories`、`overview`、
  `activity` 与 `turn`）经 `discoveryFlight`（`ReadFlight`）按规范化工作目录合并同一次 `findRepositories` 扫描，
  保存仓库配置与工作树生命周期写入后立即失效。
  Git 从 `git worktree list --porcelain -z` 读取目录，略过 bare、prunable 和不在线的树，
  并用 `git rev-parse --path-format=absolute --show-toplevel --git-common-dir` 核对工作树根和共享目
  录。 Jujutsu 从 `jj workspace list` 的 JSON 模板读取名称、登记路径和工作副本提交。
  实时目录必须指向同一个规范化的 `.jj/repo` 存储（链接文件以 `.jj` 为相对基准）， 且其
  `current_workspace` 名称须匹配登记项。
  该模板能力从 jj 0.47 提供；旧版本或没有登记路径的工作区保留独立发现的入口视图，生命周期操作要求有当前登记路径。
  状态与详情读取的 `worktree` 只接收一个目标，历史读取可接收多个无重复的绝对路径；每次根据 `repo` 重新校验。
  Git 工作区文件路径约束使用所选树的根。
  生命周期以外的写请求仍以仓库入口为目标，带 `worktree` 参数会被拒绝。
- **工作树生命周期**：移除和解除关联按当前仓库的实时工作树清单校验确切目标；主目录及活动会话使用的目录受保护。
  新建使用相对于入口的目标路径或允许范围内的绝对路径；目标必须尚未存在，且处于作用域目录内或是入口的直接同级目录。
  Git 用 `worktree add/remove`，禁止强制移除；Jujutsu 用 `workspace add/forget/remove`，按已安装后端的能力开放。
  删除前检查可能丢失的文件或提交；JJ 从现有快照只读核对文件路径，再由原生命令保存已跟踪文件的本地修改。
  使用稀疏检出的 JJ 工作区可解除关联，面板保留其磁盘文件。
  共置源的 `add` 和 `remove` 先检查依赖并核对快照。
  `forget` 使用 `--ignore-working-copy`，仍核对源检出。
  对目标另查登记、当前操作、工作树自己的索引与锁、私有引用和保留文件。
  命令前复查两侧，执行后核对源与目标登记及磁盘结果。
  同一共享存储下的面板写入共用锁。
  生命周期写入使工作区、历史与仓库发现结果失效。
- **路径与修订号净化**：`validateRelPath` 拒绝绝对路径、反斜杠、空段、`.`、`..`、`-` 前缀与控制字符，
  Git 侧再包 `:(literal)` pathspec，Jujutsu 侧用 `file:"..."` fileset。
  提交 ID 先做 7–64 位十六进制校验；Git 再经 `rev-parse --verify <sha>^{commit}` 解析，
  Jujutsu 仅接受 `@` 或十六进制 ID。
- **引用读取**。`vcs.refs` 在三种命名空间内按全名排序，短名做不区分大小写的子串搜索，按匹配项偏移量每次返回至多 100 条。
  `name` 精确匹配短名，不能与非空搜索或非零偏移量同用。
  每项含 `kind`、`name`、`ref`、原始对象 ID `oid` 和最终提交 `sha`。
  本地分支另带 `current`、检出路径 `checkout` 和 `upstream`，远程跟踪分支带 `remote` 与 `branch`。
  本地分支精查可给出另一分支的全名 `base`，返回 `comparison: { ref, oid, unique }`，
  其中 `unique` 是 `base..branch` 的提交数。
  标签最终指向非提交时 `sha` 为 `null`。
  精查标签另含 `detail`，列出类型、直接目标及其类型、打标签的人、毫秒时间和完整说明。
  `vcs.remote-tags` 复用写请求的同源 JSON 校验，按所选配置名执行 `ls-remote --tags --refs --symref`，不占写锁。
  快照只有原始对象 ID，读取失败、截断或发现符号别名都不能据此断言远端缺少某个标签。
- **写请求栅栏**。`vcs.fetch`、`vcs.sync`、`vcs.switch`、`vcs.branch`、`vcs.tag`、
  `vcs.commit-op`、`vcs.change`、`vcs.snapshot`、`vcs.name`、`vcs.revision`、`vcs.recovery`、`vcs.worktree`、
  `vcs.stash`、`vcs.stage`、`vcs.stage-history` 与 `vcs.edit` 的写入只接受 `POST`，
  `content-type` 必须是 `application/json`（跨站页面不经 CORS 预检发不出），
  `Sec-Fetch-Site` 存在且不是 `same-origin` / `none` 时返回 `403 forbidden`；
  请求体中的 `scopeId` 与 `repo` 再走与读取相同的作用域与仓库白名单。
  切换的 `branch` 与分支操作的 `branch`、`name`、`local` 必须是字符串：拒绝空串、
  超过 255 字符、空白或控制字符、`-` 前缀。
  `node/ref-requests.js` 按动作提取所需字段，布尔选择只接受布尔值。
  引用名经 Git 校验，远端由仓库配置选择。`expectedTip` 是确认时所见的完整对象 ID。
  切换和旧分支动作支持传入该值，两种删除和下述四种管理动作必须提供。
- **分支动作**。`rename` 用 `name` 指定新名，返回旧名 `from` 和新名 `branch`。
  `delete` 还要带 `base: { ref, oid }`。只有 `force: true` 才可删除未完全合入指定主线的分支。
  `push` 按上游推送，面板同时传 `expectedUpstream` 固定显示的目标，返回 `upstream` 和 `pushed`。
  `rebase` 返回 `current`。`checkout-remote` 用 `local` 指定本地名，
  只在 `fastForward: true` 时要求 `localTip` 与 `localCurrent`，返回 `local` 及可选 `result`、`switched`。
  `delete-remote` 除 `branch`（如 `origin/topic`）外还要带 `remote`。
  本地跟踪引用与远端分支都须匹配 `expectedTip`。
- **合并选择**。`vcs.branch` 的 `merge`、`merge-remote`、`pull-remote` 和 `vcs.commit-op` 的 `merge` 共用 `strategy`。
  四个选项为 `default`（缺省）、`ff-only`、`no-ff`、`squash`。
  只在 `no-ff` 勾选提交前暂停时发送 `no-ff-pause`，其他值返回 `400 bad-request`。
  成功返回 `current` 与 `result`（`fast-forward`、`merged`、`up-to-date`、`squashed` 或 `merge-pending`）。
  指定拉取成功另带 `fetched`（实际抓取的完整提交 ID）。
  若抓取成功后合入失败，保留原错误码与诊断字段，增加 `error.fetched`，无法核对抓取输出时取 `null`。
  抓取本身失败没有此字段。`merge-blocked` 能确定原因时带 `error.mergeReason`，
  区分 `conflict`（预演发现或已中止的冲突）、`ff-only`（分叉无法快进）和 `verify-signatures`（压缩须验证签名）。
  无法确认时保留通用提示。
- **分支管理**。
  `push-to` 指定 `remote`、`destination`、`setUpstream`，`set-upstream` 指定跟踪分支 `upstream` 或用 `null` 取消。
  两者均要带 `expectedUpstream`（原名称或 `null`）。单次推送不改变上游时返回原上游，
  推送成功但修改上游失败返回 HTTP 200 和 `{ branch, pushed, result: 'upstream-failed' }`。
  独立设置失败才返回错误。`create-local` 与 `fast-forward` 用 `branch` 指定远程跟踪分支，`local` 指定本地名。
  前者要求 `track`、`checkout`，返回 `upstream` 与 `switched`。
  后者要求 `localTip`，返回 `fast-forward` 或 `up-to-date`。
- **标签动作**。`vcs.tag` 一律要求 `expectedTip`。
  `delete`、`rename`、`move`、`push` 对照本地原始对象，`fetch` 与 `delete-remote` 对照远端原始对象。
  后三种联网动作还要求 `remote`。改名用 `name`，移动用完整提交 `sha`，修改已签名标签须有 `resign: true`。
  改名、移动和取回返回 `oid`，联网动作返回 `remote`，推送另带 `pushed`。
  创建使用 `vcs.commit-op` 的 `tag`，`tagType` 为 `lightweight`、`annotated` 或 `signed`。
  省略时由说明是否为空区分轻量和附注。轻量标签不能带说明。
  签名使用 Git 配置，请求不能传入私钥、密钥选择或口令。
- **提交来源**。从引用派生的提交操作与新工作树请求附带 `source: { ref, oid }`，
  在写锁内同时核对全名、原始对象和解析出的完整提交。
  即使附注重建后提交未变，也会拒绝旧请求。
  新工作树的 `revision` 必须匹配该提交，选择现有分支时不用 `source`。
  `vcs.commit-op` 的 `action` 必须是 `tag`、`branch`、`checkout`、`cherry-pick`、
  `revert`、`drop`、`merge`、`rebase` 或 `reset`。
  `tag`、`branch` 和 `checkout` 接受 7–64 位十六进制的 `sha`。
  其余动作的 `sha` 必须是提交对象本身的完整 ID。
  `tag` / `branch` 的 `name` 复用引用名校验；`branch` 的可选 `checkout` 必须是布尔值；
  `tag` 的 `message` 是长度不超过 4,000 的字符串；`reset` 的 `mode` 必须是 `soft`、`mixed` 或 `hard`。
  贮藏的 `sha`（diff 中为 `rev`）必须是完整的 40 或 64 位十六进制，且命中当次 `stash list`；
  存放的可选说明至多 1,000 字符，不含换行或 NUL，写入选项必须是布尔值。
  从贮藏创建分支时先检查工作区，再用 `check-ref-format --branch` 校验新名并确认未占用；拒绝 Git 展开的检出简写。
  同一共享存储同时只允许一次面板写操作，第二次返回 `409 busy`。
- **历史写入的确认值**。
  `vcs.commit-op` 的 `cherry-pick`、`revert`、`drop`、`merge`、`rebase`、`reset` 和 `vcs.branch` 的 `merge`、
  `rebase`、`merge-remote`、`pull-remote` 都需要 `expected: { worktree, ref, head }`。
  `worktree` 是确认时的工作树根路径，只用于比对。
  `ref` 是本地分支全名（如 `refs/heads/main`），`head` 是该分支原来的完整提交 ID。
  完整 ID 为 40 或 64 位十六进制。缺少必填字段或格式不符返回 `400 bad-request`。
  写锁内由 `requireExpectedCheckout` 比对根路径、`symbolic-ref -q HEAD` 和当前提交，分支与提交任一变化都会拒绝。
  提交菜单还要求解析出的提交与请求的 `sha` 完全相同。
  分支菜单按已校验的命名引用操作。
  `pull-remote` 在抓取之前及合并之前各核对一次接收方，只合入本次抓取返回的提交。

失败统一返回 `{ error: { code, message } }`，不携带宿主绝对路径、原始命令或堆栈。
`stash-blocked` 的 `error` 另带与预检相同的 `reason`、`paths`、`pathsTruncated`；
`stash-conflict` 另带 `paths` 与 `pathsTruncated`。

| `code` | HTTP | 触发情形 |
| --- | --- | --- |
| `bad-request` / `not-a-repo` | 400 | 参数非法、仓库不在当前作用域的发现范围内，或所选工作树不属于该来源仓库 |
| `not-found` | 404 | 目标文件或提交不存在 |
| `no-session` / `no-cwd` | 409 | 作用域不存在或无工作目录 |
| `output-too-large` | 413 | 子进程输出超出字节上限（`lossy`） |
| `vcs-missing` / `timeout` | 503 | 宿主缺少 `git`/`jj` 可执行文件，或命令超时 |
| `git-capacity` | 503 | Git 命令队列已满或所有作业名额均无法确认退出 |
| `internal` | 500 | 未预期的后端失败 |
| `forbidden` | 403 | 浏览器声明为跨站的写请求，或非生命周期写请求携带 `worktree` 参数 |
| `busy` | 409 | 同一仓库已有写操作在进行 |
| `no-upstream` | 409 | 分离头指针、分支没有上游，或上游在远程上不存在 |
| `no-remote` / `multiple-remotes` | 409 | 没有可用远端，或首次推送有多个可选远端但未指定默认目标 |
| `publish-stale` | 409 | 首次推送缺少确认、分支或远端名与确认不符，或已有完整或部分上游配置时仍请求首次推送 |
| `diverged` | 409 | 分支与上游各有新提交 |
| `pull-blocked` | 409 | 快进被拒绝（通常是本地改动会被覆盖） |
| `remote-failed` | 502 | 抓取或推送失败：远程不可达、凭据或远程钩子拒绝、与其他推送者竞争 |
| `switch-blocked` | 409 | 切换将覆盖本地改动、未跟踪或忽略文件，或分支已在别的工作树检出 |
| `switch-failed` | 409 | 切换命令因其他原因失败 |
| `worktree-path-invalid` / `worktree-revision-invalid` | 400 | 新建目录越界或路径不可用，或者起点无法解析为单个提交 |
| `worktree-exists` / `worktree-protected` / `worktree-in-use` / `worktree-locked` | 409 | 目录或登记已存在、目录受保护、会话正在使用或工作树已锁定 |
| `worktree-dirty` / `worktree-unreferenced` / `worktree-stale` | 409 | 工作树含不能安全保留的状态或文件、分离 `HEAD` 上有未保全的提交，或目标自确认后已变化 |
| `worktree-trash` | 409 | 将删除的元数据中有仍受保护的副本。`error.paths` 列出首批至多五个原始相对路径，无法安全核实时为空数组 |
| `worktree-unsupported` / `worktree-failed` / `worktree-partial` | 409 | 后端能力不足、操作未完成，或仅部分变更已发生 |
| `branch-invalid` | 400 | 重命名的新名字不是有效分支名 |
| `branch-exists` | 409 | 重命名的新名字已存在，或未开启快进时远程分支检出的本地名已存在 |
| `branch-not-fast-forward` | 409 | 远程分支检出开启快进时，现有本地分支无法快进到该远程分支（领先、分叉或无共同祖先） |
| `branch-unmerged` | 409 | 待删除分支尚未完全合入所选主线，且未确认强制删除 |
| `ref-stale` | 409 | 引用已移动、消失或与所确认的来源、接收分支、上游不符 |
| `remote-unsafe` | 409 | 无法唯一确定推送目标，远端公布了符号引用或配置可能更新其他引用 |
| `upstream-failed` | 409 | 独立配置上游失败 |
| `branch-in-use` | 409 | 目标分支已在另一个工作树检出，或试图删除当前分支 |
| `merge-blocked` | 409 | 合并有冲突、本地改动、未完成的合并，或预检无法确认合并安全。发现会覆盖未跟踪或忽略的内容时，`error.path` 为首个阻挡路径，相对于工作树根目录 |
| `rebase-blocked` | 409 | 变基被冲突、本地改动或未完成的变基阻止；自己发起的变基会中止，已存在的变基不被触碰 |
| `branch-failed` | 409 | 分支命令因其他原因失败 |
| `tag-missing` | 404 | 标签不存在或已删除 |
| `remote-missing` | 409 | 标签推送目标或已配置的首次推送目标不可用 |
| `remote-branch-missing` | 409 | 找不到远端或本地跟踪引用，或该引用是符号引用 |
| `remote-branch-stale` | 409 | 删除时发现远端名、跟踪值或远端分支顶点与确认不符，包括远端分支已消失 |
| `tag-conflict` | 409 | 同名标签指向不同对象，或原说明无法无损重建 |
| `tag-sign-failed` | 409 | 缺少重新签名确认，或 Git 无法完成签名 |
| `tag-push-failed` / `tag-fetch-failed` / `tag-delete-failed` | 502 | 标签推送、取回或远端删除失败，含远端不可达、凭据和钩子拒绝 |
| `tag-failed` | 409 | 标签命令因其他原因失败 |
| `tag-invalid` | 400 | 提交菜单的标签名不合法 |
| `tag-exists` | 409 | 提交菜单要创建的标签已存在 |
| `checkout-blocked` | 409 | 提交检出将覆盖本地改动、未跟踪或忽略文件 |
| `checkout-stale` | 409 | 确认的工作树、分支或旧 `HEAD` 已变化。根路径一致时另带 `error.currentRef` 和 `error.currentHead`，各为字符串或 `null` |
| `checkout-obstructed` | 409 | 硬重置会覆盖未跟踪或忽略的内容。`error.path` 为首个阻挡路径，相对于工作树根目录 |
| `commit-not-on-branch` | 409 | 丢弃的提交不在当前分支上 |
| `commit-drop-nonlinear` | 409 | 要丢弃的提交之后还有合并，重放可能丢失合并时的修改 |
| `commit-conflict` | 409 | 拣选、还原或丢弃冲突并已中止，分支保持不变 |
| `commit-blocked` | 409 | 提交操作被本地改动、已有操作或不支持的提交形态阻止 |
| `commit-failed` | 409 | 提交操作因其他原因失败 |
| `stash-missing` | 404 | 贮藏的提交 ID 未命中当前列表 |
| `stash-empty` / `stash-blocked` | 409 | 没有可存放的改动，或默认工作树未通过检查 |
| `stash-conflict` / `stash-failed` | 409 | 应用后留下了冲突且保留贮藏，或贮藏命令因其他原因失败 |
| `stale-diff` | 409 | 暂存目标已变化，或逐行选择的指纹与当前 diff 不匹配 |
| `staging-unsupported` | 409 | 当前目标或改动不支持请求的暂存操作 |
| `staging-failed` | 409 | Git 未能完成暂存或取消暂存 |
| `stage-history-stale` | 409 | 历史记录已变化，或索引条目、`HEAD`、工作树身份与预计状态不匹配 |
| `stage-history-unavailable` | 409 | 当前没有可重放的记录，或仓库状态、对象或索引布局不支持事务 |
| `stage-history-busy` | 409 | Git 索引锁已存在，或该仓库已有面板写操作 |

写操作失败时，`stderr` 末尾三行去掉 URL 中的凭据后只写入 Host 日志（`VcsError.detail`），不进入应答。

### 命令隔离与后端能力

两个后端共用 `CommandRunner`（`node/command.js`），以固定 argv 直接执行子进程，不经过 shell；
环境收窄为 `LC_ALL=C` 加后端白名单，防止仓库配置重定向输出、拉起编辑器或持锁：

- **Git**：固定 `-c core.quotepath=false`，环境设 `GIT_CONFIG_COUNT=0`、`GIT_TERMINAL_PROMPT=0`、
  `GIT_OPTIONAL_LOCKS=0`；比较命令加 `--no-pager`、`--no-ext-diff`、`--no-color`、`-U3`。
  普通状态、差异与文件枚举等读取按命令传入 `-c core.fsmonitor=false`，避免扫描各检出时启动常驻监控。
  配置查询保留实际值，临时 Git 视图继续使用自己的限制，写入沿用各操作原有策略。
- **Jujutsu**：固定 `--color=never`、`--no-pager`，环境设 `JJ_EDITOR=true`；
  读取带 `--ignore-working-copy` 并指定 `--at-op`，防止 Jujutsu 自动合并分叉。
  单次命令可用 `@`，工作区选择与历史、提交元数据与原始字节等关联查询共用一个完整操作 ID。
  当前操作有多个头时，状态、历史、详情及明确快照返回 `409 diverged`。

#### 并发调度

[并发上限和任务池](src/core/concurrency.ts)由服务端和客户端共用。
每种名额只计算一种资源。全景与活动按仓库使用 `mapLimited` 分批取任务，按完成顺序发送全景结果。
同一全景请求中的工作树状态和 Jujutsu 计数共用一个 `TaskPool`。
仓库任务会等待内部的状态读取，两者分别计数，避免外层占满名额后内层无法运行。

差异和全文共用面板内的任务池，目录读取按版本建池。
`run` 在任务结束时归还名额，排队中取消就移出队列，接到名额后再查一次取消状态。
批量同步按工作区设置取并发数，自动抓取继续由[抓取调度器](src/core/fetch-schedule.ts)决定复用、跳过或退避。

#### Git 作业的生命周期

一次全景请求可以同时派发状态、引用和历史查询。直接命令返回后，宿主管理的子进程仍可能在运行。
因此[作业调度器](src/node/process-jobs.ts)按 `subprocess` 对象共享名额，覆盖不同请求、后端实例和临时视图。
每条 Git 命令启动前调用 `acquire`，按到达顺序排队，取得仅能归还一次的名额。
查询可执行文件和等待名额都计入命令期限。排队时取消会移除请求，交接名额后再检查取消。
启动同步失败立即归还名额。

读取收到结果即可返回，取消或超时可以停止等待结果。
写入继续等直接命令结算，以免提前释放写锁。
即使直接命令失败，仍需用独立于请求取消的 `waitForExit()` 确认整组退出。
只有确认为空才归还名额。等待抛错或返回 `false` 时，请求宿主终止并复核一次。
仍无法确认则记录告警，该名额在此服务实例内保持不可用。
若等待一直未完成，取消后经过终止宽限期先标记名额不可用，之后收到退出确认仍可恢复。
队列满或所有名额均不可用时返回 `git-capacity`，不自动重放命令。

#### Jujutsu 读取与快照

会话面板打开或从隐藏恢复时，只有单选会话所在的共置工作区，才自动调用 `vcs.snapshot`。
面板用 `GET` 检查当前版本，通过后带回工作区和指纹发一次 `POST`。
修订菜单打开时继续检查或记录。手动记录在两步之间等待用户确认。
普通状态查询、订阅补查和从临时 Git 页返回都不触发这次写入。

`vcs.snapshot` 要求单选当前仓库的共置入口工作区。
手动记录可从会话或全局工作台发起。`GET` 固定操作读取，禁止预演快照。
`POST` 沿用下述 `vcs.change` 的目标检查与共享存储写锁，锁内重算预检结果。
`jj/snapshot` 检查工作区依赖和保护规则，复用[检出检查](src/node/jj/checkout.ts)核对存储、
首父、登记、完整索引、锁与 Git 操作。
另外核对 Git 与 Jujutsu 记录的引用，避免记录前自动导入。
`jj debug working-copy` 给出本地检出的操作 ID。
与当前操作不同时，只接受该检出当时的 `@` 与当前完全一致的情况。
不认识检出格式时停止，禁止自动更新过期工作区。

确认指纹绑定作用域、目录、配置修订、存储、工作区、操作、提交与父序、检出、Git 引用与索引条目。
`git ls-files` 枚举修改和未忽略的新增路径，核对删除、普通文件版本及原始字节，最多 500 条、合计 8 MiB。
无法核实的路径、符号链接和跳过检查的索引条目会阻止记录。
这些路径用于检查变化，实际记录遵循 Jujutsu 跟踪规则。
执行前再次检查作用域、仓库、操作、检出与索引。
已暂存或忙碌返回 `worktree-dirty`，过期返回 `worktree-stale`，无法核实返回 `worktree-protected`。
只发一次禁用 `snapshot.auto-update-stale` 的 `jj --at-op=@ log -G -r @ -T commit_id`。
回读要求操作不变或仅新增一个直接快照，Change ID、原父序及其他工作区头不变，并复核检出与 Git 索引。
最后检查和命令之间仍有外部写入窗口。
派发后无法核实结果返回 `worktree-partial`，客户端仅重读，不重发。

会改变共置检出的操作共用 `guardCheckout`。锁内重新解析作用域、仓库标记和存储，按当前操作核对检出。
通过工作树自己的 Git 目录核对 `index.lock`、Git 操作、分支占用、受影响及待导出的书签。
`git diff --cached --quiet --ita-invisible-in-index --ignore-submodules=none` 检查全部路径，
包括未合并项，允许意向新增占位。
写入预演使用固定操作 ID，正式命令指定 `--at-op=@` 并关闭自动更新过期工作区。
操作头分叉时停止。命名和版本操作在分离预演前取得磁盘摘要，快照前和正式命令前复查。
嵌套的关联工作区按同一存储中的登记位置与提交核对。
检出指纹绑定操作、当前版本、第一父提交、检出树、存储、Git 引用和工作树清单。
若本地操作指针仅追上无关工作区的写入，且检出版本和树未变，接受该变化。
快照使 `@` 前进时核对原 Change ID、父序、直接操作和其他工作区。
若还有后续写入，停止并返回 `409 worktree-stale` 及 `error.snapshotRecorded: true`。
客户端只对写入响应中的布尔真值说明已记录快照，保留输入并做只读回读。
核对失败用 `worktree-partial`，不自动重放。
若已证明快照完成，仅后续检出核对失败，仍带上 `error.snapshotRecorded: true`。

`operationTarget` 供 `vcs.change`、`vcs.name`、`vcs.revision` 和 `vcs.snapshot` 共用。
宿主须明确返回 `kind: 'session'` 或 `kind: 'workspace'`。
按作用域发现规则校验唯一的绝对路径 `repo`，拒绝 `worktree` 预览参数。
预检与写入使用同一仓库入口，`enclosing` 不决定操作权限。
核对作用域身份、目录、仓库、工具、存储、配置版本和 Git 标记。
恢复请求另按会话所在仓库校验。

`vcs.change` 要求 `selected: [repo]`。
影响检查用 `jj --ignore-working-copy --at-op=<操作 ID> workspace list`，从同一次查询取得当前版本、
保护与冲突，并用 `@::` 判断其他登记的工作区是否使用当前版本或其后代。
这份清单不受浏览器的路径筛选、勾选和展示上限影响。
缺失、重复或无法解析的记录不能作为安全依据。

从历史行或详情进入时，`target` 指定完整的提交 ID。
读取固定在同一操作 ID 上，以可见头为终点枚举目标及其后代，避免显式提交 ID 将已经隐藏的旧版本带回候选集。
`affectedWorkspaces` 表示快照影响，`rewriteWorkspaces` 表示编辑或改写目标会涉及的工作区。
`relation` 标出目标相对当前提交的位置。`headSubject`、`headEmpty`、`headMerge` 描述离开的版本。
`mayAbandon` 标记换起点时可能被丢弃的空变更，合并始终保留当前父提交。
编辑与合并复用命名的逐区保护规则检查，也允许由完整提交 ID 固定的保护头。
动态规则可能在父提交未移动时改变其保护状态，例如 `merges()-` 会保护新合并的父提交。
无法核对的工作区列入 `uncertainWorkspaces`，阻止这两项操作。
各命令须使用一致的保护规则。`fingerprint` 包含预检结果及排序后的后代提交 ID，同数量的后代被替换也使确认过期。

从当前 `@` 快捷新建只提交 `action: 'new'` 与公共字段。
指定版本时附 `target` 和 `fingerprint`。
`edit` 将工作区切到该版本，`merge` 按 `@`、目标的顺序调用 `jj new`。
从本地名称发起的合并另传 `reference: { kind: 'bookmark' | 'tag', name }`，按精确名称核对唯一落点。
`describe` 必须指定版本，另传 `description`，允许清空，拒绝 NUL 和超过 65,536 个 UTF-8 字节的输入。
正文经标准输入交给 `jj describe --stdin`。
共享存储的写锁内再次核对作用域、仓库及存储身份、工作区名、完整提交 ID 和全部登记，跨区影响返回 `worktree-protected`。
已确认受影响的工作区名随错误的 `affectedWorkspaces` 返回，供面板点名提示。
Jujutsu 先做快照再解析修订集。
用 `@ & commit_id(完整ID)` 约束原工作位置，快照改写 `@` 时交集为空，返回 `worktree-stale`。
指定目标时要求交集能追溯到根提交。编辑、修改描述和合并还核对目标可见后代集合及其他工作区的占用。
离开原本会保留的空变更时，在修订表达式中再次排除最后一个引用刚被移走的情况。
编辑与合并先核对操作 ID，单独记录入口工作区快照，再核对原提交和操作 ID。
共置仓的新建和非独立描述也执行此检查。描述预检可通过 `action=describe` 指定只改描述。
目标及其可见后代不含工作位置、书签或标签时，共置仓可跳过快照与导出。
确认时按实际命令重算，修订表达式再次验证旁支范围。
省略动作的通用预检按可能切换检出处理。面板锁无法约束外部命令。
最后一次检查与 Jujutsu 自动快照之间，外部进程仍可能同时改动文件或增加依赖。
完成后只读核对全部工作位置，发现其他工作区改变时报告结果不明。
新建检查唯一父版本，修改描述按变更 ID 排除操作前已有的版本，核对新版本的正文与后代数。
返回的 `head` 是实际工作位置，`target` 是选中版本或改描述后的提交，`descendants` 是操作前的后代数。
编辑与合并返回有序的 `parents`。编辑核对原提交和变更 ID，合并核对新变更与两个父提交的顺序。
结果无法确认时返回 `worktree-partial`，可能写入后均使仓库列表、历史与工作副本失效。
面板重读不再触发快照。

编辑和合并的回执以及 `vcs.commit` 的 `commit` 按完整提交 ID 查询 `self.conflicted_files()`。
仅在冲突清单完整且不超过 500 项时附 `conflictFiles`。
查询失败仍保留 `conflict`，独立于差异文件清单。
`vcs.edit` 打开和锁内保存前均只读查询 `@` 的对应文件，未解决冲突返回 `409 file-not-editable`。

`vcs.name` 复用上述作用域、仓库根和共享存储锁。
`selected` 是已登记的工作区绝对路径数组，写入始终从仓库入口执行。
`GET` 固定操作 ID，只读核对所有登记、各工作区配置、目标可见性和本地引用。
`advance` 的候选由完整历史判定。
确认指纹绑定名称、原落点、目标、入口工作区位置、勾选与保护差异，忽略无关分叉的进展。
创建只接受安全的本地名称，最长 255 个 UTF-8 字节。
推进同时限定原提交和精确名称，不接受任意修订表达式。

保护检查支持默认规则、`none()`、`root()`、默认或克隆时指向单个远端书签（如 `main@origin`）的 `trunk()`、
`tags()`、`bookmarks()` 及这些保护头的并集，包括双引号包围的精确名称和简单前缀模式。
严格推进保留原位置的祖先，所以这些规则只可能新增保护。
新增范围由 Jujutsu 计算目标祖先与原不可变集合的差集。
其他工作区依赖其中任一版本时返回 `shared`。可能撤销保护或改变其他分叉的表达式返回 `unknown`。
操作要求各命令使用一致的保护规则。

`POST` 复查后用 `--ignore-working-copy --no-integrate-operation` 准备本地操作。
候选尚未进入操作日志，核对其完整操作 ID、唯一父操作、实际名称、全部工作位置和各区保护差异后才允许集成。
若将在入口工作区新建子变更，先正常记录该区快照。快照或并发写入改变了父操作时，旧候选作废。
移动共置工作位置时，用同一组约束重新执行原生命令，回读实际生成的子提交、名称和保护差异。
其余命名以 `--ignore-working-copy --at-op=@ op integrate` 集成，核对实际操作 ID 与候选一致。
执行后无法确认结果时返回 `worktree-partial`，面板只读刷新，不自动撤销或重放。

`vcs.revision` 沿用 `vcs.change` 的作用域、入口单选检查和共享存储锁。
协议见 [revision.ts](src/core/revision.ts)。
`GET` 在同一操作上读取 `head`、非根 `target` 和按动作指定的 `destination`，只接受完整提交 ID。
变基默认 `-r`，`descendants` 选 `-s`。放弃可传 `retainBookmarks`。
变基和压入提交时必须指定目标。压入和拆分提交 `description`，上限 65,536 个 UTF-8 字节，允许空字符串。
拆分的 `files` 必须是差异路径的非空真子集，最多列出 500 个完整文件。
重命名两端路径不一致时停止，路径按字面量传递。

`POST` 在锁内重算工作区和指纹，核对版本、选项、改写范围、书签归属与保护状态。
复制和反向应用保留来源与 `@`，另绑定最近 64 次操作中本工作区最后一次操作，查不到时绑定仓库操作 ID，防止重复提交。
`jj/revision-impact.ts` 计算可见后代，压入取来源与目标两侧并集，后插排除来源。
除复制与反向应用外，还要检查快照可能改写的 `@` 后代。
非法字段返回 `400 bad-request`，过期返回 `409 worktree-stale`，无法确认安全时返回 `409 worktree-protected`。

会更新检出的版本操作复用 [Git 检查](src/node/jj/colocated.ts)。
暂存有变化、存在 `index.lock`、Git 操作未结束或 Git 首父不符时，
版本预检返回 `200` 和 `blocked: "gitIndex"`，确认返回 `409 worktree-dirty`。
面板不自动清理或恢复索引。

`jj/revision.ts` 先用 `--ignore-working-copy --no-integrate-operation` 预演。
直接集成会让磁盘检出过期，也可能漏掉共置 Git 引用的更新，因此通过核验后再用相同受约束参数执行原命令。
复制与反向应用保留 `--ignore-working-copy`。
共置仓中不涉及 `@` 且无需移动书签的旁支变基、压入、放弃和拆分也可走此路径。
独立路径要核对候选中 `@` 未动，其他操作先快照并核对操作 ID。
快照改变已确认版本时保留快照并停止。
源参数内的 `exactly` 断言同时复查可见性、工作位置、后代、标签和书签集合，避免删除确认后新增的书签。

预演和执行可能生成不同 ID。两次均核实唯一父操作、各区工作位置与保护差集、可见提交增减和书签去向。
在差集中按变更 ID 追踪改写，按父序和工作位置辨认新变更，拆分另核对所选文件。
预演可能留下未集成的内部对象。各命令须使用一致的保护配置，外部写入不受面板锁约束。
实际结果无法确认时返回 `worktree-partial`，客户端只读刷新。

### 操作历史与恢复

[协议](src/core/operations.ts)区分引用日志的序号与 Jujutsu 的操作 ID。
列表和详情默认每页 50 条，`limit` 为 1–200，`skip` 为 0–100,000。
列表的 `filter` 选择引用或工作区，`search` 为最多 200 字符的文本。
续页须回传 `anchor`，日志变化时拒绝拼页。
详情的 `view` 可以是 `diff`、`before`、`after`、`compareBefore` 或 `compareAfter`。
比较目标为当前检出记录的 Git HEAD 或当前 Jujutsu 操作。
历史图分页只带回当时的提交与父关系，不套用当前引用。

- Git 默认读 HEAD，`*` 合看 HEAD、本地分支与远程跟踪分支。
  工作树各自的 HEAD 日志与公共引用日志分开解析。
  `files` 后端核对日志路径、文件身份和原始记录，以记录、序号及文件版本生成 `id`。
  单日志最多取末尾 4 MiB、10,000 条，合看最多 128 个日志，每个取末尾 128 KiB。
  `reftable` 通过 Git 读取，每个最多 1,000 条，合看至多 16 个日志。
  Git 命令没有提供本条旧值时保留 `before: null`，不把相邻记录当作证据。
  详情及恢复必须同时提交 `id` 和 `selector`。
  服务端重读原日志，按完整提交 ID 读取内容。
- Jujutsu 的列表及比较带 `--ignore-working-copy --at-op=@`。
  多头拒绝，不自动合并。操作必须来自可达日志，`id` 为完整的 128 位十六进制串。
  合并记录查看操作前或差异须用 `parent` 指明直接父操作。
  `jj op diff` 给出仓库级差异，历史图则在所选操作上执行 `jj log`，包括当时的书签与工作位置。
  模板只选取所需字段，不发送命令行参数。普通查询和历史图最多读 10,000 项。
  搜索 7–40 位十六进制前缀时还匹配相关提交，限最近 500 项。
  超过 2 MiB 的补丁退回文件摘要并标记 `truncated`。

恢复预演和确认均要求会话作用域，且只选会话所在的工作区。
两次请求都使用共享存储写锁。预演允许 Jujutsu 生成未集成的候选对象，不能改变当前日志、工作文件或引用。
确认时重算影响和指纹。客户端按操作、名称和目标核对结果，只读刷新。
所有恢复均不向远端写入。

- `branch` 取 `side` 对应的提交创建 `name` 分支，`moveBranch` 只移动原日志对应的本地分支。
  两者都核对工作树占用，使用 `git update-ref --no-deref` 加预期旧值，创建时预期引用不存在。
- `bookmark` 需要 `side`、历史视图中的完整 `sha` 与新 `name`。
  `undo` 和 `redo` 使用当前操作，`revert` 抵消所选的单父操作，`restore` 回到所选操作完成时的仓库状态。
  后两者限定 `--what repo`。非共置仓库新建书签可直接集成候选，保留尚未记录的工作。
  其他操作在确认时先用分离快照检查工作副本，前后复核检出和索引，再执行原生命令，
  让 Jujutsu 一并同步磁盘、索引与本地分支。
  若需要检出，核验变动路径的文件类型和内容。
  仅处理完整检出、路径不变的常规文件，最多 500 个，每侧共 8 MiB。
  无法确认其他工作区、受保护版本或共置 Git 状态时，停止恢复。

外部进程不受写锁约束。Git 原子核对待写引用的旧值，但无法同时锁定其他工作树的占用情况。
Jujutsu 最终检查和原生命令之间也可能出现其他写入。
写后再核对目标、工作位置与文件，无法确认时提示用户复查。

### 后端能力

每个后端实现 `require`、`head`、`status`、`log`、`commit`、`diff`（可选 `file`、`untracked`、`worktrees`、`sync`、
`branches` / `switchBranch`、`branchOp`、`remotes` / `tagOp`、`commitOp`、`stash` / `stashCheck` / `stashOp`、
`stage`）并声明 `capabilities`；Client 仅按能力对象驱动布局，不按后端名称分支：

| 能力字段 | Git | Jujutsu |
| --- | --- | --- |
| `workingCopy` / `workingCopyNode` | `'row'` / `null` | `'commit'` / `'@'` |
| `staging` / `untracked` / `aheadBehind` / `sync` / `branchSwitch` / `branchOps` / `tagOps` / `commitOps` / `stashOps` / `stageOps` | `true` | `false` |
| `changeId` / `snapshots` | `false` | `true` |
| `newChange` / `changeTargets` | 无 | 分别用于当前工作副本新建与指定版本操作，工作区身份可核对时由仓库列表声明，客户端还须核对是否单选入口工作区 |
| `naming` | 无 | 当前仓库的本地书签与标签，按实际影响核对工作区选择 |
| `revisionOps` | 无 | 入口工作区身份可核实时声明，单选该区后可对具体版本执行写入 |
| `operationHistory` | `git`，按引用读日志 | `jj`，按操作读仓库状态 |
| `contentRead` | `true` | `true` |
| `browse` | `true` | `true` |
| `fileEdit` | `true` | `true` |
| `worktreeCreate` / `worktreeRemove` / `worktreeForget` | 创建及移除 | 创建、解除关联及按已安装版本开放移除 |
| `ranges`（`defaultRange`） | **`all`**、`HEAD` | **`all`**、`@` |

Git 工作树预览保留 Git 的读取能力。
单选其他工作树或多选时，Client 将 `sync`、`branchSwitch`、`branchOps`、`tagOps`、`commitOps`、
`stageOps` 与 `fileEdit` 置为 `false`，其他工作树的 `status` 也返回只读详情能力。
工作树菜单使用仓库级的生命周期能力，勾选范围不参与这类操作的授权。

两个后端的读写规则差异：

- **Git**：`head` 仅读取 `symbolic-ref -q --short HEAD` 与 `rev-parse -q --verify HEAD^{commit}`，不扫描索引与工作区；
  `status` 组合 `status --porcelain=v2 -z --branch --untracked-files=normal` 与两次 `diff --numstat -z`
  （index 与工作区），按 `XY` 拆成 `staged`、`unstaged`、`untracked`（两侧均改时各出现一次，冲突标 `U`）。
  `untrackedAdded` 在行数统计中纳入列表上限之外的文件。
  遇到折叠目录时用 `ls-files --others --exclude-standard -z` 枚举，统计普通 UTF-8 文本，末行没有换行符时也算一行。
  二进制、符号链接与嵌套 Git 仓库不参与统计。
  Host 每棵工作树最多并发读取 4 个文件，大于单文件 diff 字节上限时流式计数，30 秒内无法取得完整总数时返回 `null`。
  `diff` 按 `staged`（对 `HEAD`）、`unstaged`（对 index）、`untracked`（按新文件合成）、`commit`（对第一父，
  root 对空树）、`stash`（基底到 W）与 `stash-untracked`（空树到 U）取值；空仓库读取 `HEAD` 日志视为空历史而非错误。
  `GitBackend.commit` 并行读取详情（`show`）、`HEAD` 符号/分支指向（`for-each-ref %(refname)%00%(HEAD)`、
  `symbolic-ref`、`rev-parse HEAD`）并在含远程引用时并行读取远程列表，为详情返回与 `log` 一致的 `current: true`、
  分离 `head` 及 `remote`/`branch` 标注。
- **Git 多起点历史**：在 `HEAD` 范围读取时，取所选树经校验的非空 `head` 对象 ID，
  去重后传给一次 `git log --topo-order`；没有已存在的 `HEAD` 就返回空历史。
  单选入口树时直接读取 `HEAD`，`all` 用 `git log --exclude=refs/stash --all`，不从贮藏引用遍历 W / I / U。
  Client 把所选根路径集合纳入 `HEAD` 范围的分页键，
  下一页发现 `worktreeHeads` 已变更则重新载入首屏。 非默认树的单选和多选中，
  前端隐藏读取命令所在树的 `current` / `head` 装饰，改用工作区行显示各树的 `HEAD`。
- **Git 共享底层工具**。`node/git/utils.js` 复用 `listGitRemotes`（上限 500）、`remoteNames`（最长名字优先）、
  `readBranchUpstream` 与 `runPorcelainPush`；`node/git/ref-utils.js` 复用 `RESET_MODES`、
  `refExists`、`validateRefFormat`、`requireLocalBranch`、`requireExpectedCheckout`、
  `runAbortableOp`、`mergeRevisionIntoCurrent` 与 `rebaseCurrentOntoRevision`。
  分支、标签、同步和远程删除均经 `runPorcelainPush`。
  固定单一目标，关闭自动建立跟踪、附带标签与递归推送子模块。
  拒绝镜像、多个生效的推送地址或可能连带更新其他本地引用的抓取映射。
  推送前在实际推送地址执行 `ls-remote --symref --refs`，拒绝已公布的符号引用，随后复查配置、目标与来源。
  删除还要求读写地址相同并使用显式旧值租约。只写远端无法完成预检。
  旧服务端可能不报告符号关系，悬空符号引用和查询后改指同一对象的符号引用也无法仅凭对象 ID 排除。
  确认绑定配置名，无法识别打开对话框至提交请求之间同名远端的地址替换。
  下文的 `SWITCH` 和 `MERGE` 指 `node/git/checkout-safety.js` 的公共参数。
  二者都用 `--no-overwrite-ignore --quiet`，`SWITCH` 另加 `--no-recurse-submodules`，
  避免受 `submodule.recurse` 影响而改写子模块的工作区。
- **Git 同步**（`node/git/sync.js`）：复用 `readBranchUpstream` 与 `runPorcelainPush`，
  在远程不是 `.` 时执行 `fetch --quiet <remote>`，再用 `rev-list --left-right --count HEAD...@{upstream}` 比较：
  默认模式下两侧都有提交返回 `diverged`，只落后执行 `MERGE --ff-only @{upstream}`，只领先推送且不带 `--force`，
  不跳过钩子，抓取与推送使用远程命令超时。
- **Git 分支切换**。`branches` 用 `for-each-ref --sort=-committerdate --count 501` 读取本地分支。
  从全名去掉 `refs/heads/`，排除符号引用，读取 `%(HEAD)`、检出路径、对象和上游。
  第 501 行用于标记截断。`requireLocalBranch` 一次读取分支全名、对象、检出状态和上游，只接受直接指向提交的分支。
  普通切换、创建后检出与快进后检出共用 `--no-replace-objects SWITCH --no-guess <branch>`。
  Git 拒绝会覆盖本地改动、未跟踪或忽略文件的切换，面板返回 `switch-blocked`，不强制切换或自动贮藏。
  目标已是当前分支时直接返回，不执行命令。
- **Git 分支检出**。`node/git/branch-ops.js` 按最长远端名切分 `remote/branch`，
  用 `for-each-ref` 精确匹配全名，仅接受直接指向提交的分支，排除 `refs/remotes/<remote>/HEAD`。
  创建并检出使用 `SWITCH --no-guess --track -c`。
  已有分支须另外确认快进，接收分支消失或检出关系已变即停止。
  检查工作树占用与 `merge-base --is-ancestor`，忽略替换对象。
  当前分支原地执行 `MERGE --ff-only --no-squash --commit --no-autostash`。
  其他分支在 `update-ref --no-deref --stdin` 事务中核对来源和接收方，再普通切换，保留原上游。
  切换失败时只回退仍空闲且保持刚写入值的分支。
  `node/git/branch-management.js` 的单独快进只改空闲分支。
  单独创建用同类事务核对来源并创建新引用，按选择设置上游、检出。
- **分支发布**。按上游推送核对所见的 `remote/branch`，多个远端前缀同时匹配即停止。
  指定目标推送直接携带远端名和目标分支名。两者都用固定提交作为唯一来源。
  设置跟踪前核对原上游与目标的抓取映射，通过 `git branch --set-upstream-to` 或 `--unset-upstream` 修改配置。
  推送后的跟踪设置失败单独返回，不能据此认定远端没有更新。
- **分支删除和改名**。`renameGitBranch` 核对旧名、工作树占用与新名后使用 `git branch -m` 保留上游。
  改名、远程检出、从提交派生分支或创建新工作树的分支都用 `requireNewBranchName` 检查名称。
  悬空符号引用、已有跟踪配置与工作树尚未提交的分支都会占用名字。
  删除时核对主线和待删分支，以禁用替换对象的祖先检查判定合入状态，锁内复查占用。
  引用事务同时验证主线并按旧值删除本地分支，成功后清理本地分支配置。
  强制删除只跳过祖先检查。引用事务不覆盖工作树占用与配置文件，无法阻止外部 Git 进程在最后一次检查后切换分支或更改配置。
  `deleteGitRemoteBranch` 先比对远端名和本地跟踪引用的原始对象 ID，
  再向指定远端发送 `--force-with-lease=refs/heads/<branch>:<expectedTip> --delete refs/heads/<branch>`。
  显式旧值使删除以远端仍指向该提交为条件。
  旧值失配或分支已经消失时保留本地跟踪引用，其他远程失败返回 `remote-failed`。
  成功后仅按 `update-ref --no-deref -d <tracking> <expectedTip>` 清理残留的旧值。
- **合并与变基**。按完整引用或提交 ID 固定来源。指定拉取用 `fetch --porcelain --verbose` 只抓取所选分支，
  核对输出里的完整跟踪引用与原始值，即使没有变化也能取得本次的目标 ID。
  写入前再次核对跟踪引用。抓取成功后合入失败会刷新引用并要求重新确认，避免用旧表单再次抓取。
  若抓取后超时或出现内部错误，提示核对合并结果，因为此时 `HEAD` 可能已经前进。
  `mergeRevisionIntoCurrent` 默认遵循 Git 配置，显式仅快进和保留合并节点使用 `--ff-only` 或 `--no-ff`。
  提交前暂停固定用 `--no-ff --no-commit`，避免快进绕过暂停。
  合并预检和写入均禁用替换对象。预检后复查工作树的操作状态，Git 拒绝启动时不清理其他合并。
  自动中止冲突前核对 `MERGE_HEAD` 仍指向本次目标。
  合并成功但 `HEAD` 未动时，检查 `MERGE_HEAD` 区分等待提交的合并（`merge-pending`）与已经合入（`up-to-date`）。
  压缩合并要求工作树和索引干净。没有分支合并选项时用 `merge-tree --write-tree` 计算结果。
  有分支合并选项时，在临时仓库检出接收提交，复用原对象库和有效的合并相关配置，交给 `git merge` 解释原始分支选项。
  这一步需要额外的检出空间，冲突只影响临时目录。
  成功后用 `read-tree -m -u` 将净变化暂存到原工作树，不移动分支。
  要求验证来源签名时，压缩合并交由终端处理。
  `rebaseCurrentOntoRevision` 使用目标提交 ID，禁用 `rebase.updateRefs`，避免同名标签歧义与旁支移动。
  已有合并或变基由用户处理，失败时只中止本次命令留下的操作。
- **Git 标签操作**。
  `node/git/tag-ops.js` 用 `update-ref --no-deref --stdin` 按原始对象更新或删除，改名在同一事务中创建新名并删除旧名。
  轻量标签直接指向目标，附注用 `mktag` 生成。
  修改附注时保留完整说明，使用当前身份和时间重建对象。
  签名时向临时 Git 目录传递有效的签名器与身份配置，共用原对象库，以最终名称执行 `git tag --sign`，核对对象后再安装引用。
  此处识别签名是否存在，不验证签名人。
  单项取回先后核对远端对象，用禁用标签跟随、清理、子模块和 `FETCH_HEAD` 写入的抓取取得对象，只创建本地尚不存在的引用。
  远端删除只发附带显式旧值租约的单一删除请求。
- **Git 提交操作**（`node/git/commit-ops.js`）由 `runGitCommitOp` 分发，打标签复用 `addGitTag`。
  `createGitBranch` 校验 `refs/heads/<name>` 后，默认执行 `git branch <name> <sha>` 创建分支；
  当请求带 `checkout: true` 时改用 `SWITCH --no-guess -c <name> <sha>` 一步创建并检出，
  返回 `{ branch, sha, checkedOut: true }`。
  `checkoutGitCommit` 执行 `SWITCH --detach <sha>`。
  这两种检出受本地文件阻挡时均返回 `checkout-blocked`。
  `cherryPickGitCommit` / `revertGitCommit` 复用 `runAbortableOp`，
  冲突时仅当留下 `CHERRY_PICK_HEAD` / `REVERT_HEAD` 才执行对应 `--abort`，返回 `commit-conflict`。
  `dropGitCommit` 要求目标是 `expected.head` 本身或其祖先，且只有一个父提交。
  用 `rev-list --merges --max-count=1 <sha>..<expected.head>` 排除后续合并，
  再次核对接收方后由 `runAbortableOp` 在当前检出执行 `git rebase --onto <parent> <sha>`。
  `mergeGitCommit` / `rebaseGitCommit` 与分支版本共用 `mergeRevisionIntoCurrent` / `rebaseCurrentOntoRevision`。
  `resetGitCommit` 的 Soft 和 Mixed 模式直接使用对应的 `git reset` 选项。
  Hard 模式会丢弃索引与已跟踪文件的改动，须明确选择，
  并在预检和接收方核验通过后执行 `git reset --hard --no-recurse-submodules <sha>`。
- **硬重置与合并的路径预检**。`requireSafeCheckout` 关闭文件监视与未跟踪缓存，
  用 `ls-files --others --killed --directory --no-empty-directory -z` 列出索引外的内容，包括忽略项。
  清单为空时无需比较。硬重置检查 `ls-tree -r -z --name-only <sha>` 中的全部路径。
  合并时，`mergeRevisionIntoCurrent` 只检查相对原 `HEAD` 会写入的路径。
  快进用目标树，已合入的分支没有写入路径。
  分叉时，即使传入 `--no-overwrite-ignore`，Git 仍可能覆盖忽略文件。
  因此先用 `merge-tree --write-tree --no-messages` 计算合并结果树，包括目录改名后的落点。
  这一步可写入 Git 对象，不移动引用、不改索引或工作区。
  预演冲突或无法得出结果时停止。
  用 `diff --no-renames --diff-filter=d --name-only -z` 排除删除项，保留改名后的新路径。
  实际合并前再次核对目标引用与接收方。
  两种操作都双向比较路径前缀，对可能碰撞的目标逐级 `lstat`，遇到符号链接即停。
  这样可区分目录里的无关文件与会被覆盖的内容。
  清单有警告、截断或无法可靠解码时中止。写锁只串行化面板内的操作。
  预检与 Git 写入之间，外部进程仍可能修改工作树。
- **Git 远程引用标注**：`log` 与 `commit` 在解析 `refs/remotes/...` 后，
  若有远程引用则通过 `remoteNames` 复用最长远程名匹配，给每个引用补上 `remote` 与 `branch`；
  `origin/HEAD` 这类符号引用只重复远程的默认分支，在这里去掉。
  前端据此只对带这两个字段的远程徽标开放菜单，服务端仍会再次校验。
- **Jujutsu 多工作区与快照**。手动刷新串行请求勾选工作区的 `status`，完成后再读历史。
  每次按实际工作树检查 Git 标记，共置工作区直接读已有记录，既不启动快照也不加入在途快照。
  纯工作区通过一次 `jj --at-op=@ log --no-graph -r @ -T commit_id` 快照，同路径并发请求共用。
  自动状态与历史读取均从已有记录取数据。
  单选入口时读取 `::@ ~ root()`，其他选择用已验证的提交 ID 构造祖先并集；`all` 始终读取 `all() ~ root()`。
  历史不会启动快照；客户端按共享存储中的确切提交 ID 读取详情与 `jj diff --git -r <rev>`，也不触发快照。
  轮末 `head` 仅读取记录的 `change_id`。 `diff` 输出含 NUL 或 `U+FFFD` 时按二进制处理。
- **每轮摘要与头指针记录**：轮次跟踪与变化摘要读取位于各宿主适配器内，
  通过 `src/node/host.ts` 定义的 `AtelierTurns` 宿主端口（可选 `head` 与 `summary` 方法）接入引擎。
  `vcs.turn` 通过 `ctx.turns` 读取会话和轮次对应的记录，校验 `turn` 与 `seq` 的归属并返回统计。
  改动文件在 Host 侧匹配面板发现的最深仓库，已验证的工作树映射到共享提交图，未登记的嵌套仓库不归给父仓库。
  记录中的相对路径以宿主记录时的目录为基准解析。
  既不在作用域目录内、也不在任何已列出的仓库或工作树内的文件归入 `outside`；外围仓库与已登记的兄弟工作树仍算在内，
  因为面板能展示它们。 `changed`、`added` 与 `deleted` 始终是整轮合计，由宿主决定是否扣除 `outside`。
  路由只回传已知仓库身份、命中文件数与 `outside` 的下标，不返回变更文件路径。
  最多处理 500 条记录，按命中文件数排序，同数沿用发现顺序。
  同目录同时加载多条横幅时共用进行中的仓库发现请求。
  头指针与推荐不相符时不显示该指针。
  宿主只快照包围会话的 Git 工作树，其他文件是否可归属取决于宿主实际捕获的改动。
  缺失或截断的记录不从当前工作区状态推算。
  摘要与头指针均缺失（如 Host 重启）时仍返回 `404 not-found`。

### Git 贮藏

`node/git/stash.js` 从 `stash list` 的 NUL 分隔字段解析快照、序号、所在分支和说明。
全景与历史首页共用列表与上限；详情与写入按完整的 W 提交 ID 查找当前引用日志，不接收客户端提供的序号。
详情复用提交的文件名与行数读取，把基底到 W 的差异与 U 的文件按路径混排，再独立计数基底到 I 的差异。
文件的两类 diff 仅比较 Git 对象，不读取工作区的同名路径。

`node/git/stash-ops.js` 在预览与写入锁内复用同一项检查。
先查进行中操作与未合并索引条目，创建分支时再分别查已暂存和未暂存的跟踪改动。
U 的每条路径逐级以 `lstat` 检查，遇到非目录父路径也算占用，不跟随符号链接。
应用时先检查贮藏改动与未暂存路径的交集，再以 `GIT_INDEX_FILE` 指向临时 index 副本。
要求恢复暂存状态时，以 `git apply --cached --check` 检查基底到 I 的二进制补丁；
由副本上的 `write-tree` 得到当前索引树，交给支持 `--merge-base` 的 `merge-tree --write-tree` 与 W 三方合并。
冲突路径由 Git 的 NUL 分隔输出给出，真实 index 不取锁、不改写。
合并后再检查改名落点的未暂存改动，以及更新会覆盖的未跟踪或忽略文件；创建分支则核对检出基底和恢复 W 的新增路径。
Git 原生命令遇到这些占用时可能已经恢复了 U，或直接覆盖忽略文件，因此也在实际写入之前拒绝。

存放按选项用 `git stash push`，成功后读回栈顶。 应用按完整 ID 运行 `git stash apply`，
成功后才按当时的序号丢弃；单独丢弃和从贮藏创建分支同样在共享存储锁内按当前序号执行。 预检之后其他进程仍可能改变检出；
应用失败且发现未合并条目时报告冲突而不回滚，也不丢弃。 存放、应用或从贮藏创建分支成功后清空该树暂存撤销与重做；
丢弃只刷新历史，不清空暂存记录。

### 取作者头像

时间线用提交号请求 `vcs.avatar`，邮箱只在引擎这一侧读取，不进入应答。
[avatars.ts](src/node/avatars.ts) 按下面的顺序找，找到为止：

1. GitHub 的隐私邮箱（`…@users.noreply.github.com`）自己写着账号，直接取该账号的头像。
2. 主远端（`origin`，没有时取第一个）在 github.com 上时，用这位作者最近一次已推送的提交查 GitHub API，
   得到提交关联的账号。 本地提交服务器没有，所以后端的 `authorOrigin` 只在远程分支或书签里找。
3. 主远端在 gitlab.com 上时，用邮箱查 GitLab 的公开头像接口。 没有上传头像的账号会得到 Gravatar 的占位图，不采用。
4. 其余情况用邮箱的 SHA-256 查 Gravatar，没有就是 `null`。

`.local`、`.internal` 等本机或保留域名的邮箱不会有账号，不发请求。
自建的 GitHub 或 GitLab 不在上面两项之内，直接查 Gravatar。

答案按邮箱的 SHA-256 保存：头像 14 天，没有头像 4 天，过期的文件在写入时清理。
服务拒绝（403、429、5xx）、连不上或用尽匿名额度时，这个服务暂停到它给出的时间，
没给时暂停 5 分钟，并写一行日志；期间的答案不保存，先用旧头像，没有就画首字母。
只接受 PNG、JPEG、GIF 与 WebP，单张至多 256 KiB；GitHub 与 GitLab 应答里的地址须在它们各自存放头像的域名上。

### 全景读取

`vcs.overview` 为[仓库栏与平铺](DESIGN.md#仓库栏)提供每个指针的基线、领先 / 落后、独有与占用。
带 `repo` 时只读这一个仓库，目标按读取路由的规则校验；参数无效或缺少后端命令时在流开始前返回 JSON 错误。
不带 `repo` 时沿用仓库发现及同仓库工作树的归组规则，每次最多读 4 个，读完一个就写出一行，单个仓库失败只写一行 `error`。
全景不扫描规则外的仓库。`vcs.repository-scan` 由「管理仓库」手动触发，只返回候选路径，不读取指针摘要。
Host 从作用域目录逐层列出目录，最深 6 层，最多 20,000 次列举，至多返回 50 个候选。
扫描跳过 `.git`、`.jj`、`node_modules` 和符号链接，排除与已登记仓库共用后端元数据目录或主检出位于作用域目录外的候选。

普通 Git 保存或外部索引替换只使工作树状态失效时，面板等待本轮目标树的详情读取完成。
`checkout.dirty` 取自配对移动和截断前的原始记录数，详情 `total` 则已把识别出的未暂存移动合为一项。
`checkout.operation` 按该检出自己的 Git 目录判断。
仓库入口、工作树路径、分支和 HEAD 均匹配时，面板只替换已有检出行的这两个字段，保留其余工作树和指针，无需请求全景。
详情失败、缺少对应检出、指针变化或有待确认的仓库写入时，独立补读该仓库。
展示数据不参与写入授权，写前仍独立核实目标状态。

面板暂存、撤销暂存或撤销与重做索引操作后，按写入时的仓库入口补读一行全景，包含该仓库的关联工作树。
写入期间切换仓库时，原入口的状态缓存过期，新选中的时间线保持原样。
工作区缓存为每个待补读的入口保留最新标记，切仓或重新打开面板后仍可继续读取。
手动刷新和失焦后的全量补查只确认开始时已知的标记，读取期间发生的写入留到全量结束后合并补读。

批量全景复用同一轮仓库发现中经校验的 Git 工作树列表。
列表在菜单补齐占位行和跨仓库裁剪之前保留，只供本轮读取。
探测中断、结果截断或首项与入口目录不符时，全景重新执行 `worktree list`。
指定单仓库时也独立读取。排队结束后，复用列表的仓库逐项复核规范路径、工作树根和共享 Git 目录。
入口失效时拒绝该仓库，其他检出失效时跳过该项。

每个 Git 仓库按以下方式读取。

- 每个检出用一次 `status --porcelain=v2 -z --untracked-files=normal` 计改动条目数（整次请求共用 4 路并发）。
  各请求独立校验路径后，同一刷新中心内相同工作树的全景读取仅共享正在计算的条目数。
  最后一个请求退出时取消扫描，写入完成或工作树失效后新请求重新读取，已完成的计数不缓存。
  每次用检出自己的 Git 目录下的 `rebase-merge`、`rebase-apply`、`MERGE_HEAD`、
  `CHERRY_PICK_HEAD`、`REVERT_HEAD`、`BISECT_LOG` 判断进行中操作。
  主检出的共享目录恰好是根目录下的 `.git` 时直接解析该目录。
  关联检出和其他布局仍单独查询检出自己的 Git 目录。
  在 `default-workspace` 实测，51 棵工作树的状态读取共 526 ms（单棵最长 335 ms）。
- 一次 `for-each-ref refs/heads refs/remotes` 读出指针、上游与 `%(upstream:track)`；
  候选主线依次是各远程 `HEAD` 指向的分支、存在的 `main` / `master`，都没有时用主工作树的分支。
- 只有一条候选主线时直接用作基线。
  多条候选时，Git 2.47 起每批 64 个指针用一次带多个 `%(is-base:<commit>)` 的 `for-each-ref`，
  没有候选选中时取最后一个候选。
  更旧的 Git 对每个候选跑 `rev-list --left-right --count`，取领先最少、其次落后最少的候选，平局按引用名顺序；
  在 `default-workspace` 上与 `%(is-base:)` 的结果 97/100 一致，差异来自它的第一父提交启发式。
- 指针和基线指向同一提交时，领先和落后都为零。
  其余提交从 Git 2.41 起每个基线一次 `%(ahead-behind:<base>)`，更旧的 Git 和游离检出用 `rev-list --left-right --count`。
  计数都以提交 ID 为键，引用名不进格式串。
  仅在需要选择基线或计算距离时查询 Git 版本。
- 有远程时，本地分支与任一远程跟踪分支指向同一提交即可确定独有数为零。
  仍有待计算的本地分支时，读一次 `rev-list --parents --branches --not --remotes` 得到未发布子图，
  每个分支在子图内从自己的提交出发计数；子图超过 50,000 个提交时改为逐个分支 `rev-list --count <tip> --not --remotes`。
  游离检出计 `--not --branches --remotes`，无远程的仓库计对基线的领先数，贮藏记为 1。
- 贮藏与历史共用 `stash list`，用快照的基底提交确定直接「应用」所需的候选主线，不计算贮藏自身的距离。
  标签只计数；`fetchedAt` 是 common dir 下 `FETCH_HEAD` 的修改时间，DSH 文件服务不报告修改时间，
  这一处像刷新监听一样直接 `lstat`。

每个 Jujutsu 仓库按[书签与工作区的对应规则](DESIGN.md#jujutsu-的指针对应到同一组量)读取：

- `op log` 读取最近 2,000 个操作里的当前操作 ID 和抓取完成时间，其余命令都固定在该操作。
  全部命令带 `--ignore-working-copy`；操作日志头分叉、无法读出唯一操作时，只报告仓库读取失败，不合并操作。
  共置仓库用 `git root` 确认共享的 Git 目录，再将 `FETCH_HEAD` 的修改时间与抓取操作时间取较新的一项。
- `bookmark list --all-remotes` 读书签目标及跟踪状态，`workspace list` 读并核验工作区路径，
  `log --no-graph` 读取工作副本的位置和改动数、`trunk()`、匿名头，以及指针的提交摘要。
  `git remote list` 列远程，`tag list` 计标签。
  共用一个位置的工作区仍分别列在 `checkouts` 中，书签行优先显示有冲突或未保存改动的工作区。
- 基线距离、跟踪距离与独有从已校验的完整提交 ID 构造 revset，以 `jj log -T '"."'` 的输出长度计数。
  独有不依赖基线：有远程却没有基线时仍按 `::x ~ ::remote_bookmarks()` 计数。
  同一 revset 只读一次，整次请求最多并行 4 路计数；书签和匿名头各列至多 2,000 项，
  工作区至多 51 个，每项提交计数和标签数至多 50,000。
  超过这些上限时设置 `truncated`。

```ts
type OverviewRepository = {
  path: string; name: string; vcs: string; registered: boolean; supported: boolean
  remotes: string[]; fetchedAt: number | null; tags: number; truncated: boolean
  baselines: { name: string; ahead: number; behind: number }[]   // 相对第一个候选
  checkouts: { path: string; branch: string | null; head: string | null; primary: boolean; locked: boolean
    workingCopy?: string   // Jujutsu 的记录快照 @；head 是用来匹配书签的位置
    dirty: number | null; operation: 'rebase' | 'merge' | 'cherry-pick' | 'revert' | 'bisect' | 'conflict' | null }[]
  pointers: { kind: 'branch' | 'remote' | 'detached' | 'stash'; name: string; sha: string; time: number | null; subject: string
    base: string | null; isBase: boolean; ahead: number | null; behind: number | null; unique: number
    upstream?: string | null; track?: { ahead: number; behind: number; gone?: true } | null
    bookmarkConflict?: true
    checkout?: string | null; remote?: string; branch?: string; onto?: string | null }[]
}
```

### 全部仓库活动读取

`vcs.activity` 沿用 `vcs.repositories` 的发现及工作树归组，并逐一按读取路由校验仓库入口。
`until` 只接受十进制非负安全整数，`limit` 只接受 1–300 的整数；参数在发现与后端命令之前校验。
最多同时读四个仓库，取消时停止排队的读取。 单个仓库失败只加入 `failures`，视为读完，不持有写入锁。

Git 的 `--branches` 与已验证的检出 HEAD 限定提交范围；运行前核对 Git 报告的工作树根，损坏的标记不会让读取退到外层仓库。
日志共用提交解析与远程引用标注，额外用 `%ct` 取排序用的秒数。
`--until=@<秒> +0000` 使用 Git 的精确日期格式，含边界秒；显式时区也避免 `@0` 等早期值被解释成近似日期。
贮藏沿用列表上限，按 W 的提交者时间筛选。 Jujutsu 用书签、工作副本和可变可见头的祖先，
排除根、未描述的工作副本与空的未描述非合并提交。 全程带 `--ignore-working-copy`，
用 `committer_date(before:…)` 传入 `until + 1`，超出该日期解析器范围时省略 revset 的上界并按条目的秒数筛选。

Host 合并时按提交者时间降序，同秒先按发现顺序、再按仓库内的原顺序。
截取后附上已读到的同秒条目；只要还有未读条目，`next` 就取末条的时间减一，负数或没有末条时为 `null`。

### Git 暂存

`stageOps` 声明整文件暂存与取消暂存能力。
写入沿用同步、切换等仓库操作的目标范围，只接受授权的仓库入口（默认工作树），并与其他仓库写入共用写锁。
Client 仅在单选该 Git 工作树时开放操作。
整文件与逐行操作的写入目标均为 Git index。

- `scope` 决定方向。`unstaged` 与 `untracked` 执行暂存，`staged` 执行取消暂存。
  `path` 与可选 `oldPath` 是仓库相对路径。
  省略 `lines` 表示整文件操作。
- 目录与分组操作以 `files` 代替 `path`、`oldPath`、`fingerprint` 与 `lines`，
  `scope` 只能是 `unstaged`（暂存）或 `staged`（取消暂存）。 `files` 列出 1 到 1,000 项（两个状态分组上限之和），
  每项为 `{ path, oldPath? }`，路径不得重复；以 `/` 结尾的 `path` 表示整体暂存的未跟踪目录，
  只用于 `unstaged` 且不带 `oldPath`。
  Host 用一次 `git status` 核对已跟踪的改动，用一次 `git ls-files --others --exclude-standard` 展开未跟踪文
  件与目录， 任一项已不再是该方向的改动时返回 `stale-diff`，冲突文件与嵌套仓库返回 `staging-unsupported`，
  index 保持不变。 全部文件在同一个 index 事务内写入，暂存路径经 `git update-index --stdin` 传入，
  不受命令行长度限制。 只解析出一个文件时应答与整文件操作相同；多于一个时 `path` 是这些文件的共同父目录（带结尾 `/`，
  仓库根为空串），`fileCount` 是文件数，重命名计一个文件。
- Git 状态在截断文件分组前为同时有已暂存和未暂存改动的文件标记 `partiallyStaged: true`，供文件复选框显示混合状态。
- 合并视图按路径组织工作树文件。Git 文本比较的 `indexOid` 标识共享的 index 版本。
  两侧版本匹配时，Client 用 index 行位置对齐 hunk，共用上下文，并保留每行的源 scope 和 hunk 索引。
  重叠区域保留带标签的源 hunk。版本无法对齐或比较无法组合时，文件仍只有一个入口，展开后显示各自的比较结果。
- 支持逐行操作的 Git 工作区文本 diff 返回 `lineStaging: true` 和 `fingerprint`。
  通过行号悬停 `+`/`−`、行号列拖选 / `Shift+Click`、正文跨行拖选浮动按钮，或 hunk 标题文字按钮与 `s`/`u` 提交时，
  Client 提交该指纹及含对应行的 `lines: [{ hunk, line }]`。
  Host 也接受包含多行的请求。
  两项索引均从零开始，分别指向响应中的 `hunks` 和对应 hunk 的 `lines`，与界面行号和布局无关。
  合并视图按源 `origin.side` 在增删行标注 `data-stage-state`（`staged` 实色条、`unstaged` 虚线条）。
- 整文件操作支持二进制、符号链接、模式变化、删除及经 Git 状态验证的重命名。
  逐行操作适用于受支持的普通文件文本 diff，包括部分新增或删除。
  重命名、复制、模式变化、符号链接、子模块、二进制、超限或冲突 diff 不声明 `lineStaging`。
  未跟踪文本需由 Host 核对 UTF-8 内容与 Git diff 一致，可执行位遵循 Git 的 `core.fileMode` 设置。
- Host 在共享写锁内校验暂存目标。
  逐行操作重新读取文件 diff 并校验指纹和所选行，再以完整的 index 源 blob 构建补丁。
  源 blob 上限为 2 MiB，与 diff 输出和 Client 渲染上限分别校验。
  `git apply --cached` 在临时索引上校验原文。
  整文件与逐行写入共用同一 index 事务，在事务内核对受影响条目、`HEAD` 和索引锁。
  Client 在操作成功或收到 `stale-diff` 时刷新工作区状态与 diff，并沿用阅读锚点恢复。

### Git 索引撤销与重做

默认 Git 工作树的 `GET /api/vcs.status` 附带 `stageHistory: { undo, redo }`。
每个值为 `null` 或 `{ id, scope, path, lineCount?, fileCount? }`，说明对应方向的下一个操作；
目录与分组操作的 `path` 与 `fileCount` 与其应答一致。
Client 提交方向与当前记录 `id`，Host 在共享写锁内核对记录，拒绝其他面板已推进的历史位置。
操作完成后刷新状态与 diff；拒绝时保留历史位置与当前索引，面板显示具体原因。

- 每个工作树最多保留 32 条，Host 内存预算约为 1 MiB。
  只保留受影响的语义条目及用于验证的 `HEAD` 和仓库标识。
- Host 独占创建 Git 的 `index.lock` 后读取索引，将工作放在唯一的临时索引中，通过 `GIT_INDEX_FILE` 交给 Git。
  提交前再校验实际索引、锁和 `HEAD`，将锁原子重命名为索引。
  撤销和重做在锁内比较并更新目标条目，保留其他路径的索引改动。
  拆分索引在发布时可能转为完整索引，语义条目保持一致。
  Git 的索引锁约束索引写入，发布前另行复核引用和索引文件状态。
- 快照或恢复规则覆盖普通索引条目，包含文件模式和对象 ID。
  触及特殊标志或子模块索引条目时建立历史边界。
  仓库处于合并等未完成状态时，仍可暂存无冲突文件，成功写入后清空原历史。
  当前事务支持本地 `.git` 目录和经 Git 双向登记的链接工作树。
  远程执行环境、任意分离的 Git 元数据目录以及含稀疏目录条目的索引无法使用此事务。

撤销和重做的交互边界见 [工作区撤销与重做](DESIGN.md#工作区撤销与重做)。

### 全文读取

`vcs.file` 读出一个版本里一个文件的完整内容，供 diff 的空隙填充；`scope` 指出读哪个版本：
`worktree` 读磁盘上的工作文件，`index` 读暂存区的 stage 0 条目，`commit` 读 `rev` 的树，
`stash` 与 `stash-untracked` 读贮藏的 W 与 U 提交（贮藏没有 U 提交时返回 `missing`）。
路径经 `validateRelPath` 校验，必须恰好是一个文件：目录、Git 的子树与 Jujutsu 的 `tree` 返回 `400`。
修订号的规则与 `vcs.diff` 相同，不存在的提交或贮藏返回 `404`。 Git 读取不写 index。

- **Git 历史与 index**：`ls-tree -z -l <tree> -- :(literal)<path>` 或 `ls-files -z -s` 取出精确条目的模式、
  对象 ID 与大小，`cat-file blob` 读出内容。 子模块返回 `submodule` 与提交 ID，符号链接返回链接目标，
  超过 2 MB 返回 `oversized`。 内容在解码后按 `blob <n>\0` 重新计算对象 ID（SHA-1 或 SHA-256 仓库），
  与条目不一致说明不是 UTF-8，返回 `binary`。
- **Git 工作区**：拒绝任何一段为 `.git` 的路径；父目录经 `containPath` 解析，
  最后一段用 `lstat` 读取且不跟随链接，所以链接指向仓库外的文件也只报 `symlink`。 内容经 `readBytes` 限量读取，
  对象 ID 由 `hash-object --path=<path> --stdin` 计算，与 diff 文件头的工作区一侧一致。
  clean 过滤器改写内容时，返回的文本仍是磁盘上的文本，对象 ID 是过滤后的 ID，两者不能用来互相校验。
- **Jujutsu**。只接受 `commit` 与 `@` 或十六进制修订。
  共置树直接读取已记录的 `@`。纯工作区沿用 Host 最近一次快照，还没有快照时先做一次，并发读取共用。
  `file list -T` 取出精确条目的类型、对象 ID 与冲突标记，`file show` 读出内容；
  有冲突的文件返回 `conflict: true` 且不带对象 ID。 Jujutsu 不报文件大小，也不读链接目标。

diff 的新一侧对象 ID（`newOid`）来自 Git `--full-index` 与 Jujutsu `--git` 输出的 `index <旧>..<新>` 行。
Client 只在全文的 `oid` 以 `newOid` 开头时填空隙，
规则见[全文与 diff 必须是同一份内容](DESIGN.md#全文与-diff-必须是同一份内容)。
不一致时 `FileBody` 绕过缓存重读一次 diff 并重读全文，仍不一致时空隙行报告文件已变化。
全文缓存只保存不会在原键下改变的结果：对象 ID 与 diff 一致的文本，或提交与贮藏里的二进制、超大结果。

### 编辑工作区文件

`GET /api/vcs.edit` 打开一个工作文件，`POST /api/vcs.edit` 写回它（[edit.ts](src/node/edit.ts)）。
两者只作用于作用域内的仓库入口，带 `worktree` 的请求返回 `403 forbidden`。
Client 只在 `capabilities.fileEdit` 为真且所选节点是入口检出的工作区时请求它们；旧版 Host 不返回这个字段，
打开的文件随之只读。

- **路径。** 路径经 `validateRelPath` 校验，拒绝任何一段为 `.git` 或 `.jj` 的路径。
  父目录与文件都经 `containPath` 限制在仓库内，最后一段用 `lstat` 读取且不跟随链接。
  仓库可能始于作用域目录的上级，所以文件还必须位于作用域目录内，否则返回 `file-outside-scope`。
- **内容。** 读取上限是 `EDIT_MAX_BYTES`（512 KB），超过时返回 `file-too-large`。
  非普通文件、非 UTF-8 内容与混用换行符的文本返回 `file-not-editable`。
  编辑器只处理 LF，因此应答给出 LF 文本与 `lineEnding`，写回时由 Host 恢复原有换行符。
- **新鲜度。** `version` 是读取内容之前取得的文件版本。
  写回以 `replaceIfVersion` 作前置条件调用 `writeText`，版本不符时返回 `file-changed`，
  磁盘内容不变；其他写入失败返回 `file-write-failed`。
  写入成功时应答带上新的 `version`，编辑器据此接着改、接着保存，不必先重读文件。
- **刷新。** 写回在仓库写入锁内执行，不碰 index。 Git 只失效 `working`；Jujutsu 的工作副本提交会随下一次快照改变，
  因此同时失效 `history`。

### 整理工作区文件

`POST /api/vcs.files` 由 [file-ops.ts](src/node/file-ops.ts) 执行，
每个完成的动作在应答里带回撤销它的步骤，Host 不保存步骤列表。
共置仓的 `fileFacts` 固定操作读取，核对检出、整个索引和已记录文件的原始字节，枚举未记录路径后再复查。
移动、改名、删除和撤销移动调用这项检查。
新建和从回收站恢复沿用目标空缺检查，不启动 Jujutsu 命令更新检出。
删除把文件移进 `<元数据目录>/repo-atelier/trash/<id>/`，保留 7 天。
[file-trash.ts](src/node/file-trash.ts) 统一判断保留期。
后续删除会清理过期副本，移除工作树的最终检查只读将被移除的元数据。
Git 检查关联工作树自己的 Git 目录。
Jujutsu 的 `remove` 检查 `.jj`，`forget` 保留 `.jj`，两者都检查将被解除关联的共置 Git 目录。
保留期内的副本阻止移除。首批清单的读取上限为 256 KiB，仅返回仍有副本的安全相对路径样本。
无法核实、目录被重定向或条目无法识别时同样停止，过期条目不阻止移除。

客户端在移动、改名和反向撤销前检查所有目标及子路径的草稿。
`moveDrafts` 先校验整批映射，确认无冲突后再迁移。
等待写盘期间目标出现草稿时，整批草稿保留原位，步骤标记 `draftsStayed`，撤销时只移动磁盘内容。
文件树的冲突提示可直接打开目标草稿。
磁盘文件缺失时，编辑器用草稿恢复文本，保留复制和放弃操作，禁用保存及还原到磁盘版本。

未暂存的移动由 [moved-files.ts](src/node/git/moved-files.ts) 按 blob 配对。

已知限制与取巧之处：

- DSH 的文件端口只能写文本，所以目录、移动与删除在端口解析并限定路径之后直接使用 `node:fs/promises`。
- 元数据目录与工作区不在同一个卷时，删除会失败（`EXDEV`），文件留在原处。
- 被忽略的目录里的嵌套仓库不会被发现。
- 移动配对只看至多 500 个候选、每个 4 MiB、合计 32 MiB；超出的仍显示为删除与新增。
- 以 `-` 开头的路径被拒绝。
- Jujutsu 的内容搜索解析 `jj file search` 的输出，只在 0.48 上验证过。

### 目录读取与搜索

打开的文件层一次只读一个目录：`vcs.tree` 返回某个版本里一个目录的直接子项，
`vcs.tree-search` 在这一版本的全部路径里找子串。
`scope` 的含义与[全文读取](#全文读取)相同，`stash` 把贮藏的 W 与 U 两个提交合成一棵树，同名路径以 W 为准。
目录参数为空串或以 `/` 结尾的相对路径，`validateRelPath` 拒绝逃逸与 `.git` 段；
不存在的目录返回 `{ kind: 'missing' }` 而不是错误，Client 把它当作空目录，
记住的路径因此不发读取也不报错。 两条路由都只读：不写 index、引用与工作区，
Jujutsu 不新增操作（Host 测试在读取前后比对操作日志头）。

- **子项与目录链**：子项先目录后文件、按名字的码元顺序排列，一个目录最多列出 1,000 项，`total` 报告实际数目。
  只含一个子目录的目录逐层向下折叠，至多 16 层；`foldChains` 每轮为当层所有候选目录读一次子项，
  读不到（例如单轮输出超过 1 MB）就停在当层，列表照常返回。 折叠后的条目名写成 `docs/guide`，路径为最深一层。
- **Git 提交与贮藏**：`requireCommit` / `requireStash` 解析修订，
  `ls-tree -z -l <tree> [-- :(literal)<dir>…]` 一次读出多个目录的子项并按父目录分组；
  模式 `040000`、`160000`、`120000`、`100755` 分别对应目录、子模块（带提交 ID）、
  符号链接与可执行文件。 搜索对每棵树运行 `ls-tree -r -z --name-only`。
- **Git 工作区**：根目录经 `ctx.fs.resolve`、其余目录经 `containPath` 解析，子项用 `lstat` 读取且不跟随链接，
  32 个并发；`.git` 不列出，含 `.git` 的子目录列为子模块。 `check-ignore -z --stdin` 去掉被忽略的条目，
  被忽略的目录里有已跟踪文件（`ls-files --cached`）时保留。 搜索用 `ls-files --cached --others --exclude-standard`
  减去 `ls-files --deleted`，所以磁盘上已不存在的已跟踪路径不在结果里。
- **Jujutsu**：只接受 `commit` 与 `@` 或十六进制修订，
  读 `@` 的快照规则与全文读取相同。 `file list -r <rev> -T` 带 `root:"<dir>"` 前缀列出目录下的全部文件（模板含路径、
  类型、可执行、对象 ID 与冲突），再由 `listFromFiles` 折成子项与目录链；搜索用 `json(self.path())` 模板列出全部路径。
- **搜索**：不区分大小写的子串，文件名命中排在路径命中之前，返回前 200 条；最多扫描 100,000 个路径，
  超出或输出被截断时 `truncated` 为真，`scanned` 报告扫描数。

### 两个版本之间的比较

`vcs.compare` 回答一个文件从 `base` 版本到 `scope` 版本的改动。
面板[开着一个文件](DESIGN.md#打开文件)换节点时用它把阅读行带到新版本。
两个版本的写法与 `vcs.tree` 相同，可以相隔任意多个提交或分属不同分支，所以一次请求就能换算，不按提交逐段累积。
应答只有不带上下文的 hunk（`-U0`），足够换算行号；文件只在一侧、不是普通文件（链接、子模块、目录）时返回 `missing`，
二进制与超过 2 MB 的内容分别返回 `binary` 与 `oversized`。 比较只读，不写 index、引用与对象库。

- **Git**：每一侧先找到这个路径的普通文件：提交与贮藏用 `ls-tree -z -l`（贮藏先找 W，
  再找 U），工作区经 `containPath` 解析父目录并用 `lstat` 确认最后一段是普通文件。 两侧都是对象时直接
  `diff -U0 <旧对象> <新对象>`，对象 ID 相同时不运行命令；一侧是工作区时，用 `cat-file blob` 读出另一侧，
  经标准输入交给 `diff --no-index -U0 -- - <文件>`（参数顺序随方向），工作区一侧用绝对路径，不会被读成 `-`。
- **Jujutsu**：只接受 `commit` 与 `@` 或十六进制修订，`@` 的快照规则与全文读取相同。
  `diff --git --context 0 --from <旧> --to <新>` 读出 hunk；输出为空时用 `file list` 查新的一侧，
  区分“两侧相同”与“两侧都没有”。

## 核心数据形状

```ts
type RefKind = 'head' | 'branch' | 'bookmark' | 'remote' | 'tag'
// Git：HEAD 指向的当前分支带 current: true，分离头指针才单独出现 head
// Jujutsu：本地书签为 bookmark，远程书签为 remote（如 main@origin）
// Git 的远程跟踪引用额外带 remote 与 branch（如 origin + topic）；解析不出时为 undefined
type Ref = { name: string; kind: RefKind; current?: true; conflict?: true; remote?: string; branch?: string }

type CommitNode = {
  sha: string
  changeId?: string
  parents: string[]
  refs: Ref[]
  author: string
  authorTime: number
  committerTime?: number   // 活动与详情额外读取，毫秒
  subject: string
  workingCopy?: boolean
  empty?: boolean
  conflict?: boolean
}

type CommitDetail = CommitNode & {
  committer?: string
  message?: string
  files: FileEntry[]
}

type StashEntry = {
  sha: string              // W；用它标识贮藏
  selector: string         // 读取时的 stash@{n}；只供显示
  base: string
  index: string            // I
  untracked: string | null // 可选的 U
  time: number             // %ct，秒
  branch: string | null
  message: string
}

type ActivityEntry =
  | { kind: 'commit'; repo: string; time: number; commit: CommitNode }
  | { kind: 'stash'; repo: string; time: number; stash: StashEntry }

type ActivityAnswer = {
  entries: ActivityEntry[]   // time 为提交者时间，秒；repo 为规范化的仓库入口
  next: number | null        // 下一次读取的 until
  failures: { repo: string; error: { code: string } }[]
}

type StashDetail = StashEntry & {
  files: FileEntry[]       // U 的文件标记 status: 'U'、untracked: true
  staged: number          // 基底到 I 有差异的文件数
}

type StashBlock = 'operation' | 'dirty' | 'untracked-exists' | 'overwrite' | 'index-conflict' | 'conflict'
type StashCheck = {
  head: string | null
  baseIsHead: boolean
  block: null | { reason: StashBlock; paths: string[]; pathsTruncated: boolean }
}

type BranchInfo = {
  name: string | null
  oid: string | null
  detached: boolean
  unborn: boolean
  upstream: string | null
  ahead: number
  behind: number
}

type WorkingCopyInfo = {
  node: string
  commitId: string
  changeId?: string
  parents: string[]
  refs: Ref[]
  subject: string
  author: string
  authorTime: number
  empty?: boolean
  conflict?: boolean
  summary: { changed: number; added: number; deleted: number }
}

type FileEntry = {
  path: string
  origPath?: string       // 重命名/复制的源路径（请求 diff 时传为 oldPath）
  status: string          // M | A | D | R | U；未跟踪项为 U
  untracked?: boolean     // 未跟踪：diff 按新文件比较，行上不显示增删行数
  added: number | null
  deleted: number | null
  binary?: boolean
  directory?: boolean     // Git 未展开的未跟踪目录
  conflict?: boolean
}

type VcsHunk = {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]         // 保留 +/-/空格 前缀
}

type VcsFileDiff =
  | { kind: 'text'; path: string; before: boolean; after: boolean; hunks: VcsHunk[]; coarse?: boolean; lineStaging?: true; fingerprint?: string
      indexOid?: string     // Git：比较涉及的 index 版本
      newOid?: string }     // 新的一侧的对象 ID；Git 为完整 ID，Jujutsu 为 10 位缩写，全零时省略
  | { kind: 'binary'; path: string }
  | { kind: 'oversized'; path: string }
// Client 视图层在此之上另有 'loading' | 'missing' | 'error' 三种状态

type FileContent =
  | { kind: 'text'; path: string; text: string; lines: number; oid?: string; conflict?: true }
  | { kind: 'binary'; path: string; size?: number }      // 含 NUL 或不是 UTF-8
  | { kind: 'oversized'; path: string; size?: number }   // 超过 2 MB；Jujutsu 不报 size
  | { kind: 'symlink'; path: string; target?: string }   // 工作区与 Jujutsu 不读链接目标
  | { kind: 'submodule'; path: string; commit: string | null }
  | { kind: 'missing'; path: string }

type TreeEntry = {
  name: string              // 目录链为 'docs/guide'
  path: string              // 目录以 '/' 结尾
  type: 'dir' | 'file' | 'symlink' | 'submodule'
  executable?: true
  conflict?: true           // Jujutsu 的冲突条目
  size?: number             // Git 历史版本才有
  commit?: string           // 子模块记录的提交
}

type TreeListing =
  | { kind: 'dir'; path: string; entries: TreeEntry[]; total: number; truncated: boolean }
  | { kind: 'missing'; path: string }

type TreeSearchAnswer = { matches: string[]; scanned: number; truncated: boolean }

type VersionComparison =
  | { kind: 'text'; path: string; hunks: DiffHunk[] }   // 不带上下文行
  | { kind: 'binary' | 'oversized' | 'missing'; path: string }

type TurnHead =
  | { kind: 'branch'; name: string }
  | { kind: 'detached' }
  | { kind: 'unborn' }
  | { kind: 'workingCopy'; changeId: string | null }

type TurnSummary = {
  turn: number
  head: TurnHead | null
  changed: number | null
  added: number | null
  deleted: number | null
  graphs?: { path: string; name: string; files: number }[]
  /** 作用域与已列出仓库之外的改动；`files` 是宿主记录列表中的下标。 */
  outside?: { files: number[]; added: number; deleted: number }
}
```

## 上限

数据超限时返回 `oversized`、`truncated` 或截断提示；子进程超时或超限返回结构化错误：

| 项目 | 上限 | 执行位置 |
| --- | --- | --- |
| 单作用域初始仓库根 / 附加工作树数 | 默认 50，可配置为 1–1,000 或不限 / 50 | Host `discoverRepositories` / `groupRepositories` |
| 全景：每仓库检出 / 指针 | 51 / 2,000 | Host `overview.js` |
| 手动扫描：未登记仓库的列举深度 / 列举次数 / 仓库数 | 6 层 / 20,000 / 50 | Host `overview.js` |
| 贮藏列表（全景、历史首页与全部仓库）/ 检查及冲突路径 / 存放说明 | 200 条 / 50 条 / 1,000 字符 | Host `stash.js` / `stash-ops.js` / `handlers.js` |
| 栏的最小宽度：仓库 / 历史；分隔线 | 280 / 440px；5px | Client `columns.ts` |
| 仓库栏宽度；平铺请求全屏的宽度阈值 | 280–600px（默认 400）；窄于 900px | Client `state.ts`、`RepoAtelier` |
| 平铺每列历史 / 并发读取 | 300 个提交 / 4 | Client `useTileHistories` |
| 仓库发现标记检查 / 配置文件 / 每组配置路径 | 1,000 项 / 64 KiB / 50 项 | Host `repositories.js` / `repository-config.js` |
| 批量同步与批量抓取仓库并发数 | 1–6（默认 4，工作区可配） | Client `batchSync.ts`、Host `repository-config.js` |
| 工作树状态读取并发 / 一次历史请求的工作树数 | Git 4、Jujutsu 1 / 51 | Client `RepoAtelier` / Host `log` |
| Jujutsu `.jj/repo` 路径链接 | 16 KiB | Host `jjCommonDirAt` |
| 每组状态文件数（Git）/ 单提交或贮藏详情文件数 / 未跟踪目录展开条目数 / 本地分支列表 / 远程列表 | 各 500 | Host `status` / `commit` / `stash` / `untracked` / `branches` / `remotes` |
| 单文件 diff 输出 / 渲染行数 | 2 MB / 5,000 行 | Host `diff`、Client `FileDiff` |
| “全部展开”的 diff 预算 | 单文件 1,000 行；单节点累计 20,000 行 | Client `budgetFolds`、`expandedFileFolds` |
| 全文读取 / 二进制探测 | 2 MB / 前 8,000 字符 | Host `node/content.js` |
| 可编辑的文件 | 512 KB | `core/edit.js` |
| 空隙一步展开 / 展开的上下文 | 20 行 / 计入单文件 5,000 行渲染上限 | Client `diff/context.ts`、`FileDiff` |
| 改写行的比较：一对行的词数乘积 / 一处改动的行数乘积 | 40,000（超过时中间整段算一处改动）/ 1,024（超过时按位置配对） | Client `diff/inline.ts` |
| 整文件的上下文 | 计入单文件 5,000 行；打开的文件连同改动行按阅读顺序合计 20,000 行 | Client `wholeFileRanges`、`wholeStreamLimits` |
| 全文缓存 / 记住的展开区间 | 200 份、合计 1,600 万字符 / 每文件 64 段、每节点 200 个文件 | Client `detail/content.ts` / `diff/context.ts`、`state.ts` |
| diff 请求并发 / 视口预载距离 / 结果缓存 | 4 个并发 / 800 px / 最近 300 条 | Client 请求队列与缓存 |
| 目录子项 / 目录链折叠 / 单轮折叠输出 | 1,000 项 / 16 层 / 1 MB | Host `core/tree.js`、`node/git/tree.js` |
| 路径搜索：扫描 / 结果 / 查询长度 | 100,000 个路径 / 200 条 / 200 个字符 | Host `core/tree.js` |
| 文件层：记住的目录 / 目录读取并发 / 目录与全文缓存 | 500 个 / 4 个 / 各 200 份（只存提交与贮藏） | Client `detail/browse.ts`、`detail/listings.ts`、`detail/version-file.ts` |
| 编辑器：一次着色 / 两份文本的比较 | 5,000 行 / 扫描上限 1,000、100 ms，超过时整段算一处改动 | Client `editor/codemirror.ts` |
| 历史分页 / 最多加载提交数 | 300 条/页，最多 10,000 条 | Host `log` |
| 全部仓库分页 / 累计条目 / 并发读取 / 记住的展开活动 | 默认 200、可请求 1–300 条，已读的同秒条目一起返回 / 10,000 条 / 4 个仓库 / 200 个 | Host `activity`、Client `useActivity` / `state.ts` |
| 全部仓库的页边界 | Jujutsu 先取拓扑上的前 N 条，Host 再按时间排序；时间与拓扑不一致时是近似页。 Git 的 `--date-order` 同样将子提交排在父提交前，回拨时钟可能影响取样。 单个仓库同一秒超过 N 个提交时，游标会跳过未读到的同秒提交。 | Host Git / Jujutsu 后端与 `mergeActivity` |
| 单会话保留的轮末头指针 / 客户端空闲轮次摘要缓存 | 2,000 轮 / 500 条 | Host `TurnTracker`、Client `turn-summary` |
| 单条后端命令 | 30 s 超时（远程抓取与推送 120 s，含钩子），stdout 8 MB，stderr 尾部 16 KB，终止宽限 2 s | Host `CommandRunner`、`node/git/sync.js`、`node/git/branch-ops.js`、`node/git/tag-ops.js`、`node/git/commit-ops.js` |
| 同一子进程服务上的 Git 作业 | 最多 8 个尚未确认退出的作业，另有 256 个排队名额 | `node/process-jobs.js` |
| Jujutsu 快照频率 | 单选会话所在共置树时每次打开面板检查并尝试记录一次，手动刷新和回合结束只读。纯工作区手动刷新每棵勾选树一次，有变更的 Agent 回合快照所在工作区 | 会话面板、Jujutsu 后端与 Host 订阅 |
| 加载轮廓与进度线的淡入延迟 | 180 ms（`--vcs-skeleton-delay`） | Client `styles.css` |
| 转动图标：巡航周期 / 起转 / 收尾滑行 | 900 ms 一圈（减少动效 2,400 ms）/ 加速 90° / 250–1,000 ms | Client `turning.js` |
| 滑动箭头：一程 / 位移 | 900 ms，停止时滑完当前一程（减少动效时不动）/ 3 个图标单位 | Client `turning.js` 的 `slideFrames`、`ui.tsx` 的 `Sliding` |
| 活跃仓库的本地提交窗口 | 14 天（`ACTIVE_DAYS`） | Client `overview/model.ts` |
| 缓存工作区 / 单工作区缓存仓库 | 宿主决定 / 16 个 | Client `createWorkspaceCache` |
| 缓存日志提交 / 跨仓库活动条目 | 600 条 / 300 条（超限保留分页游标） | Client `workspace-cache.ts` |
| 单仓与全仓后台重验新鲜窗口 | 1.5 s / 20 s（存在脏标记时跳过窗口立即重验） | Client `SINGLE_REPO_FRESH_MS` / `WORKSPACE_SWEEP_FRESH_MS` |
| 进度线淡出 | 240 ms（`PROGRESS_FADE`） | Client `HistoryHeader.tsx`、`styles.css` |

变更树当前一次渲染全部可见行，仅按需加载 diff 本体；滚动、按键与卡片加载只重画相关的行，不重画整棵树，
见[图布局与变更树管线](#图布局与变更树管线)。

## 面板构建、宿主接口与状态

### 构建

[构建工具](scripts/build.mts)把 `src/` 逐文件编译到 `dist/`，不做打包：

| 源码 | 产物 | 形态 |
| --- | --- | --- |
| `src/**/*.ts`、`src/**/*.tsx` | `dist/**/*.js` | ES 模块，esbuild 转译，相对 `.jsx` 说明符改写为 `.js` |
| `src/**/*.css` | `dist/**/*.css.js` | 默认导出样式文本的 ES 模块，`.css` 说明符改写为 `.css.js` |
| `src/**/*.ts(x)` | `dist/**/*.d.ts` | `tsc -p tsconfig.build.json` 生成的声明 |

`dist/` 因此能被 Node 与任意打包器直接加载，不需要 CSS loader。 `--check` 在临时目录重建并逐字节比对 `dist/`。
`tsc -p tsconfig.json` 以 `strict` 检查 `src/` 与构建脚本。 Node 原生擦除 `test/*.test.mts` 的类型，
测试从 `dist/` 导入模块，[键盘测试](test/keyboard.test.mts)用 esbuild 在内存里编译 `.tsx` 组件。

八种界面语言的原始词条保存在 `src/react/locales/own/{zh,en,ja,es,fr,de,ru,pt}.ts`，
由 `src/react/locales/{zh,en,ja,es,fr,de,ru,pt}.ts` 各自叠加在 `@miorin/workspace-repositories/react/locales/<lang>` 之
上单独默认导出（供 `./react/locales/<lang>` 按语言分包），再由 `src/react/locales.ts` 汇总为 `DICTIONARIES`；宿主的词条
查找只需做扁平 `{name}` 插值。 需要按数量变化词形的键以 CLDR 复数类别后缀（`.one` / `.few` / `.many` / `.other`）存放，
由 `format.ts` 的 `formatPlural` / `pluralKey` 按 `Intl.PluralRules` 与各语言提供的类别集合（`PLURAL_CATEGORIES`：
`zh`/`ja` 为 `other`，`en`/`de`/`es`/`fr`/`pt` 为 `one`/`other`，`ru` 为 `one`/`few`/`many`/`other`）选键并格式化数字，
未声明的类别（如 `es`/`fr`/`pt` 面向简写词的 `many`）回落到 `other`。
CSS 类名统一使用 `vcs-` 前缀。

### 宿主接口

`<RepoAtelier>` 按作用域渲染一个面板，宿主经属性与几个模块级辅助对象与它交互：

- **属性。** `scopeId`（作用域身份，也是状态存储键的一部分）、`t`、`locale`、`visible`、`focusRequest`、
  `presentation`（窗格是否全屏或浮动，以及请求全屏的回调）、`turnGraph`（从一轮改动导航到候选仓库）、
  `refreshShortcut`（宿主发送 `refresh` 面板命令的按键，`ShortcutHint` 即 `{ keys, aria? }`）、
  可选的 `cache?: WorkspaceCache`、`workspaceKey?: string | null`、`activityAt?: number | null`、`refresh` 与 `onTitleChange`。
- **回合导航。** 面板完成仓库发现并处理导航，或用户主动选择仓库取消等待时，按修订号调用一次 `turnGraph.onConsumed?.()`。
  宿主据此在下次挂载时跳过已处理的导航，保留仍在等待发现的请求。
- **工作区共享数据缓存。** `createWorkspaceCache({ createStore })` 将容量管理、
  作用域与目录映射、相同请求合并交给宿主注入的存储。
  仓库发现、只读状态和历史页分别用资源名及读取参数合并。
  Jujutsu 的显式快照单独串行执行。
  面板按规范化工作目录 `cwd` 保存纯数据快照（仓库目录、全景、跨仓活动、平铺各列历史、
  最近仓库的状态与首页历史、共享 `diffCache`/`detailCache` 以及单调递增的 `manual`/`background` 修订号），
  以别名索引支持新作用域第 0 帧命中；UI 几何与滚动位置仍按 `vcs:<scopeId>` 独立存在 `sessionStorage`。
  宿主可在窗口失焦、文档隐藏、断线时调用 `markAllDirty`，在恢复时更新 `refresh`。
  传入 `refresh`（初始为 `null`）时，面板只监听仓库事件流。
  宿主将焦点、可见性、活动与重连事件转为递增的修订号，`reason` 仅为 `manual` 时允许纯 Jujutsu 工作区快照。
  省略此属性时，面板自行观察焦点与文档可见性。
  `activityAt > sweptAt` 或 `markDirty`/`markAllDirty` 标记的变化均会触发重验。
  重显挂载时按分级 SWR 决定只重验当前焦点仓（`>= 1.5 s`）或全仓后台重验（脏或 `>= 20 s`），后台追赶复用 `ProgressLine`，
  `no-cwd` 错误时定向摘除条目，跨仓阅读交接保留共享 `diffCache`/`detailCache` 并第 0 帧水合目标仓。
  DOM、SSE、`fs.watch` 与自动抓取仍随面板隐藏或卸载立即释放。
- **页签标题。** `tab-title.ts` 的 `buildTabTitleSnapshot` 产出当前视角、仓库、头指针、改动与领先/落后计数，
  面板挂载期间经 `onTitleChange` 发布；`createTabTitleStore` 是按作用域隔离的内存快照表，
  `fallbackTabTitleSnapshot` 在正文尚未挂载时从 `sessionStorage` 恢复视角，`formatTabTitle` 生成标签与悬停提示。
- **面板命令。** `sendPanelCommand(scope, 'overview' | 'tile')` 按作用域投递切换仓库栏或平铺的命令，
  面板尚未挂载时命令等它订阅。
  `clearPendingPanelRequests(scopeId)` 丢弃未送达的命令与阅读交接，省略参数时清空全部队列。
  作用域永久移除后，宿主调用 `cache.dropScope(scopeId)`、
  `clearPanelState(scopeId)` 与 `tabTitles.drop(scopeId)` 清理该作用域。
- **回合摘要。** `createTurnSummaryStore` 按 `(scope, turn, seq)` 读一次 `vcs.turn`，
  已解析结果按 LRU 缓存，`404`/`400`/`409` 记为缺失不再重复请求。
  `outside` 超出整轮合计时按无效丢弃，横幅退回整轮统计。
- **错误隔离。** `ViewErrorBoundary` 捕获渲染错误后展示重试页，把时间、
  错误与截断至 12,000 字符的调用栈写入 `sessionStorage` 的 `vcs:last-error`，重试时保留原状态重新挂载。
- **焦点。** 面板在首次或恢复可见、窗口 `focus` 与文档 `visibilitychange` 时经 `canClaimFocusFrom` 确认焦点闲置、
  没有外部输入框、其他窗格或模态遮挡，再把焦点放到当前活动停靠点（`timeline` 或 `tree`）。

### 状态持久化与锚点恢复

作用域状态保存在 `sessionStorage` 的 `vcs:<scopeId>`，包含 `repo`、`worktrees`、`node`、
`nodeChosen`、`expanded`（选中的一步是否展开，默认 `true`）、`ref`（默认 `all`）、`dirs`、
`collapsed`、`folds`、`context`（行键到新一侧行号区间）、`anchor`（`{ key, offset }`）、
`treeDirs`（文件树里打开的目录，以 `/` 结尾）、`split`、`wrap`、`cursorInView`、
`wholeFile`（默认 `false`）、`mergeStaging`（`wrap`、`cursorInView`、`mergeStaging` 均默认 `true`，
只有显式 `false` 才关闭）、`timelineScroll`，以及排版 `layout`（`repos` / `history` / `tiles`，
`null` 表示待首次列举由 `resolveLayoutDefault` 按仓库数决定）、`overviewWidth`（仓库栏宽度，280–600，默认 400）、
`reposOrder`（默认 `attention`，保留已保存的 `directory`）、批量左键动作 `batchMode`（默认 `sync`，
只接受 `isBatchSyncMode` 认可的四种，`pull-rebase` 与未知值回到默认）与展开的窄条 `tileExpanded`。
平铺是排版的一个取值，不另设开关。批量范围不在这里：它保存在工作区的 `.dsh/repo-atelier.json`，
面板从 `vcs.repositories` 的 `batchScope` 与 `configRevision` 读取，旧会话存储中的同名字段按未知字段丢弃。
旧版的 `reposFolded`、`historyFolded`、`sidebarWidth`、`twoColumns`、`overview`、`tiled`、`overviewBeforeTile`、
`tileOrder`、`detailView`、`browse`、`follow` 与 `wholeFiles` 按未知字段丢弃，不做迁移。
`listFilters` 保存仓库列表搜索、规则与状态筛选，`overviewScroll` 保存纵向滚动偏移。
恢复时丢弃已过期的回合筛选。全部仓库另保存 `timelineScope`、选中行 `activitySelected`、该行条目身份 `activityEntry`、
活动展开集 `activityExpanded` 与时间线滚动偏移 `activityScroll`。 发现结果少于两个仓库时回到单个仓库。
切换仓库时，`perRepoRef` 在内存按仓库保留勾选、选中节点、历史范围、详情锚点与展开状态；
`treeDirs` 也按仓库保留，回到仓库时无论选中哪个节点都恢复，`nodePatch` 换节点时同样保留它。
打开的文件与各文件的阅读行只留在内存里，见[打开的文件](#打开的文件)；草稿单独保存在 `vcs-draft:` 前缀的键下。
`repositoryScrollRef` 单独保留各仓库时间线的滚动偏移；恢复时重读之前已加载的历史页，让偏移仍有对应的内容。
页签身份与右侧栏布局由宿主的 `sidebarRight` 存储按会话保存，应用重启后恢复；面板自己的阅读状态单独保存。

`repo` 保存仓库入口。 `pickRepository` 保留仍可用的入口；入口消失时先找包含作用域目录的仓库，再取发现列表第一项。
`worktrees` 保存当前仓库勾选的路径。
恢复时只保留目录仍可用的项，选集为空则回到入口树。 Git 工作区行与 Jujutsu 工作副本提交都可用 `worktree:<path>` 选中。
旧的单工作区节点 `worktree` / `@` 在恢复时归一为对应的工作树节点。 工作区状态和 diff 分别按根路径加载；
详情跨工作树切换时取消旧目录展开请求并重置目录阅读状态，避免串用同名文件和目录。

`folds` 只为用户显式操作过的文件保存布尔值：空记录表示文件全部收起，也就是详情的默认形态。
行键前缀白名单为 `staged|`、`unstaged|`、`merged|`、`merged-dir|`、`commit|`、`stash|`、
`stash-dir|`、`stash-untracked|`；`sanitizeState` 在读取时丢弃未知字段与旧版遗留的 `untracked|` 键。 仓库范围、
仓库勾选与时间线分组的旧字段也按未知字段忽略。
数据刷新、折叠全部文件或收起吸顶文件头时，统一先记录锚点行与行内像素偏移，重排后恢复；
锚点行未渲染时沿“文件行 → 父目录链 → 分组行”降级。
重新打开面板时，若锚点在展开的文件内，先定位文件行，等正文渲染后再恢复行内偏移。
加载占位比正文短时保留原锚点。等待期间若用户滚动、按键或点击，取消这次定位。

历史栏头部（`HistoryHeader.tsx`）的标题行写当前仓库名或「全部仓库」；[仓库栏](#仓库栏与平铺)折叠时，
它开头是 `ColumnHeader` 的 `folded` 上下文，只写名称。
工具行右端用 `HistoryMoreMenu`（`.vcs-history-more` / `.vcs-history-more-menu`，
图标 `MoreIcon`）收纳手动刷新（纯 Jujutsu 工作区会快照），仓库栏折叠时在同一菜单提供「管理仓库」，
消除与同步图标的视觉撞车；宿主也可经 `sendPanelCommand(scopeId, 'refresh')` 直接触发刷新。
宿主传入 `refreshShortcut` 时，刷新项带 `aria-keyshortcuts`，
并在名称后以 `.vcs-menu-item-keys` 逐个 `<kbd>` 写出 `keys`；键帽文字由宿主按平台排好（含 Windows 的 `+`），
面板不拼接；`keys` 为空时不画。
工作树与本地分支合并为一个 `CheckoutPicker`（`.vcs-checkout-button` / `.vcs-checkout-menu`，不带下拉箭头），
并与当前仓库的 `SyncButton` 共处同一圆角细框分段胶囊（`.vcs-checkout-group`，中间由 `0.5px` 竖线分隔，
仅一方可用时自动退化为单段胶囊）：触发按钮按检出状态显示当前分支、只读工作树预览、
多工作树计数或 Jujutsu 工作副本与变更 ID（书签与冲突徽标紧随其后）。
菜单顶栏（`.vcs-picker-header`）放 `提交` 与 `.vcs-picker-range` 紧凑分段开关（单工作树 Git 为 `全部`/`仅 HEAD`，
其余为 `全部`/`仅所选`，均读写同一个 `ref`）；
偏离 `defaultRange` 时在 `.vcs-checkout-button` 上标出 `data-filtered` 并附带 `FilterIcon`。
顶栏下方依次是工作树区（`.vcs-worktree-section`，标题行含 `.vcs-worktree-create`「+ 新建」；
Git 单选默认工作树且仅有 1 棵不可移除工作树时省略复选行仅留标题行，
多棵时限高独立滚动）与本地分支区（`.vcs-branch-section`，仅 `branchSwitch` 可用时显示，
打开或切回单树时重读并保留上一份列表）。
Jujutsu 按工作树路径索引工作副本节点，将多个指向同一提交的工作区标记合并到该提交行，不生成虚拟节点。
头部菜单与 `RefActionsMenu` 共用 `useFloatingMenu.js`，统一处理外部指针按下、窗口尺寸变化、失焦退出与键盘移动。
菜单内部滚动不触发关闭，检出菜单也忽略外部滚动，以免勾选工作树或切换范围引起的时间线重排打断连续操作。
`RefActionsMenu` 在 `useLayoutEffect` 实测宽高后做视口边界夹紧并设最大宽度。

工作树、分支、远程分支、标签、提交与贮藏操作状态均收敛在 `useRepoActions.js`（由 `RepoAtelier` 持有），维护单一 `menu`、
单一 `dialog`、共享的 `disabledActions` 禁用文案与按仓库区分的 `inFlight` 单飞映射（切换仓库时不丢失原仓库写入态）：
弹窗自身写入中进行时传入 `busy` 锁定关闭，
同仓库存在其他写入时传入 `blocked` 只禁用确认并显示 `error.busy` 而不阻断取消；
同步写操作结束时在同一渲染批次先启动刷新再释放单飞锁，保持同步图标连贯转动。
`syncRepository(repo)` 同步任一已发现仓库，历史栏头部的 `sync()` 只是以当前仓库调用它；
同步结果的提示带 `domain: 'sync'`，供仓库行认出。
提交菜单打开前由 `reachableCommits` 与 `commitBranchRelation` 按已加载祖先关系裁剪不适用动作；
提交历史中的分支/远程分支/标签徽标与提交行、
历史栏头部的分支控件及展开的行里可交互的引用按钮（`RefBadge` `onRefActivate`，
补充时间线每行最多 3 个徽标、超出展示 `+N` 的限制）均只上报目标与焦点归还元素。
历史写入对话框从所选工作树的状态固定 `expected`，远程删除从时间线、详情或平铺入口固定所见的 `expectedTip` 和 `remote`。
确认失效时刷新并禁止旧对话框重发。切换重置模式只清除硬重置路径冲突，不解除接收方已变化的限制。
`RefBrowser` 与 `RefOperationDialog` 通过 `vcs.refs` 读取列表、候选和完整对象。
只有主动核对才读取 `vcs.remote-tags`。
从列表进入表单后保留隐藏的浏览器，取消时恢复筛选、远端快照和原行焦点。
确认失效、成功或部分写入后不复用旧列表。创建并推送标签在同一个面板写入状态下依次发出两次请求。
首次请求返回的新 `oid` 同时用于推送和失败后的单独重试。
首次推送在 `PublishDialog` 中单独读取 `publish=1` 预览，没有可确认的目标时只允许取消，
确认时把同一仓库和预览结果交给同步请求。
检出（含创建分支立即检出）、远程检出、分支切换与 Hard 重置成功后清空旧 `HEAD` 阅读状态；从贮藏创建分支同样清空。
上述操作均保留按仓库记住的 `treeDirs`。 `StashDialog` 按动作复用确认框；
取回预检随「恢复暂存状态」重读并取消旧请求，锁内检查拒绝时用返回的阻挡原因更新对话框。 存放后选中 `stash:<sha>`，
应用后选中默认工作区，丢弃正选中的贮藏时选中已加载的基底，或回到默认节点。
其他写操作保留当前阅读位置，若节点消失则由详情的 `onMissing` 回退。

### 图布局与变更树管线

- **时间线图布局**：行模型把勾选的工作树放在最前，贮藏按引用日志顺序放在各自基底紧上方，
  基底未加载时暂不插行。 行、图与键盘索引共用这份顺序；贮藏行以 W 的 ID 键定，同一个 W 只呈现最新的序号。
  `buildGraph` 按 `pass / goto / end` 遍历活动 lane，输出路径与节点坐标，与虚拟列表共用滚动容器渲染。
  虚线按 `kind` 区分工作区与贮藏，止于各自的 `HEAD` 或基底；同一基底的相邻贮藏共用一条虚线并画成菱形。
  提交第二父等真实祖先边只复用实线。
  分页追加时重算整图并按提交锚点恢复位置。
- **展开的一步**：一个列表里行高固定，时间线是一行的 `DEFAULT_ROW_HEIGHT`（28px），
  操作历史仍是两行的 `TWO_LINE_ROW_HEIGHT`（44px），由 `useTimelineNavigation` 的 `rowHeight` 选定，
  `TimelineRows` 再写进 `--vcs-timeline-row`，样式表里不另记一份。 唯一的例外是展开的行：
  它的第二行（`OPEN_ROW_EXTRA`，16px）与下面的一步合成一段空位，由 `history/rows.ts` 的 `RowGap`（哪一行、多高）表示。
  圆点因此始终画在行的头 28px 里，与说明齐平。 `rowTop`、`rowAt` 与 `stretchLane` 是仅有的换算：行号到像素、
  像素到行号，以及把经过空位的 lane 拉长；lane 在空位里直行，转向留在下一行，所以两行都与相邻时画法相同。
  `Timeline` 与 `ActivityTimeline` 都用 `history/TimelineRows.tsx` 画行、展开的一步与图，
  用 `useTimelineNavigation` 管理窗口、滚动与按键。
  - `ResizeObserver` 量出这一步的高度，加上第二行，同一帧写进列表的 `--vcs-open-room`，
    后面的行用 `calc()` 跟着下移，React 随后才用同一高度重画图与窗口，所以 diff 载入或折叠时行不会先错位再归位。
  - 行序或空位变化时，`useTimelineNavigation` 保住读者的位置：刚选中且看得见的行留在原处，
    否则保住视口第一行与行内偏移；读者正读着的一步收起时，它的行停在顶端；列表原本就在最顶端时留在顶端，
    新来的行因此直接可见。
  - `.vcs-timeline-step` 按空位绝对定位，与行是兄弟而不是子元素，所以历史重读时它不卸载。
    展开行 `.vcs-timeline-entry[data-open]` 与这一步的高度相同，行在其中 `sticky`。
  - 行右端的操作由 `detail/StepBar.tsx` 画。 它们要用 `DetailPane` 的状态，所以留在这一步里而不进行的 DOM：
    `.vcs-step-bar` 高度为 0，吸在行的下沿，操作从那里向上盖住行的右端，变更树因此紧接着行。
    它量出自己的宽度写进列表的 `--vcs-step-tools`，行的文字据此提前截断。
  - 展开的提交行与贮藏行把第二行（`.vcs-timeline-meta-open`）放在行按钮旁边而不是里面，
    徽标与 `CopyIdButton` 才能是真正的按钮；其余位置的单击与右键仍转给行。
  - `history/TimelineRows.tsx` 的 `RowLine` 画第一行，没有展开的行把右端的内容放进它的 `aside`。
    历史列表里没有增删行数、提交者与提交时间，`DetailPane` 读到后经 `onFacts` 以 `StepFacts` 交给展开的行。
  - 第二行允许换行，但高度只有一行，
    所以放不下的整项换到看不见的下一行。 `detail/UnlessInRow.tsx` 包住行下可能与行重复的事实：
    它在展开的行里找写着同样文字的元素，看那里有没有被截断或换走，
    行已写全就把自己设为 `hidden`，全部隐藏时头部不占高度。 每次渲染后都重新比较，
    行变宽变窄时由观察第一行（`.vcs-timeline-line`）的 `ResizeObserver` 触发。
  - `history/commits.ts` 的 `authorChanges` 找出作者变化的行；`history/AuthorAvatar.tsx` 用姓名算出首字母，
    颜色取自图的调色板，取到照片后换成照片。 照片由 `history/author-pictures.ts` 按仓库与姓名各取一次，
    读者的选择存在 `localStorage` 的 `repo-atelier.author-pictures`，对所有面板与窗口生效；关着时不发请求。
  - 变更树没有自己的滚动容器。 `detail/tree-view.ts` 的 `treeView` 给出它看出去的窗口：
    滚动的是 `.vcs-timeline-scroll`，偏移从树的顶端算起，高度减去吸顶的行。
    `ChangeTree` 的定位、翻页、锚点与光标跟随都只经这个窗口读写滚动。
  - 恢复滚动时，时间线只恢复到展开的行为止，行内的位置由变更树按自己的锚点恢复，两者不争同一个 `scrollTop`。
- **时间线、详情缓存与变更树请求调度**：
  `Timeline` 在虚拟窗口 `[first, last)` 之外额外保留 `focusRow` 挂载以防止大幅滚动丢焦，
  通过 `useLayoutEffect` 同步滚入选中行，并支持 `PageUp`/`PageDown`/`Home`/`End`；
  `.vcs-ref` 使用 `inline-block` 以保证长引用省略号生效，
  没有展开的行右端（`.vcs-timeline-aside`）让非 `HEAD` 徽标优先收缩，以保住 `HEAD`（上限 110px）、
  `+N` 与时间；行里收缩、换走或收进 `+N` 的徽标在展开后由 `.vcs-node-rest` 完整写出；
  `refs.ts` 的 `joinRefs` 把本地分支与指向同一提交的同名远程分支合成一组，`+N` 按组计数；
  对话框 `<select>` 采用 `appearance: none` 单行截断并配 `.vcs-dialog-select-caret` 居中箭头与右缘渐隐遮罩。
  `DetailPane` 用 `${repo}|${node}|${revision}` 键缓存提交与贮藏详情（`detailCache`，
  上限 `DETAIL_CACHE_LIMIT = 200`），避免反复切换节点重复请求。
  贮藏用 `stash:<sha>`，后台历史失效也推进其版本，以读到移动后的序号。 显式刷新历史或切仓时清空缓存。
  时间线工作区行与「未暂存」分组用灰色 `+N` 显示 `untrackedAdded`（`.vcs-untracked-stat`）。
  `0` 时隐藏灰标，无法取得完整行数时显示 `+…` 并在详情说明。
  灰标的悬停提示与读屏文本均说明行数口径。
  `untrackedTotal` 仍用于条目数，未跟踪目录按 Git 返回的条目算一项。
  变更树客户端将 Git 的 `untracked` 条目并入 `unstaged` 分组（可按需展开的未跟踪目录不参与单子目录链压缩），
  生成单一扁平行列表供渲染、roving tabindex 键盘导航与滚动锚点共用；文件默认收起，只有展开的行才请求 `vcs.diff`。
  发起请求时仍按条目自身的 `untracked` 标记还原 `scope`（工作区未跟踪项走 `untracked`，重命名带 `oldPath`）。
  贮藏只读且无分组行或暂存列：已跟踪与未跟踪文件分别走 `stash` / `stash-untracked`，都带完整的 W ID 作 `rev`。
  展开文件以 `<section class="vcs-tree-file" data-open>` 渲染为卡片（吸顶头部外框 `.vcs-tree-file-head-wrap`
  保留不透明底与暂存列，`flowTop` 按语义容器查找静态位置避免吸顶偏移干扰）。
  变更树的横向几何只在样式表里：目录、文件与加载行只写 `--vcs-level`（分组视图下为 `depth + 1`），
  样式表据此算出 `--vcs-indent` 与光标底左缘 `--vcs-pill-left`，
  暂存列宽 `--vcs-gutter` 由 `.vcs-tree[data-gutter]` 给出。
  行内容的左内边距、光标底 `::before` 的 `inset-inline`、
  卡片头框 `.vcs-card-head::before` 与 `.vcs-card-body` 的左右边距都取这组变量，
  因此展开不改动行本身的几何，卡片头框只在行下方绘制，不参与布局；
  变更树窄于 640 px（`SPLIT_MIN_WIDTH`）时将 `FileDiff` 的 `split` 置为 `false` 单栏渲染。
  暂存分组、整文件、左右对比、自动换行与光标留在视口始终是 `RenderMenu`（「渲染」）的复选项（`menuitemcheckbox`，
  `data-render-option`），放不下左右对比时该项说明受限的原因，菜单不随变更树滚动关闭。
  时间线的菜单由 `detail/DiffRenderMenu.tsx` 组成，
  放在 `HistoryHeader`（临时 Git 视图里是 `GitViewHistory`）的工具行末尾。
  它不在这一步里，所以经 `DetailPaneControl` 找展开的那一步：`preserveLine` 让会增减行数的选项留住正在读的行，
  `toggleStageLayout` 带着折叠状态与位置换到另一种暂存分组；没有展开的行时直接写入偏好。
  `DetailPane` 反过来用 `onSplitFits` 报告宽度是否够左右对比，用 `onStat` 报告增删合计，由行写在标题后面。
  改写行的画法是其后的一组单选项（`menuitemradio`，`data-diff-style`），写入 `diffStyle`。
  `diff/inline.ts` 是与 React 无关的纯函数：`compareLine` 把两行切成词，按最长公共子序列对齐，再把夹在两处改动之间、
  比两者都短的不变文字并进改动；`isLocalChange` 以 `LOCAL_KEPT_MIN`（0.5）与 `LOCAL_PLACES_MAX`（3）判定局部；
  `pairRewrites` 用动态规划选出保留文字最多且不交叉的配对，`inline` 画法再把剩下的行依次配对。
  `FileDiff` 的 `unifiedRows` 把每个 hunk 排成普通行与改写行，左右对比仍走 `splitRows`。
  改写行按片段从新旧两行各自的语法着色里切出词元（`sliceSpans`），所以并行后着色与分行时一致；
  它的两个行号格各有一个按钮，`data-stage-line` 写两个以空格分隔的键，点击任一个都一起写入两半。
  删去的文字以 `user-select: none` 排除在复制之外。
  整文件由「渲染」菜单的 `wholeFile` 决定，对所有打开的卡片生效。
  `FileBody` 把整文件会补上的上下文行数报给 `ChangeTree`（`wholeFileRanges` 先保留读者展开的区间，
  再按从小到大补整段空隙，不超过单文件上限），`wholeStreamLimits` 按阅读顺序累计打开文件的改动行与这些行数，
  超过 20,000 行的文件只显示 hunk 并带 `context.wholeStream` 说明；这一预算对所有打开的文件生效，
  「全部展开」只是让它最常被用到的情形。
  切换整文件或改写行的画法前，`preserveLine` 记下屏幕上第一条 hunk 行（没有时取第一条展开行或空隙行）与光标所在的行，
  渲染后按同一元素、新一侧行号（`data-diff-new`、
  `data-gap-start` / `data-gap-end`）或删除行的旧行号（`data-diff-old`）找回它们，
  把前者放回原来的屏幕位置，把光标放回后者。
  展开文件由 `IntersectionObserver` 入队请求，离开视口时经 `AbortController` 取消。
  远离视口的未加载卡片只保留估算的高度，接近视口时才画加载轮廓，看不见的轮廓因此不播放动画。
  文件是否接近视口、光标在哪一行、正在读哪一行、文件能否读成整文件，这四项逐行的事实随滚动、按键与加载频繁变化。
  它们存在 React 状态之外（`detail/marks.ts` 的 `RowSet` 与 `RowPointer`），
  行按钮与卡片经 `useRowMark` 只跟随自己那一行，所以一次变化只渲染相关的行和卡片。 `useRowMark` 在布局副作用里开始跟随：
  树在同一次提交的布局副作用里放置光标，`useSyncExternalStore` 到被动副作用才跟随，第一帧可能标错行。
  `FileBody` 用 `memo` 挡住树自身的渲染，所以各卡片共用同一个写入回调，由 `runStageRef` 转到最近一次渲染的 `runStage`；
  `reportWhole` 只在上报改变了受行数预算限制的文件时才让树重新渲染。
  `.vcs-diff-surface` 启用 `container-type: inline-size`，
  非折行 hunk 标题以 `position: sticky; left: 0; width: 100cqi`（左右对比 `50cqi`）贴齐可视卡宽，
  避免含超长行时聚焦 hunk 将视野横向拖离行号列；空隙行同样贴齐可视卡宽。
  `↑` / `↓` 或 `j` / `k` 沿一条纵向列表移动：分组、目录、文件行与展开文件的 diff 停靠点（`data-diff-stop`：
  hunk header、空隙行，以及值为 `line` 的每一行——合并视图的行、左右分栏各侧的行、
  折行分栏的整行容器与展开的上下文行）共用同一光标。 `diffStops` 按文档顺序收集停靠点并跳过右栏，
  左格代表整行；点击或聚焦右格时 `stopIndexOf` 先按元素、再按同一纵坐标换算到左格的序号，
  `SplitColumns` 在聚焦一格时给另一栏同序号的行加 `data-diff-peer-cursor`。
  光标按停靠点计数，暂存与刷新恢复按 hunk 计数，二者在 `ChangeTree` 里换算。
  `focusStop` 的 `reveal` 只在目标离开视口时最少量地滚动，
  `align` 把目标放到吸顶区下方：逐行移动与进入文件用前者，离开文件到下一行、
  `[` / `]` 与 `End` 用后者。 `keys.ts` 的 `movement` 只认不带 Shift 的方向（字母按小写读，Caps Lock 不改变步幅）；
  `pageStep` 把 Shift 加 `↑` / `↓` 或 `j` / `k` 以及 `PageUp` / `PageDown` 读成翻页，`changeStep` 读 `[` / `]`，
  `rowStep` 读 `{` / `}`，括号都按打出的字符读。 `moveChange` 只停在打开文件的 hunk header 上。
  `movePage` 把视图滚动视口高度减两行，光标的目标是原位置加同样的距离：向下取目标处或以上最近的停靠点，
  向上取目标处或以下最近的停靠点，均匀的行距下 `K` 因此落回 `J` 出发的行；
  视图到头时光标仍走完全程，同一停靠点时退为移动一步。
  `wheel` 与 `touchmove` 把最近一次输入记为滚动，
  此后的 `scroll` 帧里 `keepCursorInView` 只在光标停靠点的第一行离开吸顶区下沿到视口底部之间时移动它：
  从上方滚出取吸顶区下沿处或以下最近的停靠点，从下方滚出取底部上方一行处或以上最近的停靠点，
  查找与翻页共用 `stopAtLine`。 `cursorInView` 为 false 时不移动光标，
  它和 `wrap` 一样存在会话状态里，只有明确的 `false` 关闭。
  停靠点设 `tabIndex=-1` 以便程序聚焦但仍沿用行的 roving tabindex（整棵树只占一个 Tab 停靠点）；
  空隙行上 `Enter` / `Space` 展开整段，展开后焦点留在同一序号的停靠点；在可暂存工作树中，
  `FileDiff` 经 `onRegisterHunks` / `onRegisterSelectionClear` 向 `ChangeTree` 注册 hunk 操作与选区清理回调（`FileBody`
  在合并视图多源退化时按序拼接），`s` / `u` 既作用于当前聚焦的分组/目录/文件行，也直接作用于当前聚焦的 hunk，
  并在刷新后优先恢复到同文件当前或相邻 hunk 标题；第 0 行按 `↑`/`k` 或 `{` 把树的窗口滚回 0 查看提交信息；
  `{` / `}` 只按树行移动，`Home`/`End` 跳到首尾并对齐光标与滚动；行级操作经 `onRegisterLines` 注册：
  每个 `FileDiff` 交出一份 `LineCommands`（`owns` 判断元素属于哪次比较，`rowOf` 读行序号，
  `writable` / `write` 按方向写一段行，`select` 画出键盘选区），`FileBody` 按来源顺序拼成列表。
  一个文件可能同时画出暂存与未暂存两次比较，行序号各自从 0 开始，所以总是按元素找对应的 `LineCommands`。
  行上的 `s` / `u` 写入前在 `lineWriteRef` 记下起点停靠点与方向，`runStage` 据此把恢复目标设为 `stop`；
  刷新后光标先停在原序号，`registerLines` 收到另一次比较（4 秒内）时再移到从该序号起第一处仍可按同一方向写入的行。
  `v` 模式的状态是 `rangeRef`（文件、起点序号、`SpanSide`），光标就是选区的活动端；每次按键前确认起点所在的比较仍在，
  `select` 以 `range` 模式画出选区，写入后退出。 行号列的拖选与 `Shift+Click` 经 `onLineRange` 报告起点与终点元素，
  `ChangeTree` 据此进入同一模式；比较重置或清空选区时 `FileDiff` 报告 `end`。 模式中滚动不同步光标。
  `→`/`l` 在已展开文件上进入首个 hunk，`←`/`h` 先收起展开文件再回到时间线，`Esc` 先清空行选区再返回时间线。
  滚动或点击 hunk 与无选区 diff 正文时同步光标、焦点与吸顶阅读位置；横向滚动保持 `overflow-x: auto` 零跳动，
  通过默认透明滑块与 `:hover` / `data-h-scrolling` 仅在悬停或横滚时显露滚动条。
  键盘匹配排除 `AltGraph`，保证需要 AltGr 输入括号的键盘布局可用。
- **打开入口**：`DetailPane` 收到 `files`（`FileLayer`）且仓库声明 `browse` 与 `contentRead` 时，
  才提供卡片的「打开」、行右端的「文件」、`f`、`/` 与双击。 `canOpen` 排除删除的文件与目录。
  `ChangeTree` 的 `openTarget()` 给出光标所在的文件与新一侧行号：diff 行取 `data-diff-new`，
  空隙取第一条隐藏行，删除行取它上方最近的一行。
  `DetailPane` 先把这一行记进阅读行，再打开文件，所以打开与换到另一个版本走同一条定位路径。
- **提交菜单的新工作树**：`commitActions` 在 `worktree` 为真（Git、`worktreeCreate`）时追加 `checkout-worktree`，
  它的 `dialogKind` 为 `null`：`useRepoActions` 打开工作树新建表单并传入 `detach: <sha>`，
  `WorktreeDialog` 以分离 `HEAD` 与该提交为初值，确认与写入走原有的 `vcs.worktree` 路径。
- **栏布局**：`columns.ts` 的 `columnLayout` 是纯函数：输入面板宽度、排版（`layout`）、
  正在读的栏（`reading`）与仓库栏宽度，输出要画的栏与宽度，`null` 表示占余下的宽度。 `LAYOUT_COLUMNS` 列出每个排版的栏，
  `layoutWidth` 是它们 `COLUMN_MIN`（280 / 440）之和；面板窄于它时只画正在读的一栏，
  否则仓库栏保持自己的宽度，直到历史栏将窄于最小宽度为止；宽度为 0（首次测量前）时画排版的全部栏。
  `RepoAtelier` 只为 `layout` 与 `reading` 保存状态：选中仓库把 `reading` 推向历史栏，
  排版菜单的「当前显示」与时间线上的 `←` 拉回仓库栏；不为对话输入框预留底部空间。 每栏 `overflow: clip`，
  面板不横向卷动。
  `ColumnHeader` 画两行头部：`.vcs-column-title-row` 由 `--vcs-header-height`（默认 44px）定高，
  依次是 `folded` 上下文（折叠或被盖住的名称，纯文字）、`subject` 与 `layout`；
  `.vcs-column-tools` 由 `--vcs-tools-height`（默认 36px）定高，`tools.start` 靠左、
  `tools.end` 靠右。 `ProgressLine` 画在两行之下。
  `LayoutMenu` 由 `RepoAtelier` 只交给最右可见栏的标题行，图标（`LayoutIcon`）画出当前排版；
  `chooseLayout` 进出平铺时沿用 `setTiled` 的动效，其余排版直接写入 `layout` 并读它的第一栏。
  面板窄于所选排版时，菜单另列 `reading` 组，选中即读那一栏。 仓库就在作用域根目录时，
  `folded` 省去仓库栏，免得作用域与仓库同名写两次。
  `layout` 为 `null` 时，第一次列举到两个以上仓库取 `repos` 并把焦点放在列表上，否则取 `history`。

### 打开的文件

[「文件」](DESIGN.md#打开文件)是盖在整个历史栏上的一层，时间线与变更树一直挂在下面，
所以返回时折叠、滚动与光标不需要另行保存和恢复。
变更树在时间线的行里，这一层却要盖住它外面的整个框，所以 `DetailPane` 不自己画它，而是交给框：
`detail/CodeFrame.tsx` 的 `createCodeFrame` 建立一个小的外部存储，`DetailPane` 用 `show` 放进或撤走这一层，
`<CodeFrame>` 画出原有内容与这一层，并在盖住时把原有内容设为 `inert`。
没有用 `createPortal`，因为面板只依赖 `react`，不依赖 `react-dom`。
这一层比打开状态晚一次提交才撤走，所以 `DetailPane` 等 `covered()` 为假后再把焦点放回树里。
分工如下：

| 模块 | 负责 |
| --- | --- |
| `RepoAtelier` | 哪个文件开着（`opened`）、各文件的阅读行（`readingLines`）、能否写入（`FileAccess`） |
| `detail/DetailPane.tsx` | 从变更树打开，返回时落到行、卡片或某一处改动 |
| `detail/CodeFrame.tsx` | 把这一层画在整个历史栏上，盖住时停用下面的内容 |
| `detail/FilePane.tsx` | 头部、按键、两列与窄面板的轮换（按自己量出的宽度） |
| `detail/FileFinder.tsx`、`detail/FileTree.tsx`、`detail/file-tree.ts`、`detail/listings.ts` | 文件名与内容搜索、文件树、树的行、目录读取 |
| `detail/useFileOrganizer.ts`、`detail/organize.ts`、`detail/DeleteFilesDialog.tsx` | 整理文件的命令与撤销、纯逻辑、删除前的确认 |
| `detail/FileView.tsx`、`detail/version-file.ts` | 读取全文与改动标记，处理草稿、保存与磁盘变化 |
| `drafts.ts` | 整个窗口共用的草稿 |
| `editor/editor.ts`、`editor/codemirror.ts` | 编辑器的接口与 CodeMirror 实现 |

- **开着的文件**留在时间线节点之上，所以从仓库栏换节点时这一层不关闭，
  只换 `version`。 切换仓库、进入「全部仓库」或重新挂载面板时关闭它。
  `OpenFile.focus` 是一次性的焦点请求，`FilePane` 取走后清空。
  `OpenFile.node` 记住打开时的节点，返回时节点已不同，就把光标放到这个文件的行上。
  「全部仓库」的活动详情自己保存一份 `opened`，文件跟着那一条活动，换到另一条活动即关闭。
- **能否写入**由 `FileAccess` 的三个变体表示：`write` 带着保存函数，`other-worktree` 表示预览的是另一棵工作树，
  其余是 `read`。 只有 `write` 才请求 `vcs.edit`；Host 拒绝编辑时退回只读全文，
  并把错误码换成标题行的原因（`EditRefusal`）。
- **阅读行**按 `[repo, path]` 记住行号、读到它的版本与离视口顶端的距离。
  `compareBase` 决定能否进行[一次比较](#两个版本之间的比较)，`mapLine` 按增删行数平移行号；不能比较时沿用原行号。
  比较未回来就离开时不改写阅读行，所以连续换节点总从最后真正读到的版本出发。
- **文件树**由 `fileTreeRows` 从目录应答与打开的目录算出，同时给出还需要读取的目录；
  `useListings` 最多并发读 4 个，提交与贮藏的应答进 LRU 缓存。 文件打开时 `FileFinder` 展开它的上级目录；
  它那一行还没读到时，键盘先停在树的容器上，行出现后再移过去。
- **行号都指磁盘上的文本。** 改动标记、阅读行与 `vcs.compare` 都按磁盘或版本里的文本计数，草稿却会增删行。
  编辑器因此保存从磁盘文本到当前文本的 `ChangeSet`，标记与位置都经它换算，输入时标记跟着文字移动。
- **草稿**是一对值：读者输入的文本，与它开始时的磁盘文件（文本、
  换行符与 `version`）。 键入 250 ms 后写进 `sessionStorage`，`pagehide` 时立即写入；
  放不下时删掉旧的那一份并留在内存，`isDraftStored` 让界面说明刷新会丢失它。
- **磁盘变化**由 `diskChange` 判定：没有改过、只有 `version` 变化，或两份文本相同，
  就接着新的磁盘文件改（`adopt`）；否则是冲突。
  保存遇到 `file-changed` 或 `not-found` 时重读文件，进入同一判定。
  保存期间继续输入的内容成为新的草稿，它的起点是刚写入的文本。
- **编辑器**在文本的种类（可编辑或只读）不变时只创建一次，重读磁盘以最小改动更新文本，所以光标、滚动与撤销步骤都保留。
  语法颜色来自宿主的 `useCodeHighlighter`，停止输入 120 ms 后重算，期间颜色随文字移动。
  只读时换用变更树的按键（`readingKeys`）。
  比较使用 `@codemirror/merge` 的合并视图，两份文本不再有差异时自动结束。
  `FileView` 不再静态或动态导入 `editor/codemirror.ts`；
  宿主通过 `loadEditor` 传入 `@miorin/repo-atelier/react/editor` 的懒加载函数（或宿主分片加载器），
  省略时仅在测试注入 `globalThis.__TEST_EDITOR__` 的情况下同步回退，否则进入无重试按钮的错误状态。
- **测试。** CodeMirror 需要真实布局，假 DOM 里跑不了，测试以 `globalThis.__TEST_EDITOR__` 代替编辑器，
  只检查这一层怎样使用编辑器。 编辑器本身、它的样式与合并视图在一次性 DSH 里检查。

已知限制：从部分暂存文件的“已暂存”卡片打开时，行号来自 index，而全文读的是磁盘，两者之间有未暂存的增删时会差几行。

### 全部仓库管线

`useActivity` 只在全部仓库的时间线可见且不平铺时读取。 首页不传游标，续载按 `next` 请求并按种类、
仓库路径、完整提交 ID 去重。 进入、重新可见或收到历史失效时重读第一页，用它覆盖最近的区间并保留更早的后缀；
读到更深的旧后缀时沿用旧游标。 手动刷新只保留新首页，不走 Jujutsu 的快照路径。

`activity-model.ts` 按本地日期分段，先按说明与 30 分钟窗口找跨仓库改动，再按仓库把间隔不超过 45 分钟的提交合段。
索引同时记录活动、可见行和条目身份，折叠或重分组后用条目身份恢复选中；
`activityLayout` 用同一个 `Graph` 画两条固定 lane：一条按日期断开的中性主线，一条展开时连住子行的旁支。
`ActivityTimeline` 和 `Timeline` 共用虚拟窗口、滚动跟随和方向键；活动列表变动时用第一可见行的键保持滚动位置。

详情用选中条目的仓库与能力调用 `DetailPane`，不绑定写入或引用菜单回调。
目录、文件折叠与详情锚点按活动行键保存在内存，左右对比与换行仍共用面板偏好。
单击行与仓库时间线一样在行下展开它的改动，「在仓库中打开」由行右端的打开按钮、`o` 或双击行发起。
打开条目和仓库栏的指针共用 `revealInRepository`：回到仓库、设定节点与提交范围，必要时续载该仓库的历史。

### 仓库栏与平铺

规则集中在 `overview/model.ts`，不依赖 React 与 DOM：

- **状态。** `repositoryView` 把 Host 的计数合成一个状态：检出有进行中操作或书签冲突时为 `op`，
  远程指针有本地对应时为 `shadow`（Git 的候选主线也算）、否则为 `foreign`，检出有改动为 `unsaved`，
  贮藏为 `stash`；其余按独有、领先与落后判为 `unique`、`diverged`、`behind`、`merged` 或 `synced`。
  Git 的候选主线本身带上游时改用 `%(upstream:track)` 计数；Jujutsu 始终保留与仓库基线的距离。
  列表省略 `shadow`；仓库按最重的状态排序，最重状态不重于 `foreign` 的仓库视为安静。
  七个筛选依次是未保存、独有（含分叉）、分叉、落后、已汇入、贮藏、进行中，也是平铺状态筹码与数字键 `1`–`7` 的顺序。
- **活跃。** `isActiveRepository` 实现[活跃仓库](DESIGN.md#活跃仓库)：任一检出 `dirty > 0`，
  或某个 `branch` / `detached` 指针 `unique > 0` 或提交者时间在 `ACTIVE_DAYS` 天内；远程、贮藏与标签不参与。
  `now` 由调用方传入，测试因此不依赖时钟。
- **干净。** `ruledRepositories`（`overview/directActions.ts`）一次算出两条 `RepositoryRule` 各自保留的仓库：
  `active` 即 `isActiveRepository`，`clean` 是 `repositorySync` 有上游、
  且 `ahead > 0` 与 `behind > 0` 恰有一个成立的仓库，不要求活跃，
  实现[干净仓库](DESIGN.md#干净仓库)。 它读发现结果里的能力，所以放在 `repositorySync` 旁边。
- **刻度。** 以基线为中心，每侧 29px，宽度取 `log10(1 + n) / log10(301)`，独有段至少 3px。
- **骨架。** `buildSkeleton` 用一列的已加载历史（`/api/vcs.log` 的 `all` 首页 300 个提交）保留指针所在的提交，
  以及沿第一父提交有两条以上通向指针的线经过的提交；之间的提交折成计数，连续的仅含标签的行合为一行，
  与本地分支同位的远程分支并入该分支，提交不在已加载历史里的指针列在列尾。
  lane 布局移植自原型的 `layoutLanes`。
- **遍历。** `traversal` 按列序、列内按骨架行序取命中的指针，`stepIndex` 两端循环；命中项所在的列是窄条时先展开。

数据由两个 hook 读取：`useOverview` 在仓库栏或平铺显示时读一次 `vcs.overview` 流，
逐行合并，`done` 时丢弃本轮未报告的仓库。
普通保存按[全景读取](#全景读取)复用本轮详情，指针变化等需要重读仓库行的后台信号在 400ms 防抖后按仓库补读。
整轮读取期间到达的信号在读完后处理。
`useTileHistories` 在平铺时每次按发现顺序读 4 个仓库的历史首页，列序由 `reposOrder` 另行决定。
单仓库手动刷新时，两者等待 Jujutsu 的勾选工作区状态请求完成再读。

`OverviewPane` 以发现列表为切换入口：读取中的仓库按发现顺序显示指针行的轮廓，
读取失败的仓库带错误说明并排在「需要处理」末尾。
两类行都可以选中；「按关注」排序下，
指针悬停在列表内且 `overview` 处于后台 `loading` 时暂缓行序与「需要处理 / 已一致」分组切换，读取完成或指针移出后结算。
单仓库时间线独立报告历史与工作树的读取结果。 仓库栏头部（`overview/ReposHeader.tsx`）只用发现列表计数，
工具行左端依次是 `BatchScopeButton`、`BatchSyncButton` 与 `OrderMenu`，
右端是齿轮；齿轮打开同一个 `RepositoryConfigDialog`，没有仓库时仍可进入，
关闭对话框后焦点回到齿轮。 批量同步的结果由 `BatchSyncNote` 画在 `OrderMenu` 之后：
可见部分是 `aria-hidden` 的 `.vcs-batch-tally` 图标与计数，完整的一句放在 `role="status"` 内的 `.vcs-sr-only`，
悬停提示另列失败的仓库；进行中只留这句播报。 `batchRange` 是那一批的范围，
收窄时以 `BATCH_RULE_KEYS` 中该规则的 `result` 词条写出范围内的仓库数。
头部用 `ruledRepositories` 算一次两条规则的仓库，交给范围开关与批量按钮；
范围决定 `repositorySyncTargets` 与 `repositoryFetchTargets` 的输入，
以及结果里的总数。 范围开关按 `BATCH_SCOPES` 的顺序由 `nextBatchScope` 循环，`data-scope` 写出当前范围，
悬停的规则句由 `ruleSentence` 给出；`BATCH_SCOPES`、`isBatchScope` 与 `nextBatchScope` 在 `core/batch-scope.ts`，
由 Host 配置校验与面板共用。 点击范围开关先乐观显示目标范围，
再以 `vcs.repositories` 给出的 `configRevision` 调用 `saveBatchScope`；
保存请求串行发出，期间的重复点击合并为下一次目标。
成功应答把 `batchScope` 与新的 `configRevision` 写回面板状态和共享工作区缓存；
`repository-config-conflict` 会先重读 `repositoryConfig` 再重试一次，
其他失败恢复为服务端范围并写入错误提示。 批量按钮按 `batchMode` 画 `ModeGlyph`，
用 `batchModeCounts` 只留这一下会动的一侧计数；左键的 `fetch` 走 `fetchRepositories`，其余走 `syncRepositories`。
批量菜单把 `BATCH_SYNC_MODES` 列成 `menuitemradio`，放在以 `all.modeHeading` 命名、
没有可见标题的 `role="group"` 里，选中经 `onBatchMode` 写回面板状态而不写仓库，批量进行中也可选；
分隔线下的 `pull-rebase` 是唯一立即执行的项，不可用原因只落在它上面。
筛选行的「活跃」与「干净」筹码按 `RULE_CHIPS` 放在 `StateChips` 的 `leading` 里，
排在本轮筹码之前；它们共用 `ListFilters` 的 `rule` 字段，只按 `ruledRepositories` 筛仓库行，
不进入 `narrowed`，因此分组与指针行照旧，本轮筛选打开时清除。
`ListFilters` 合记搜索词、规则与状态筹码或本轮筛选，由 `RepoAtelier` 持有而不放在 `OverviewPane` 里：
窄面板选中仓库后会卸载仓库栏，筛选要在它重新挂载时原样恢复。
只有换会话会全部重置；普通打开与阅读位置交接只退出本轮筛选（`withoutTurnFilter`）。
筛选行的筹码与平铺的遍历是同一个 `overview/StateChips.tsx`：`mode: 'filter'` 隐藏零计数（选中的除外）、
不显示数字键，`mode: 'traverse'` 七个都在并带位置（`3/9`）。
仓库行以 `repo:<path>` 为键，流式读取重排时光标与焦点留在原行；
当前仓库或光标所在的仓库进入一致组时自动展开该组。 用户从排版菜单展开仓库栏时聚焦当前仓库，
恢复已展开的布局时只设置默认停靠点，不移动焦点；从时间线向左则回到仓库栏上次的停靠点。
发现两个及以上仓库时，`OverviewPane` 在列表首行固定「全部仓库」，不参与筛选；
选中时当前标记与默认停靠点从仓库行移到该行，历史栏头部隐藏单仓库控件并标明只读。
点击贮藏指针选中 `stash:<sha>`，需要时续载历史寻找基底；时间线与仓库栏按同一 ID 高亮，而不高亮基底提交。
右键贮藏指针沿用时间线的贮藏菜单。

仓库行与一致组的行尾放历史栏头部同款的 `SyncButton`（`ui.tsx`，两处共用），点击调用 `useRepoActions.syncRepository`。
`overview/directActions.ts` 的 `repositorySync` 决定按钮与计数：要求发现列表里该仓库的 `capabilities.sync`，
取 `checkouts` 中路径等于仓库入口的检出所在分支，再取同名分支指针的 `upstream` 与 `track`；入口游离、
尚无提交或分支指针超出仓库栏的引用上限时返回 `null`。 同一仓库有其他写入时返回该写入的进行中文案。
`useSyncing` 把同步结束时该仓库在指针摘要里的行（或失败项）记下，直到这一项被新的读取替换或整轮读取失败才停止转动，
因此同步随后的重读仍算作同步。 行内按钮只在光标所在行可 `Tab` 到达，`↑` / `↓` 从按钮继续在行间移动；
行的点击处理忽略来自按钮的点击。 渲染前记下按钮所在行的键，仓库换到另一分组后焦点落到新位置的按钮上。
`notices` 中 `domain: 'sync'` 的结果写在行下，非当前仓库带 `status` 或 `alert` 角色，当前仓库由历史栏的提示行播报。

`overview/directActions.ts` 的 `tileDirectActions` 按[直接按钮的规则](DESIGN.md#指针卡片的直接按钮)从指针、仓库视图、
后端能力和该仓库的写入状态选出动作；移除工作树时再用工作树清单中的保护信息。 平铺沿用指针菜单的仓库切换和状态读取，
就绪后把显式目标交给 `useRepoActions.openAction`；
菜单选择也走同一入口。 依赖当前分支的合并和同步只在主检出同时为已授权仓库入口时提供，工作树预览保持只读。
贮藏的「应用」复用合并对主检出和基线的要求，「丢弃」不受此限。
`TiledView` 的 `SelectedPointer` 把这些按钮画在选中指针的卡片里，卡片放在芯片所在行的芯片列末尾，泳道线在旁边继续画。
写入触发指针摘要与骨架重读，结果写在该仓库的列头；原按钮消失时，焦点留在同列的指针或列头。

布局：仓库栏是 `columnLayout` 的第一栏，排版为 `history` 时不渲染。 平铺时（`layout: 'tiles'`）只画仓库栏，
历史栏与其中展开的一步随之卸载，排版按钮由 `ReposHeader` 的标题行承载；
正文换成 `TiledView`，列出全部已发现的仓库；平铺区域的横向滚动条隐藏，
由底边的缩略导轨代替（按住可拖动）。 平铺时面板窄于 900px（`TILE_ROOM`）就经 `presentation.toggleFullscreen` 请求全屏，
退出时只归还自己请求过的全屏；浮动窗格或已全屏时不请求。
`reposOrder` 同时决定仓库栏各分组内的行序与列序：「按关注」把需要关注的列排在前面、窄条排在最后；
「按目录」始终按发现顺序排列。

进出平铺由 `overview/motion.ts` 做 FLIP：当前仓库的列从时间线 `.vcs-sidebar` 的位置展开，
其余列从仓库栏的行（或一致组摘要）的位置展开，没有对应行时从面板左缘外 24px 滑入。
位移用 520ms 的 `cubic-bezier(.2,.7,.2,1)`，相邻列错开 26ms，最多错开 16 级。
退出时记录列的位置，时间线从当前列移回；其余列的不可交互副本向恢复的仓库行或面板左缘移动，
并在 300ms 内沿 `ease-in` 淡出。
减少动效时不播放。全部仓库进入平铺时没有当前列，时间线原地淡出；各列从仓库行或左缘展开。
退出时各列按原来的规则收回，时间线原地淡入，已读的活动仍在；打开某列或其中的指针则回到单个仓库。
指针 id 由仓库路径、种类与名称以 NUL 连接；贮藏用 W 的提交 ID 代替会变动的序号，同名的 Jujutsu 匿名头再用提交 ID 区分。
元素按属性值比较查找，不进 CSS 选择器。

## 复用与来源

- **宿主基础控件与主题**：
  `src/react/primitives.ts` 使用宿主经 `<AtelierProvider primitives={...}>` 提供的控件（`Button`、`Input`、
  `SegmentedControl`、`Checkbox`、`StateDot`、`Tooltip`、`IconSearchOutlineRegular`、
  `IconLayersOutlineRegular`、`IconCompareSplitOutlineRegular`、`IconWrapLinesOutlineRegular`、
  `languageForPath`、`useCodeHighlighter`；DSH 插件装入 `@deepseek-ai/dsh-client-ui-primitives`），
  用于两栏头部、仓库管理弹窗、共享操作弹窗、仓库栏与平铺控件、时间线、变更树与 diff 视图，
  并在缺少对应成员时退回至 `[data-vcs-fallback]` 的 `--atelier-*` token 样式实现（`Tooltip` 退回原生 `title`）。
- **diff 与语法高亮**：通用 `FileDiff` 核心渲染与基础样式位于 `@miorin/workbench-ui/diff`（改编自 DSH
  `FileDiff.tsx` / `FileDiff.module.css`）；本包在 `src/react/diff/`（导出为 `./react/diff`）叠加本地 `VcsHunk`、
  行级选区暂存（`useDiffLineSelection.ts`）与 `staging.css`，
  字号/行高对齐宿主 `FileDiff.module.css`（`--atelier-font-markdown-code-block`，
  DSH 中解析为 `--dsw-` 前缀，11px/22px，`detail.ts` 中 `LINE_HEIGHT = 22`），
  语法高亮直接复用宿主的 `languageForPath` 与懒加载 Shiki `useCodeHighlighter`（输出 `--shiki-*` 样式，
  缺失时退回纯文本等宽显示）。
- **lane 图算法**：
  `src/react/history/layout.ts` 裁剪移植自 `git-graph-plus` 的 `git-graph-builder.ts`（commit `c6c2a9a`，
  源自 SourceGit `PathHelper`），移除本面板不使用的 upstream 可达性与分支自定义配色；不引入第三方运行库，
  也不采用禁止再分发的 `vscode-git-graph`。
