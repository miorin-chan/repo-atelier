# Repo Atelier

[English](README.md) | 中文

版本工作台（Repo Atelier）：可以嵌进任意宿主的 **Git** 与 **Jujutsu** 版本管理面板。
面板是从左向右读的三栏：仓库栏（可平铺成并排的仓库）汇总多个仓库的分支、工作树与贮藏，
历史栏用一条时间线呈现工作区改动与带 lane 图的历史，这一步栏的变更树读每一步的 diff。
在一行上按 `f` 就在原处打开整份文件，按 `/` 找这一版本里的其他文件，`Esc` 返回。
当前工作区的文件可以直接编辑；打开着文件沿时间线移动时，它停在同一段代码上。

Node 引擎经窄小的宿主端口读写仓库，同一套面板如今跑在 DeepSeek Harness 的侧栏里，
之后也能用于跨项目的全局面板或编辑器插件。

## 子路径导出

- `@miorin/repo-atelier` / `@miorin/repo-atelier/core`：引擎与面板共用的纯模块，没有 Node、DOM 或 React 依赖。
- `@miorin/repo-atelier/node`：宿主端口（`AtelierHost`）、提供全部 HTTP 路由的 `createAtelierRoutes`、
  Git 与 Jujutsu 后端、仓库发现、暂存、写入与刷新信号。
- `@miorin/repo-atelier/react`：`<RepoAtelier>` 面板、请求客户端、`atelierStyles()`、主题 token、
  可插拔的宿主原语与八语词条。

## 接入面板

宿主提供三样东西。 服务端实现 `AtelierHost`（文件系统、子进程与作用域查询，以及可选的代理活动、回合记录与日志），
并提供 `createAtelierRoutes(host, { signal })` 返回的路由。 浏览器端注入 `atelierStyles(prefix)`，
按需装入自己的原语与主题 token 前缀，再渲染 `<RepoAtelier scopeId={scope} t={translate} />`。
请求只携带作用域身份，由宿主解析成面板可读的目录。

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
