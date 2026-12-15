# dsh-session-grove

[English](README.md) · [简体中文](README.zh.md) · [繁體中文](docs/readme/README.zh-Hant.md) · [日本語](docs/readme/README.ja.md) · [한국어](docs/readme/README.ko.md) · [Deutsch](docs/readme/README.de.md) · [Français](docs/readme/README.fr.md) · [Español](docs/readme/README.es.md) · [Português](docs/readme/README.pt.md) · [Italiano](docs/readme/README.it.md) · [Nederlands](docs/readme/README.nl.md) · [Polski](docs/readme/README.pl.md) · [Русский](docs/readme/README.ru.md) · [Türkçe](docs/readme/README.tr.md) · [Tiếng Việt](docs/readme/README.vi.md) · [ไทย](docs/readme/README.th.md) · [Bahasa Indonesia](docs/readme/README.id.md) · [हिन्दी](docs/readme/README.hi.md) · [العربية](docs/readme/README.ar.md)

DSH Desktop 侧栏上的自由分组层：把不同工作区的会话归入同一分组，**不改变**会话的官方工作区归属、日志或 `workspace.json`；插件单独存一份分组记录。

- 归组只改插件自己的记录和会话在自由分组视图里的位置；
- 官方工作区归属、工作区注册表和会话日志从不改写；
- 会话标题与归档状态只会因用户显式操作或 opt-in 的 `controlSessions` API 改变；
- 从不写 `workspace.json`。

## 概览与兼容性

**图文使用文档：<https://momijijin.github.io/dsh-session-grove-docs-site/>**

覆盖安装与 60 秒上手、分组、会话归组、分组配置、搜索筛选、头部状态、设置与 AI 控制、数据与备份、常见问题，以及逐版本更新说明。首次启动的入口提示/说明卡与插件设置页都提供同一入口。

- 当前版本：**0.4.0-beta.68**（2026-12-15 发版准备批次；最新本地发布边界 **v0.4.0-beta.67**，2026-12-14；最新远端发布 **v0.4.0-beta.66**，2026-11-16）
- 宿主兼容范围：`>=0.2.0-rc.2 <0.4.0`（`peerDependencies["@deepseek-ai/dsh-home-paths"]`: `>=0.2.1-rc.2 <0.4.0`）；完整适配**官方 DeepSeek Harness `0.3.0-rc.2`** 与 **`DSH NEXT 2.0.28-next`**（`0.3.0-rc.2`，经 `dsh-0.3` 适配器），并保留已验证的 `0.2.x` 宿主支持（社区版 DSH Desktop Stable 2.0.18 / `0.2.1-rc.2`、DSH Desktop 0.14.0 / `0.2.2-rc.1`、官方 DeepSeek Harness 桌面版 0.2.2.0 / `0.2.2-rc.1`）——详见 [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)
- 不支持：社区版 DSH Desktop Beta 及超出 `>=0.2.0-rc.2 <0.4.0` 的未验证破坏性通道
- CI 在 Ubuntu/Windows/macOS 运行 Node 层门禁；真实 DSH UI 仅在 Windows 完成实测
- **19 语种内置支持**：633 条 UI 词条全量同步内嵌于压缩后的单文件 `lib/client.js`（零 `require.async`），实时跟随宿主语言切换（无独立插件语言开关），并经 DSH `meta.detail` 提供 19 份原生本地化 README 详情页（含 `zh-TW`/`zh-HK`/`zh-MO` 繁体区域指针）——详见 [docs/I18N.md](docs/I18N.md)
- 开源协议：MIT

## 安装

1. 通过 **DSH 插件市场（dshmarket）** 搜索安装 `dsh-session-grove`，或使用 CLI 安装：
   ```bash
   dsh plugin add dsh-session-grove
   ```
   宿主提示时重启 DSH Desktop 即可生效。
2. 安装与更新均由 DSH 插件市场 / 插件管理器统一管理；插件不自更新。
3. 从旧 `dsh-session-groups` 包身份升级不会自动迁移数据，手动迁移请见 [docs/MIGRATION-0.4.md](docs/MIGRATION-0.4.md)。

本地 tarball 安装仅用于维护者调试，详见 [docs/RELEASE.md](docs/RELEASE.md)。

## 快速上手

1. 点击工作区标题行的网格图标进入**自由分组**；首次启动会显示一次性入口提示并附文档链接。
2. 新建一个分组。
3. 将任意工作区的会话拖入分组；拖拽组头可排序或嵌套（最多 8 层）。
4. 把会话拖出分组即可回到「未归组」。

## 核心能力

- **自由嵌套分组与拖拽**：在官方工作区视图与自由分组视图之间自由切换；支持分组新建、重命名、图标、预设色/自定义色、拖拽排序改父级（最多 8 层，并支持移回根层级）、折叠、带目标选择的删除，以及侧栏拖拽调宽。
- **跨工作区会话管理**：跨工作区归组、组内新建会话、打开/重命名/归档、分叉到原分组、复制 Session ID；支持按标题/工作区/分组路径搜索，以及头部执行中/待介入/未读计数。
- **归档冻结防误改**：会话与分组两套独立归档三态；归档分组会将整棵子树冻结为结构只读，同时其中会话仍可正常打开查阅。
- **多 Profile 预设与预览切换**：维护多套命名分组方案，切换前展示只读差异预览，支持一键撤销切换与方案归档。
- **AI 智能整理（可选，默认关闭，仅通过宿主 `ctx.llm` 调用）**：支持未分组与活跃自定义分组的级联三态候选树勾选（大列表自动虚拟化）、快速/深度双模式与多路并发（`1..8`）、固定底栏内联估算确认、子阶段与实时在飞进度、可编辑持久化预览（支持大列表虚拟化、按需目标选择器、两步安全合并与保持原位分离）、单次防重原子应用与严格可撤回。
- **AI 控制（可选）**：通过宿主原生 `session_grove_control` 工具提供自动化能力（所有门禁默认关闭）。
- **19 语种内置同步切换与本地化详情**：实时跟随宿主语言（含阿拉伯语 RTL 布局），并在插件详情页展示对应母语 README。

## 配置

**Plugins → dsh-session-grove** 页面顶部为文档入口，下方包含六个默认关闭的开关：`diagnostics`、`debugProbe`、`controlApi`、`controlSessions`、`controlDestructive`、`organize`。每个开关均附有行为与安全影响提示；破坏性控制需显式确认。安全边界与 AI 控制说明见[设置与 AI 控制](https://momijijin.github.io/dsh-session-grove-docs-site/2026/11/12/设置与%20AI%20控制/)。

## 数据与备份

分组记录存放在 `<dshHome>/storages/`（`dsh-session-grove.json`、配置注册表以及每个命名配置独立目录），支持先复制隔离再原子恢复的 `.bak` 备份机制。官方工作区与会话数据从不写入。卸载插件只恢复官方视图，分组数据保留以便重装后继续使用。详见[数据、备份与恢复](https://momijijin.github.io/dsh-session-grove-docs-site/2026/11/12/数据、备份与恢复/)与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 已知限制

- 头部统计只计入显式归组或显式未归组的会话；
- 视图、折叠与弹窗状态按窗口独立维护；跨窗口并发冲突返回 409 并采用/刷新服务端确认状态，不做实时合并；
- 当前激活 Profile 对整个 DSH 实例全局生效；
- AI 控制可读写选定 Profile，但不能切换当前激活 Profile；
- 搜索最多返回 20 条匹配；
- 智能整理对超过 80 条的候选树与预览列表启用虚拟化；侧栏折叠子树仍由 `buildRenderTree` 构建。

## 文档与开发

- 文档总索引：[docs/INDEX.md](docs/INDEX.md)
- 宿主兼容性矩阵：[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)
- 架构说明：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 国际化架构：[docs/I18N.md](docs/I18N.md)
- 旧版 `dsh-session-groups` 迁移指引：[docs/MIGRATION-0.4.md](docs/MIGRATION-0.4.md)
- 测试矩阵与发布说明：[docs/TEST-MATRIX.md](docs/TEST-MATRIX.md)、[docs/release-notes/](docs/release-notes/)、[GitHub Releases](https://github.com/momijijin/dsh-session-grove/releases)

```powershell
npm run check:style
npm test
npm run build
npm run check:lib
npm run check:ui
npm run check:coverage
npm run check:release
```

## 许可

MIT，见 [LICENSE](LICENSE)。
