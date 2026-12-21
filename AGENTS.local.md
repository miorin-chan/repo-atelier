# AGENTS.local

本文件补充 [AGENTS.md](AGENTS.md)，记录 `@miorin/repo-atelier` 的项目约定。
与通用规则冲突时以本文件为准。

## 项目入口

Repo Atelier 是与宿主无关的版本管理面板：`./core` 是引擎与面板共用的纯模块，
`./node` 是跑在宿主端口上的 Git/Jujutsu 引擎与路由，`./react` 是面板界面。 宿主集成（DSH 的服务、插槽、
右侧栏、快捷键与回合）留在各自的适配层里，例如工作区 `plugins/dsh-repo-atelier`。

- [DESIGN.md](DESIGN.md) 是产品设计入口：用户问题、目标体验、边界与可观察的成功标准。 修改面板行为前先读它。
- [IMPLEMENTATION.md](IMPLEMENTATION.md) 记录分层与宿主端口、路由、数据形状、构建、算法、上限与复用来源。
- [README.md](README.md) 与 [README.zh.md](README.zh.md) 面向使用者，[CHANGELOG.md](CHANGELOG.md) 记录版本变化，
  第三方版权与许可声明由 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) 承载。

## 结构

- `src/core/`：运行时零 Node、DOM 与 React 的共享模块。
- `src/node/`：[host.ts](src/node/host.ts) 定义宿主端口，[routes.ts](src/node/routes.ts) 是路由表，其余是引擎模块。
- `src/react/`：面板组件、请求客户端、样式（`*.css`）、主题、原语与八语词条。
- `scripts/build.mts` 把 `src/` 逐文件编译到 `dist/`；Git 忽略 `dist/`，修改源码后运行 `npm run build`。

## 语言与术语

与用户使用当前对话的语言交流。 `README.md` 为英文，`README.zh.md` 为中文；`DESIGN.md`、`IMPLEMENTATION.md`、
`CHANGELOG.md` 等开发文档用中文。 代码标识符使用英文；技术术语保留准确、可检索的写法。
新增界面文案同步维护八种语言（zh、en、ja、es、fr、de、ru、pt）。

## 实现约束

- `package.json`、`src/`、`test/` 与 `dist/` 不 import 任何 `@deepseek-ai/*`。
  改编的上游代码在引用处标注包名、版本或提交、源码路径及符号名，并保留许可证与署名。
- 运行时依赖只从 `react` 与 `node` 指向 `core`；`core` 与 `react` 可达的声明文件不出现 Node 环境类型。
- 路径包含、argv 白名单、环境清洗、超时与输出上限留在包内，宿主端口只提供原语。
- 样式只写 `--atelier-*` token；宿主的前缀由 `atelierStyles(prefix)` 与 `provideAtelierTokenPrefix` 接入。
- 路由路径、请求字段、状态码与错误码是公开协议；变更时同步更新 [IMPLEMENTATION.md](IMPLEMENTATION.md) 与各宿主适配层。

## 工作原则

- 常见操作按钮优先使用易识别的图标，仅在图标无法明确表达操作含义时使用可见文字。
- 从用户目标和相关设计出发，先理解变更需要回答的问题，再选择实现方式。
- 将外部输入尽早归一化为明确的领域结构；状态、消息和错误使用稳定字段与明确语义，字符串用于文本本身。
- 替换设计时，同步更新调用方（包括宿主适配层）并移除被替代的路径。
- 行为或校验变更同时覆盖有效输入与对应的拒绝、缺失或冲突情形；将问题复现保留为回归测试。

## 验证

`npm run check` 依次运行构建、`tsc -p tsconfig.json`、`node --test` 与 `node scripts/build.mts --check`。
依赖真实文件事件的测试在无法监听文件的环境（如 Claude Code 沙箱）里跳过并写明原因，改动监听代码后要在沙箱外运行它们。
界面变更还要在宿主里实机验证，
例如在工作区用 `@miorin/dsh-plugin-shots`（`node tools/dsh-shots.mts`）与 `tools/dsh-web-drive` 检查 DSH 插件，
并重建依赖本包的适配层后运行它们的检查。

## 文档与提交

- 重排修改过的 Markdown 时，在项目根目录运行 `docs/scripts/reflow md <path>`（需要 Python 3.11+）。
- 在项目根运行 `prek install`，之后提交时会自动重排暂存的 Markdown。
  在受限沙箱内提交时，用 `PREK_HOME="${TMPDIR:?}/prek-dsh" git commit -m "<commit message>"`。
- 保持 `AGENTS.md` 与工作区共享模板逐字节一致。
