# 变更日志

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
