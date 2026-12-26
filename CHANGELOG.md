# 变更日志

## 0.1.4 — 2026-12-26

- `GET /api/vcs.turn` 新增可选字段 `outside`：列出本轮改动中位于作用域与已列出仓库之外的文件下标与增删行数，
  宿主可据此把它们与提交图能展示的改动分开呈现，见 [IMPLEMENTATION.md](IMPLEMENTATION.md#注册与路由)。
- 单栏 diff 能把改写的行并成一行显示：删去的文字加删除线，新增的文字紧接其后，左侧写出新旧两个行号。
  「渲染」菜单新增「改写的行」三选一：「自动」（默认）只合并改动局部的行，其余仍分成两行；
  「分成两行」与「并为一行」始终按所选画法显示。 并成一行的改写行暂存时，新旧两半一起写入。
  八种语言同步，见 [DESIGN.md](DESIGN.md#改写的行)。
- 在仓库栏选中仓库后保留当前的搜索与筛选，包括「本轮改动」：窄面板从历史栏返回、折叠后重新展开仓库栏时，
  仍是选中前的那份列表，见 [DESIGN.md](DESIGN.md#仓库栏)。
- 修复「管理仓库」中多余的滚动条：路径输入框不再把正文撑出横向滚动，面板较矮时扫描结果保持完整高度，
  不再压成只能滚动几像素的一条。
- 修复本地分支很多时，工作树与分支菜单里的工作树列表被压到看不见的问题。
- 修复「管理仓库」中「已发现的仓库」收起后列表仍然显示的问题；它的标题与箭头重新分列两端，删除与添加按钮恢复紧凑宽度。
- 修复宿主按钮样式盖过面板样式的问题：提交编号按钮的图标间距恢复为 6px，差异视图中暂存所选行的按钮恢复为 24px 高。
- 修复会话目录在回合之间移动后，`vcs.turn` 以当前目录解析旧记录中的相对路径、把文件归错仓库的问题。

## 0.1.3 — 2026-12-22

- 对齐八种语言的敬称与宿主术语，并将第三方开源署名统一归并至 `THIRD-PARTY-NOTICES.md`。

- 「管理仓库」在「加载上限」下方新增工作区级「批量同步并发数」滑块（`batchConcurrency`，范围 1–6，默认 4，
  默认值不写入 `.dsh/vcs-panel.json`），控制批量同步与批量抓取同时运行的仓库数，拉高超过 4 时在下方给出小字建议；
  `GET /api/vcs.repositories`、`GET /api/vcs.repository-config` 与 `POST /api/vcs.repository-config` 同步透传该字段，
  八种语言同步，见 [DESIGN.md](DESIGN.md#仓库发现与工作区配置)。
- 历史栏标题与仓库栏的仓库行统一写成仓库图标、仓库名、所在目录（如 `deadbeaf packages`）：目录用淡色小字，
  先于仓库名截断；工作区根目录与工作区之外的仓库只写仓库名。 「与上游一致」的仓库行也带仓库图标，历史栏的
  「全部仓库」标题带叠层图标。 折叠历史栏后留在这一步栏开头的名称改写相对工作区的路径（如 `packages/deadbeaf`），
  见 [DESIGN.md](DESIGN.md#位置与布局)。
- 工作区的「源码」卡片新增编辑按钮：在对话框里修改磁盘上的单个文本文件，保存不暂存；
  文件在打开后被别处改过时拒绝保存并保留草稿，见 [DESIGN.md](DESIGN.md#树的范围与读法)。
  新增 `GET` 与 `POST /api/vcs.edit`、能力 `fileEdit`，以及错误码 `file-changed`、`file-not-editable`、
  `file-outside-scope`、`file-too-large` 与 `file-write-failed`；八种语言同步。
- 批量同步的结果从仓库栏标题行移到工具行末尾，由一整句文字改为图标与计数：对勾是成功的仓库数，
  警示三角是失败的仓库数；跳过数、移动的提交数与失败的仓库在悬停提示里，读屏仍播报完整的一句，
  见 [DESIGN.md](DESIGN.md#仓库行的同步与平铺列同步)。 标题行只写作用域与仓库数。
- 批量范围（全部 / 活跃 / 干净）改存于工作区的 `.dsh/vcs-panel.json`，不再随会话写入 `sessionStorage`；
  同一工作区的会话右侧栏与全局版本工作台共用并跨重启保留，见 [DESIGN.md](DESIGN.md#仓库发现与工作区配置)。
  新增 `POST /api/vcs.batch-scope`（请求 `{ scopeId, revision, batchScope }`，
  应答 `{ batchScope, revision }`）；`GET /api/vcs.repositories` 新增 `batchScope` 与 `configRevision`，
  `GET /api/vcs.repository-config` 新增 `batchScope`；保存发现规则保留已存批量范围，
  `batchScope` 默认值不写入文件。 `BatchScope`、`BATCH_SCOPES`、
  `isBatchScope` 与 `nextBatchScope` 移到 `core/batch-scope.ts`，由 Host 与面板共用。
- 平铺仓库时不再显示这一步栏的改动与 diff：仓库栏独占面板，排版按钮留在它的标题行末端，
  排版图标改画铺满整框的列，见 [DESIGN.md](DESIGN.md#平铺)。 `columnLayout` 以 `alone` 取代 `widen`，
  `LAYOUT_COLUMNS.tiles` 只含 `repos`，`layoutWidth('tiles')` 随之降为仓库栏的最小宽度 280px。
- 「渲染」菜单的每一项以图标开头，与排版菜单一致，见 [DESIGN.md](DESIGN.md#工具栏图标和提示)：暂存分组、
  左右对比与自动换行直接用 DSH 的 `layers-outline`、`compare-split-outline` 与 `wrap-lines-outline` 产品图标，
  整文件与光标留在视口用面板的图标。 宿主图标经新的 `HostIcon` 走宿主的图标精灵，宿主未提供时退回本地复刻的同一图形；
  `AtelierPrimitives` 按 `HostIconName` 接收这些成员，`RenderOption.id` 收窄为 `RenderOptionId`。
- 批量范围开关新增第三态「干净」：只取同步只有推送或只有拉取的[干净仓库](DESIGN.md#干净仓库)，
  不要求[活跃](DESIGN.md#活跃仓库)，点击按「全部 → 活跃 → 干净」循环，图标是单向箭头；
  筛选行在「活跃」后新增同一规则的「干净」筹码，两个筹码一次只选一个。 `batchScope` 接受 `clean`；
  `activeRepositories` 由 `ruledRepositories` 取代；范围开关不再带 `aria-pressed`，
  改由 `data-scope` 与 `aria-description` 写出当前范围，`all.scopeLabel` 改为「批量范围」；八种语言同步。
- 仓库栏头部的批量同步前新增批量范围开关：「全部」或只取[活跃仓库](DESIGN.md#活跃仓库)（近 14 天有本地提交，
  或有未保存、待推送的改动），开关画出当前范围与仓库数；筛选行新增同一规则的「活跃」筹码，两者各自保存，
  互不跟随。 批量同步的右键菜单改为选择记住的左键动作（同步、仅抓取、仅拉取、仅推送），选中只换图标与计数、
  不立即执行；「立即全部拉取并变基」仍只执行一次。 见 [DESIGN.md](DESIGN.md#仓库行的同步与平铺列同步)。
  面板状态新增 `batchScope` 与 `batchMode`；`SyncButton` 的 `all` 形态要求 `mode`；`SyncActionMeta` 移除 `allLabelKey`，
  词条 `all.menuFetch`、`all.menuPull`、`all.menuPullRebase` 与 `all.menuPush` 移除；八种语言同步。
- 悬停提示只跟随指针：用键盘在行、工具栏与菜单间移动焦点不再弹出提示，鼠标悬停仍在停留约 0.2–0.5 秒后显示，
  见 [DESIGN.md](DESIGN.md#工具栏图标和提示)。 `PrimitiveTooltipProps` 移除 `focusDelayMs`；暂存撤销/重
  做在无宿主 `Tooltip` 时聚焦显示的 `.vcs-stage-history-preview` 及其包装 `.vcs-stage-history-control` 一并移除，
  改由原生 `title` 在悬停时说明。
- 历史栏 `⋯` 菜单的「刷新」在右侧写出宿主的刷新快捷键，并设 `aria-keyshortcuts`；
  宿主接口新增 `refreshShortcut` 属性与 `ShortcutHint` 类型，省略时菜单不变。
- 每栏的头部分成两行：标题行只写名称，工具行放本栏的操作，常用的靠左、少用的靠右，
  见 [DESIGN.md](DESIGN.md#位置与布局)。 名称不再承担操作：活动详情的仓库名改为纯文字，
  「在仓库中打开」成为工具行的图标按钮；提交的短 SHA 只复制。
- 栏的显隐收进右上角的一个排版按钮：菜单列出「仓库、历史与改动」「历史与改动」「只看改动」与「平铺仓库」，
  面板放不下所选排版时另列「当前显示」的栏。 树的范围切到「全部文件」时，三项与栏名改写为「文件树」，
  按这一步栏正在读的内容称呼它；八种语言同步。 折叠栏留在下一栏标题行开头的名称只作上下文；
  仓库就在作用域根目录时不再重复写作用域。 面包屑、各栏的折叠按钮与平铺按钮移除，`T`、`←` 与 `Esc` 不变。
- 宿主接口：`titleJump` 改名 `viewJump`，跨视图跳转成为排版菜单的最后一项，不再贴在标题上；
  `TitleJump` 类型改为 `ViewJump`。 头部新增 `--vcs-tools-height`（默认 36px）定工具行的高度。
- 这一步栏的「显示」菜单改名「渲染」，图标由三条滑块换成画笔；八种语言同步。
  组件、词条与选择器随之改名：`RenderMenu`、`detail.render`、`.vcs-render-menu`、
  `.vcs-render-popup` 与 `data-render-option`。
- 树的范围「改动 N ⇄ 全部文件」与跟随筹码移到这一步栏工具行的左端，不再是树顶随滚动离开的一行；
  「跳到文件」收成工具行右端的放大镜，点击或按 `/` 时输入框盖住工具行，选中、`Esc` 或焦点离开后收起。
  树顶的范围行（`.vcs-tree-scope-row`、`.vcs-tree-scope-choices`）与跟随筹码随滚动搬家的逻辑移除；
  `TreeScope` 不再接受 `children`，`JumpField` 以 `control`（`JumpControl`）取代 `inputRef`。
  跟随筹码只写文件名，由图钉表明跟随，「跟随 {name}」改作按钮的无障碍名称，窄工具行里也读得出文件。

## 0.1.2 — 2026-12-19

- 修复工作区后台刷新时未改动目录列表丢失、以及初次挂载误武装刷新锚点导致还原阅读行偏移的问题。

## 0.1.1 — 2026-12-19

- 修复重新打开面板时，展开文件的加载占位过短导致阅读位置回到顶部的问题。
- 面板改为从左向右读的三栏：仓库栏、历史栏与这一步栏，见 [DESIGN.md](DESIGN.md#位置与布局)。
  每栏一个等高的头部，原顶部栏的控件分进仓库栏与历史栏的头部；宿主的前置插槽是仓库栏的主题，
  尾端插槽在最右一栏头部的末端。
  折叠是唯一的显隐机制：折叠的栏在下一栏头部留下面包屑，宽度不够时从左折起。 全景抽屉、
  栏布局开关与单栏的返回按钮随之移除。
- 平铺改为「仓库栏展开且历史栏折叠」的派生状态：仓库栏头部的平铺开关与 `T` 折叠历史栏，展开历史栏即回到列表。
  状态筹码在列表里筛选、在平铺里遍历，是同一个组件；排序菜单同时决定行与列。 底部操作条移除，
  直接按钮放进选中指针的卡片，写入结果写在各仓库的列头；缩略导轨成为平铺的横向滚动条，可按住拖动。
- 批量同步移到仓库栏头部；时间线页脚并入历史列表的最后一行。
- 「改动 / 文件」视图开关拆成两个控件：树顶的范围行「改动 N ⇄ 全部文件」与每张改动文件卡片头的「差异 ⇄ 源码」。
  「全部文件」只把未改动的路径变暗插进同一棵变更树，改动行、暂存列与已删除的文件不动；
  `f` 只切换光标所在文件的读法并保持行号；「跳到文件」在两种范围里都可用。 独立的文件视图（`FileView`）移除，
  随之不再提供全文改动标记间的 `[` / `]` 跳转与目录超限的「还有 N 项」。
- 图钉或 `p` 用来[跟随一个文件](DESIGN.md#跟随一个文件)。
  换节点时按路径保持卡片打开，记住读法，通过一次比较换算阅读行。
  未改动时读源码，删除时读删除差异，路径缺失时给出提示并保留上一次的位置。
  跟随按仓库保存，随阅读状态一起交接。
  取消跟随保留当前卡片，收起卡片或全部收起同时结束跟随。
- 这一步栏头部只外露全部收起，其余显示偏好在任何宽度下都收在「显示」菜单里。
- 会话存储不迁移旧字段：`twoColumns`、`overview`、`tiled`、`overviewBeforeTile`、
  `tileOrder`（改名 `reposOrder`）与 `browse` 的光标和锚点按未知字段丢弃，旧会话按默认折叠打开。

## 0.1.0 — 2026-12-17

- 从 `dsh-vcs-panel` 0.1.7 之后的源码拆出：时间线、变更树、全景与平铺面板，Git/Jujutsu 引擎与路由，八语词条。
  行为与拆分前一致。
- 引擎改为跑在 `AtelierHost` 宿主端口上（文件系统、子进程、作用域，以及可选的代理活动、回合记录与日志），
  `createAtelierRoutes` 提供全部路由与请求生命周期。
- 面板的原语、主题 token 前缀与样式文本改由宿主提供：`provideAtelierPrimitives`、`provideAtelierTokenPrefix`、
  `atelierStyles(prefix)`；样式源码改写为 `--atelier-*` token。
- 包与产物不再依赖任何 `@deepseek-ai/*` 包；隔离测试检查 `core` 与 `react` 不加载 Node 模块，
  其声明不暴露 Node 环境类型。
- 面板组件改名为 `RepoAtelier`（属性类型 `RepoAtelierProps`）；线协议里的作用域字段由 `sessionId` 改为 `scopeId`，
  面板属性、请求客户端、页签标题、面板命令与回合摘要的作用域参数随之改名。
- 移除样式表中属于 DSH 插件入口的规则（轮末横幅、页签标题与隐藏宿主改动卡片），样式表只保留面板本体样式。
- 将 `core` 与 `react` 共用的线协议类型迁入 `core/protocol.ts`，`core` 与 `react` 的声明不再引用 `node`，
  由隔离测试守住单向边界。
