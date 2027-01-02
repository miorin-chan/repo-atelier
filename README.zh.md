# Repo Atelier

[English](README.md) | 中文

版本工作台（Repo Atelier）：可以嵌进任意宿主的 **Git** 与 **Jujutsu** 版本管理面板。
面板是从左向右读的两栏：仓库栏（可平铺成并排的仓库）汇总多个仓库的分支、工作树与贮藏，
历史栏用一条时间线呈现工作区改动与带 lane 图的历史。
选中的一步在自己的行下展开变更树与 diff，图的 lane 从旁边继续。
在一行上按 `f` 打开整份文件并停在同一行，按 `/` 按文件名或内容搜索这一版本。
文件会换掉整个历史栏，按 `Esc` 回到 diff 原来的那一行。
当前工作区的文件可以直接编辑，也可以在文件树里新建、重命名、移动与删除。
关闭或刷新面板之前可以撤销这些操作。
目标位置已有草稿时，移动或反向撤销会停下。

只要有 `.jj`，即使与 Git 共置也使用 Jujutsu。
单选一棵共置工作树，点历史栏的**查看 Git** 只读浏览本地提交。
点**刷新并查看**，分别比较 `HEAD` 与暂存区、暂存区与磁盘的内容。
从已暂存组打开文件，可查看或复制暂存的原文，即使磁盘上已有后续编辑。
**返回 Jujutsu** 保留原来的 `@`。所选仓库的入口工作区通过检查后，可点**去 Jujutsu 核对并更新**。
重新检查并确认后才会记录改动。临时页需要 Git 支持 `--no-lazy-fetch`，不会下载缺失对象。
查看时禁用外部过滤器，因此可能看到暂存区的 LFS 指针与磁盘上的文件内容不同。

从 Git 仓库行或历史栏头部打开**分支与标签**，就能按名称查找当前历史页以外的分支和标签。
点名称定位提交，点行尾 `…` 或按 `Shift+F10` 查看操作。
例如从发布标签开一棵工作树，再将修复分支推到指定远端，原工作树不必切换。

从分支或提交行合并、拉取指定远程分支时，选**保留合并节点**并勾选**提交前暂停**，就能先检查暂存内容。
在终端运行 `git commit` 完成合并，或用 `git merge --abort` 中止。
指定分支拉取需要 Git 支持 `git fetch --porcelain`，以核对本次抓取的提交。
仓库要求验证来源签名时，请在终端执行压缩合并。

Node 引擎经窄小的宿主端口读写仓库。请同时更新面板与引擎。
宿主需同时接入 `GET /api/vcs.refs` 和 `POST /api/vcs.remote-tags`。
自行发送写请求时按[请求协议](IMPLEMENTATION.md#注册与路由)传入确认值。
标签操作使用原始对象 ID，附注标签的提交 ID 与它不同。
推送前须能读取推送目标以核对引用。签名标签使用 Git 已配置的签名器。
DeepSeek Harness 的会话侧栏与全局工作台使用同一套面板，其他宿主也能把它嵌入编辑器插件。

## 子路径导出

- `@miorin/repo-atelier` / `@miorin/repo-atelier/core`：引擎与面板共用的纯模块，没有 Node、DOM 或 React 依赖。
- `@miorin/repo-atelier/node`：宿主端口（`AtelierHost`）、提供全部 HTTP 路由的 `createAtelierRoutes`、
  Git 与 Jujutsu 后端、仓库发现、暂存、写入与刷新信号。
- `@miorin/repo-atelier/react`：`<RepoAtelier>` 面板、请求客户端、`atelierStyles()`、主题 token、
  `<AtelierProvider>` 与可插拔的宿主原语。
- `@miorin/repo-atelier/react/shell`：轻量启动辅助（`AtelierProvider`、主题与原语 Hooks、
  页签标题与回合摘要存储、阅读交接、面板命令与工作区缓存辅助），不含面板本体、API 校验器、CodeMirror、样式表与词条。
- `@miorin/repo-atelier/react/editor`：独立的 CodeMirror 适配器（`createEditor`），
  配合 `RepoAtelierProps.loadEditor` 按需加载。
- `@miorin/repo-atelier/react/diff`：基于 `@miorin/workbench-ui/diff` 封装的暂存感知 `FileDiff` 视图与样式。
- `@miorin/repo-atelier/react/locales` 与 `@miorin/repo-atelier/react/locales/<lang>`：
  八语合并词条表（`DICTIONARIES`）或单语言默认导出（`en`、`zh`、`ja`、`de`、`es`、`fr`、
  `pt`、`ru`），避免把其余七语打入同一包。

## 接入面板

宿主提供三样东西。 服务端实现 `AtelierHost`（文件系统、子进程与作用域查询，以及可选的代理活动、
回合记录、取作者头像用的联网读取与日志），并提供 `createAtelierRoutes(host, { signal })` 返回的路由。
各请求复用同一个 `subprocess` 对象以共享 Git 并发名额。
每个句柄用 `done` 报告直接命令结果，用幂等的 `terminate()` 和 `waitForExit()` 终止并确认整组进程退出。
启动时传入的信号取消后，宿主应请求终止同一组进程。浏览器端注入 `atelierStyles(prefix)`，
按需通过 `<AtelierProvider tokenPrefix={prefix} primitives={primitives}>` 或 `RepoAtelierProps` 传入自己的原语与
主题 token 前缀，并传入 `loadEditor={() => import('@miorin/repo-atelier/react/editor').then(m => m.createEditor)}`
（或宿主自己的分片加载函数）以在打开文本文件时再加载 CodeMirror（省略时文本文件会进入加载错误状态，
`./react` 不会引入 CodeMirror），再渲染 `<RepoAtelier scopeId={scope} t={translate} />`。
宿主将请求中的作用域身份解析成面板可读的目录。
请原样转发[临时 Git 只读请求](IMPLEMENTATION.md#临时-git-只读请求)的查询参数及 `/api/vcs.watch` 事件流。

服务端查询会话作用域时返回 `kind: 'session'`，会话面板传入 `sessionScope`。
已注册工作区返回 `kind: 'workspace'`，面板省略该属性。
两种作用域都能对历史栏打开的仓库执行 Jujutsu 操作。
历史栏头部从当前 `@` 新建，历史行和详情菜单操作打开菜单的那一版。
注册 `/api/vcs.change` 的两种方法后，单选仓库入口工作区（`selected: [repo]`）可新建子变更、
编辑原变更、修改描述或创建合并变更。
本地书签和标签也可指定第二父提交。冲突在外部解决后刷新面板。
同样单选时，注册 `/api/vcs.revision` 的 `GET` 和 `POST` 后，可复制、前后插入、
变基、压入、按文件拆分、反向应用或放弃变更。
注册 `/api/vcs.snapshot` 的 `GET` 和 `POST`，供自动和手动记录共用。
打开会话面板或隐藏后重开时，若只勾选会话所在的共置工作区且没有 `pendingGitMigration` 标记，
面板自动检查，通过后记录到 `@`。
手动记录适用于两种作用域，需用户确认。共置工作区刷新和回合结束仅读取已记录的 `@`。
请透传描述预检的 `action=describe` 与错误应答中的 `error.snapshotRecorded`。
会更新共置检出的写入先检查整个 Git 索引。
有暂存时仍可复制或反向应用变更，详见[写入保护](DESIGN.md#共置工作区的写入保护)。
注册 `/api/vcs.name` 的两种方法后，通过影响检查的命名操作可在多选时执行。

请透传发现配置中的 `migration.gitPaths` 和仓库列表中的 `pendingGitMigration`。
用户确认迁移时，随配置版本和发现规则提交 `migrate: true`，详见[请求约定](IMPLEMENTATION.md)。

注册 `GET /api/vcs.operations` 和 `GET /api/vcs.operation` 后，
面板根据 `capabilities.operationHistory` 读取 Git 引用日志或 Jujutsu 操作日志。
`POST /api/vcs.recovery` 接受预演和确认，要求单选会话所在工作区。
操作历史中的刷新只读，不要求 Jujutsu 快照。

需要跨挂载复用数据时，宿主实现 `WorkspaceCacheOptions['createStore']`，
将 `createWorkspaceCache({ createStore })` 传给 `cache`，将已知工作目录传给 `workspaceKey`。
宿主接管可见性时，隐藏就卸载面板，初始传 `refresh={null}`，随后每次刷新递增 `{ reason, revision }` 的修订号。
只有用户明确要求刷新时才传 `reason: 'manual'`，因为它会为纯 Jujutsu 工作副本做快照。

DeepSeek Harness 适配层 `dsh-repo-atelier` 是参考宿主。 宿主契约、
不变量与路由表见 [IMPLEMENTATION.md](IMPLEMENTATION.md)，产品设计见 [DESIGN.md](DESIGN.md)。

## 开发

使用 Node.js 22.18 或更高版本。

```sh
pnpm install --frozen-lockfile # 安装依赖并构建 dist/
npm run check                  # 构建、类型检查、测试与 dist 新鲜度
npm pack --dry-run             # 预览打包内容
```

变更日志：[CHANGELOG.md](CHANGELOG.md) · 许可：MIT（[LICENSE](LICENSE)、
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)）
