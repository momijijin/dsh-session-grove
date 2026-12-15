# DSH 版本兼容策略

## 结论

这个插件**没有按 DSH 版本编译多套代码，也没有启动时 `switch (version)`**。

当前策略是三层：

```text
1. package.json engines.dsh / peerDependencies
   → 插件管理器在安装/加载阶段拒绝明显不兼容的 DSH

2. src/adapters/dsh-capabilities.js
   → 启动时检测本轮真正依赖的 service/slot 签名

3. 业务代码的 feature detection / fail-soft
   → 可选服务缺失时降级，不把整个分组数据拖垮
```

DSH 的 plugin client 是 **单个客户端 bundle**，没有为插件准备 `#if DSH_VERSION` 之类的预编译指令。`esbuild` 的 define 是构建期常量，不会随宿主版本自动切换；用版本号写死分支反而容易把未测试路径带进发布包。

## 当前支持线

```text
主支持：@deepseek-ai/dsh 0.2.1-rc.2 / 0.2.1-rc.5 / 0.2.2-rc.1 / 0.3.0-rc.1 / 0.3.0-rc.2
插件 engines.dsh: >=0.2.0-rc.2 <0.4.0
插件 peerDependencies["@deepseek-ai/dsh-home-paths"]: >=0.2.1-rc.2 <0.4.0（0.4.0-beta.68 与官方 0.3 线对齐，已在 0.3.0-rc.2 实盘核验零兼容告警）
当前树：0.4.0-beta.68（发版准备批次；最新本地发布边界 v0.4.0-beta.67，2026-12-14；最新远端已发布 v0.4.0-beta.66，2026-11-16，GitHub Release + npm latest）

已验证 / 已适配宿主：
  community DSH Desktop Stable 2.0.18 (anywhere-labs) / DSH 0.2.1-rc.2
  community DSH Desktop 0.14.0 (dsh-desktop) / DSH 0.2.2-rc.1
  official DeepSeek Harness desktop 0.2.2.0 / DSH 0.2.2-rc.1
    （官方 bundle DSH host/core 隔离 A+；0.4.0-beta.60 在 0.2.1.0 / rc.5 上另含维护者桌面窗口验收）
  official DeepSeek Harness 0.3.0-rc.2（@deepseek-ai/dsh-desktop@0.3.0-rc.2 / @deepseek-ai/dsh@0.3.0-rc.2 / @deepseek-ai/dsh-desktop-runtime@0.3.0-rc.2，Node 24.22.3 / pnpm 11.28.5）
    （0.4.0-beta.68 已于 2026-12-15 通过用户真机桌面验收 PASS + 隔离 Playwright test:isolated 30/0/0 / test:ui-browser / test:locale-pack / test:all-locales 24/24（含 zh-MO 与真实浏览器插件详情页 meta.detail 本地化 README H1+H2 命中）；dsh plugin --profile desktop add 零兼容告警）
  DSH NEXT 2.0.28-next / DSH 0.3.0-rc.2（dsh-desktop-next 2.0.28-next）
    （0.4.0-beta.68 已于 2026-12-15 通过用户真机桌面验收 PASS + start-isolated-web.ps1 -HostRoot 隔离启动与 test:ui-browser PASS；前期 0.4.0-beta.67 在 DSH NEXT 2.0.27-next / 0.3.0-rc.1 上完成隔离 web 冒烟与 187 会话/24 批真实模型并发深度整理验收）

不预先承诺兼容：
  community DSH Desktop Beta（未纳入回归的实验构建）
  超出已测试 0.3.0-rc.2 的未来未验证 -next / 0.4+ 破坏性改动
```

包级声明是 `package.json` 的 `engines.dsh`；插件管理器使用同一 DSH 兼容性检查。官方 `@deepseek-ai/*` 运行时包（包括 `@deepseek-ai/schemastery`）使用 `peerDependencies`，由 DSH 宿主提供；插件安装时不再携带重复副本。

**兼容目标不是桌面壳名字。** 壳提供窗口和安装容器，插件实际依赖的是壳内置的 DSH core、Host service 和 client slot。官方版和社区 Stable 可能内置不同 DSH 版本或不同插件组合，因此必须分别实测。

## 桌面壳验证矩阵

| 桌面端/通道 | 支持状态 | 内置 DSH | 是否发布门禁 |
|---|---|---|---|
| community DSH Desktop Stable 2.0.18（anywhere-labs） | 支持；已验证（`.65`/`.66` 完整 A+ 与全语言基线） | `@deepseek-ai/dsh` 0.2.1-rc.2 | 是 |
| DSH Desktop 0.14.0（`dsh-desktop`，`resources/app.asar`，profile `dsh-profile-web`） | 支持；已验证（agent A+ 2026-11-17 / 11-28，0.14.0 / 0.2.2-rc.1；8px host inset） | `@deepseek-ai/dsh` 0.2.2-rc.1 | 待正式 release 决策 |
| official DeepSeek Harness desktop 0.2.2.0 | 支持；已验证（隔离 A+：`.67` 2026-12-14 `2e5e870` agent 跑 `test:isolated` 30/30 + `test:ui-browser` PASS；`.61` 为早期基线，`.60` 的 0.2.1.0 另含桌面窗口验收） | `@deepseek-ai/dsh` 0.2.2-rc.1 | 是 |
| official DeepSeek Harness `0.3.0-rc.2`（`@deepseek-ai/dsh-desktop@0.3.0-rc.2`） | **支持；已验证（`0.4.0-beta.68`，2026-12-15）**：用户真机桌面验收 PASS + 隔离 Playwright `test:isolated`（30/0/0，71 截图）+ `test:ui-browser` + `test:locale-pack` + `test:all-locales` **24/24 PASS**（含 `zh-MO` 与插件详情页 `meta.detail` 本地化 README H1+H2 命中）；`dsh plugin --profile desktop add` 零兼容告警 | `@deepseek-ai/dsh` 0.3.0-rc.2 / `@deepseek-ai/dsh-desktop-runtime` 0.3.0-rc.2 | 是（官方 0.3 线基线） |
| DSH NEXT `2.0.28-next`（`dsh-desktop-next 2.0.28-next`） | **支持；已验证（`0.4.0-beta.68`，2026-12-15）**：用户真机桌面验收 PASS + `start-isolated-web.ps1 -HostRoot` 自动识别隔离启动与 `test:ui-browser` PASS（前期 `.67` 在 `2.0.27-next` / `0.3.0-rc.1` 已完成隔离 web 冒烟与用户桌面深度并发整理验收） | `@deepseek-ai/dsh` 0.3.0-rc.2 | 是（0.3 线基线） |
| community DSH Desktop Beta (`DSH Desktop Beta`, `.dsh-beta`) | **不支持；不承诺兼容** | 可能不同 | 否 |

2026-12-15 的 `.68` 双桌面端验收与全量隔离 E2E（代码包 `dsh-session-grove-0.4.0-beta.68.tgz`，`1,415,800` B / 299 files / SHA-256 `9A8C417F…`，`lib/client.js` `1,502,405` B / `BBC72E91…`；E2E 套件 commit `f260d4a`）：① 用户在共享 `desktop` profile 上于 **Official DeepSeek Harness `0.3.0-rc.2`** 与 **`DSH NEXT 2.0.28-next`** 完成真机桌面验收 PASS（零兼容告警）；② Agent 在独立一次性临时 home 中于 Official `0.3.0-rc.2` 通过 Lane A `test:isolated`（port 4496，窄矩阵 30/0/0、71 截图、Tier D `280px`/`300px`/`360px` 标题保持展开与 `264px` 折叠回弹、preview geometry 560×560 / narrow sidebar 248px / body scroll 3659>466 / `[0,0,0]`、`ORGANIZE_GEOMETRY` PASS）与 `test:ui-browser`（`executedRatio=1`，`5174589 B`，`pageErrors=[]`），于 Lane B（port 4497，带 `ja-locale-pack`）通过 `test:locale-pack` 与 `test:all-locales` **24/24 PASS**（含 `zh-MO`、3 份繁体区域 `meta.detail` 指针与全部 24 语种插件详情页 README H1+H2 命中）；③ Agent 在 `DSH NEXT 2.0.28-next`（Lane C，port 4498）经 `start-isolated-web.ps1 -HostRoot` 自动识别 `DSH NEXT.exe` 与 `app.asar` CLI 后通过 `test:ui-browser`（`executedRatio=1`，`5175096 B`，`pageErrors=[]`）。6 分钟合成长跑 `test:organize-lifecycle` 未在 `.68` 重跑（最新记录仍为 `2e5e870` 的 47/47 PASS）。详细记录见 `docs/TEST-MATRIX.md`。

2026-12-14 的 `.67` 0.3 线适配与真机验收（`dsh-0.3` 洋葱圈适配器、`engines.dsh: >=0.2.0-rc.2 <0.4.0`）：在隔离 `DSH NEXT 2.0.27-next`（`@deepseek-ai/dsh 0.3.0-rc.1`）web 实例中完成无鉴权 `401`、`200 /control/doctor`、`200 /load`（`mode=webServerAuthorize`）、`200 /organize/status` 冒烟，并在用户真实 `DSH NEXT 2.0.27-next` 桌面端完成实际模型深度整理（含 187 会话 / 24 批多路并发深度整理、已分组级联三态树重整理、宽屏工作台及非中英多语言切换）实机验收。详细记录与历史 0.2 线隔离宿主实录见 `docs/TEST-MATRIX.md`。

2026-11-17 的 0.14.0 复跑是本机 agent debug run：`test:isolated`（fresh home `dsh-sg-e2e-20261117-154142`，port 4431；narrow matrix 30/0/0、71 截图）与 `test:ui-browser`（fresh home `dsh-sg-e2e-20261117-154430`，port 4432；`pageErrors []`）PASS。0.14.0 的 host inset 是 **8px**（community 2.0.18 是 12px）；e2e 改为测量 inset，因此 300px Tier D 的标题在 42–50px hysteresis 带内保持展开，而旧宿主仍在 300px 折叠。这个差异是宿主布局宽度造成的，不是插件崩溃；旧宿主证据仍保留。

2026-12-14 的 `.67` 稳定化验证（代码 HEAD `2e5e870`，code-evidence 包 **1,339,824 B** / 282 files / SHA-256 `40DDE3D4…`）在 official DeepSeek Harness 0.2.2.0（`@deepseek-ai/dsh` 0.2.2-rc.1）的两个独立一次性临时 home 中以 agent 运行通过 `test:isolated`（port 4461，narrow matrix **30/30**、preview geometry `560×560` / 256px / `3659>466` / `[0,0,0]`、organizer `320×180` → `288×153` at `(24, 19)`、`stubbedGET: true`、`organizerPosts: 0`）与 `test:ui-browser`（port 4462，`executedRatio: 1`，3,597,560 B）。本次运行不是用户桌面验收；同机未安装 Community Desktop，且 official 0.2.2.0 上 `test:locale-pack` 与 `test:all-locales` 受限于宿主初始欢迎遮罩（`_mask_14mp3_18` / `"Get started"`，两个旧 Community 口径脚本尚未关闭该遮罩），发版前仍需补跑新鲜的 locale 运行时扫描（详情见 `docs/TEST-MATRIX.md`）。

官方 A+ O 验证覆盖官方 bundle 的 DSH host/core 隔离 A+（`0.4.0-beta.60` 在 official 0.2.1.0 / DSH `0.2.1-rc.5` 上完成 `test:isolated` + `test:ui-browser` 的 profile 全量路径 PASS，2026-11-10；`0.4.0-beta.61` 又在 official 0.2.2.0 / DSH `0.2.2-rc.1` 隔离宿主复跑 `test:isolated` + `test:ui-browser` PASS）；`.60` 另在已安装桌面 profile 完成维护者验收；不代表官方桌面 profile 内所有第三方插件组合都已认证。`.60` 的 rc.5 宿主启动时可能记录一次 client `sessions service` 能力警告，但会话创建、分组与 A+ 全量路径均已通过；插件优先使用 `sessions.create`，并保留 rc.2 的 `startSession`/快照差分/`connectWorkspace` fallback。A+ 与 all-locales 都是手工本地证据：`.62` 的 community A+ C 四项（`test:isolated`、`test:ui-browser`、`test:locale-pack`、`test:all-locales` 23/23，385 locale keys）已于 2026-11-11 在 community 隔离宿主 PASS，与 official A+ O 的 `.61` 隔离运行相互独立；`.62` 的 official A+ O **未重跑**，不得写成 official `.62` 已通过。

## 插件详情多语种 `meta.detail` 命中规则（0.4.0-beta.68）

Official DeepSeek Harness `0.3.0-rc.2` 与 `DSH NEXT 2.0.28-next`（以及 `0.3.0-rc.1` / `2.0.27-next`）通过 `@deepseek-ai/dsh-plugin-detail` 读取 `locale/<lang>.json` 的 `meta.{title, description, detail}` 来渲染插件详情页：

- **19 份完整词典**：`locale/en.json` 指向 `README.md`，`locale/zh.json` 指向 `README.zh.md`，其余 17 份完整语种词典指向 `docs/readme/README.<lang>.md`（`docs/readme` 已加入 `package.json.files`）。
- **3 份繁体区域轻量指针**：新增 `locale/zh-TW.json`、`locale/zh-HK.json`、`locale/zh-MO.json`（每份仅含 `meta.{title, description, detail}`，均指向 `docs/readme/README.zh-Hant.md`），保证宿主在 `zh-TW`/`zh-HK`/`zh-MO` 区域标签下直接命中繁体中文详情文档，且不增加 `lib/client.js` 体积。
- **路径安全与运行时剥离**：所有 `meta.detail` 路径均经 `tests/docs/consistency.test.js` 按 `@deepseek-ai/dsh-plugin-detail` 安全规则校验（相对路径、仅 `/` 分隔、无 `..`/`.`/URL scheme、`.md` 后缀、磁盘文件存在且被 `package.json.files` 覆盖）；客户端 `src/client/i18n/resources.js` 通过 `stripMeta` 剥离 `meta`，不向 `t()` 注册非字符串键。

## 客户端 `react-dom` 打包与 React 19 耦合

整理弹窗通过 React portal 挂到 `document.body`（使侧栏折叠时窗口仍可交互）。`scripts/build-client.mjs` 将 `react-dom`（当前 `19.2.8`）的轻量 `createPortal` production 入口（约 6.5 KB）直接打包进 `lib/client.js`，同时保持 `react` 与 `react/jsx-runtime` 为 external、由宿主提供：

- **依赖与许可边界**：`react-dom` 保留在 `devDependencies`，宿主安装插件时不额外拉取；MIT 许可声明随包附在 `THIRD-PARTY-NOTICES.txt`。
- **安全审计门禁**：由于常规 `npm audit --omit=dev` 不覆盖 `devDependencies`，CI（`.github/workflows/ci.yml`，`ubuntu-24.04`）与发布流（`.github/workflows/release.yml`）显式运行 `node scripts/qa/check-bundled-audit.mjs`，仅对打包进客户端的依赖（`BUNDLED_CLIENT_PACKAGES = ['react-dom']`）执行 `high`/`critical` 门禁（fail-closed），不因未打包的纯开发工具误阻断。
- **React 19 peer 耦合**：打包进 `lib/client.js` 的 `react-dom` production 入口依赖宿主提供的 `react` 19 内部接口（`__CLIENT_INTERNALS`）。若未来宿主升级或更换 React 主版本，必须将 `devDependencies` 中的 `react` / `react-dom` 同步升级并重新构建 `lib/client.js`、补跑真实宿主回归，不能假定跨 React 主版本二进制兼容。

## 分组归档字段兼容（0.4.0-beta.62）

分组级 `archived` 是 `DOC_VERSION` 1 的 additive 字段，不做版本升级、不迁移：

- **旧文档**：缺少 `archived` 读取为 `false`，不报错、不拒绝、不触发 quarantine。
- **旧客户端 + 新 host**：旧客户端序列化整份 doc 时不带 `archived`；`store.commit` 在锁内按 group id 从 current doc 继承该 flag（显式 `true/false` 优先，新组按 `false`），所以旧客户端不会意外把归档组变回未归档。若旧客户端尝试改归档子树的结构，host 的 before-state 不变量会返回 409 `archive-frozen`（`reason` 为 `group-archived` 等），不写入、不 bump revision；旧客户端可能只显示泛化错误，这是可接受降级。
- **新客户端 + 旧 host**：旧 host 忽略 `archived` 且没有结构守卫；该字段通常随整份 doc 保留。客户端的 mutator 守卫仍在，但跨窗口/裸 HTTP 的权威兜底不存在——升级 host 后恢复。
- **备份 / save**：`save()` 新建 profile 没有 current doc，缺失按 `false`；备份恢复路径按备份内容原样写回，可能回到归档前状态，这是恢复语义例外。
- **降级 caveat**：从 `.62` 回退到旧版本时，`archived` 字段留在 JSON 中但旧版本不展示归档态、也不执行结构锁；重新升级后自动恢复，无需迁移。`DOC_VERSION` 始终为 1，旧版本不会因新字段拒绝文档。
- **控制协议**：`group.archive` 是独立操作；归档状态冲突返回 409，schema/类型错误仍是 422；批量操作顺序执行后以原始 doc 做整批终校验。

`docs/CONTRACTS.md` 是 frozen 历史契约，其中“Doc stores no … archive flags”指的是会话归档 flag 由 host 持有；分组级 `archived` 由 [ADR-004](adr/0004-group-archive-freeze.md) 记录为 additive extension，不改该文件。

## 智能整理的宿主能力（0.4.0-beta.67）

`organize` 默认关闭；开启后仍按请求时能力检测，缺失即 fail-closed，不回退成“0 个候选”，也不影响分组/归档等既有功能：

- 必需（双代适配）：
  - `llm`（`get('llm')` → `listProviders()` → `agentDefaultModel.currentSelection()` → `listModels(provider)` 四层，任一失败给 `no-llm`/`no-provider`/`no-model`）、`sessionQuery.listSessions`、`agents.get`、`workspaceRegistry.archivedSessionIds`（必须是数组；缺失给 `no-registry`，归档会话不会被当候选）；
  - **DSH 0.2 端口（`dsh-0.2`）**：`sessionProjectionCache.cachedSnapshot` 与 `cachedPredecessorTitle`、`sessionProjections.snapshot` 与 `stateOf`、`connection.requestRejection` 请求门禁；
  - **DSH 0.3 端口（`dsh-0.3`）**：`sessionProjections.getProjections` 与 `getProjectionsFromCache`（含 `acceptLowerFormatVersion` 前代标题回退）、`session.readonlyView().getState(key)` 活态读取、异步 `sessionPersistence.stat(id, { signal })`、`webServer.authorize` + `peer` 请求门禁与路由级 `auth`。
- 可选/降级：`sessionTitle.get`（缺失时回退投影 `title`）、`sessionPersistence.stat`（冷会话取不到指纹时该条计入 `unverified` 并跳过，不猜）；live 枚举还需要 `sessions.get`（缺失给 `no-query`）。
- 缺失时 `organize/status` 返回 `200 {available:false, reason}` 并禁用入口；`estimate` 返回 `409 organize-unavailable{reason}`；配置关闭时 `status`/`estimate`/`apply` 返回 `403 organize-disabled`，`run/status` 与 `cancel` 不受门禁（用于观察或停止已有任务）。DSH 版本范围为 **`>=0.2.0-rc.2 <0.4.0`**。
- 0.2.2 及 0.3 起 `ctx.slots` 服务由 `@deepseek-ai/dsh-client-ui-renderer` 提供（`dsh-client-ui-slots` 是纯 core）；插件入口仍以 `inject: ['slots']` 等待服务，`dsh.client.inject` 同时列出 `ui-slots`（兼容旧宿主，宿主无该 row 时会跳过）与 `ui-renderer`。能力探测按服务签名，不按包名猜。

对于未验证的 Beta 通道或超出 `0.3.0-rc.2` 的未来破坏性 `-next` / `0.4+` 变更，不预先承诺兼容，需按新版本适配器与回归验证后纳入矩阵。

## 运行时检测

`src/adapters/dsh-capabilities.js` 只报告能力，不猜版本：

```text
host required:
  webServer.register

host optional:
  tools.register
  ctx.inject
  sessions.get / sessions.list
  workspaces / workspaceRegistry（含 archivedSessionIds）
  sessionTitle.get / sessionTitle.rename
  sessionQuery.listSessions / readTitleSnapshots
  sessionPersistence.stat
  sessionProjectionCache.cachedSnapshot / cachedPredecessorTitle
  sessionProjections.snapshot / stateOf
  agents.get
  llm.prepareCall / llm.stream
  connection / configForms

client required:
  slots.register
  slots.inject
  sessions service

client optional:
  sessions.using / sessions.list.getSnapshot
  workspaces.list.getSnapshot
  uiWorkspace.pickDirectory / connectWorkspace
  layout / remoteAccess
  locale service
  configForms
```

- 缺少 **required**：插件记录 `missing ... capabilities`，不会假装正常。
- 缺少 **optional**：相应功能隐藏或返回明确失败，分组文件仍保留。
- 不把“版本号相同”误当成“API 相同”。

## 破坏性升级会发生什么

不会保证“零修改继续运行”。如果未来 DSH 改动：

- `webServer.register` 签名；
- slot 名称或注册方式；
- `sessions` / `uiWorkspace` 的公开方法；
- 原生工具 service 形状；
- 宿主客户端 bundle 加载协议；

则可能出现：

```text
侧栏不注册 / 设置卡不出现 / 原生工具不可用
```

但不会主动删除 `dsh-session-grove.json`；分组数据文件仍可作为恢复源。最坏情况下需要安装更新版本的插件或回滚 DSH。

## 版本适配器选择器

已把多 release line 的扩展点独立为洋葱圈双代适配器：

```text
src/adapters/dsh-0.2.js          0.2 release line 适配器（requestRejection / cachedSnapshot / stateOf / shared readColdStatWith(false)）
src/adapters/dsh-0.3.js          0.3 纯净 release line 适配器（仅 webServer.authorize + peer，不再误要求 connection；仅 0.3 getProjections/getProjectionsFromCache/readonlyView；shared readColdStatWith(true)）
src/adapters/dsh-selector.js     显式注册表 + 精确版本选择 + 同代一致 fence/routeAuth + 统一双代 host 端口（fail-closed 中性诊断）
src/adapters/client-locale-port.js 客户端 locale 端口（纯适配器：ctx.inject(['locale']) 响应绑定、安全分片/降级注册、快照读取与订阅）
tests/host/dsh-adapter-matrix.test.js  双代 fence/routeAuth/projection/版本矩阵与静态泄漏守卫
tests/client/dsh-selector.test.js      版本与双代端口矩阵
```

当前矩阵：

```text
dsh-0.2  >=0.2.0-rc.2 <0.3.0   tested: 0.2.2-rc.1
dsh-0.3  >=0.3.0-rc.1 <0.4.0   tested: 0.3.0-rc.1（实盘验证至 0.3.0-rc.2 / DSH NEXT 2.0.28-next）
```

选择规则：

- 宿主暴露 `dshVersion` / `runtimeVersion` 时，按精确版本选择对应 release line 适配器；
- 版本存在但不在矩阵内（如未来 `0.4.0`）：host 拒绝挂载，不猜测；
- 宿主未暴露稳定版本 service 时，回退到能力检测并由 `dsh-selector.js` 按实际服务签名路由到 `dsh-0.2` 或 `dsh-0.3` 端口；
- 未来新增 `0.4` 支持时，继续新增 `dsh-0.4.js` 并注册，不在主流程写 `if (version >= ...)`。

## 为什么优先能力检测

- 目前 community Stable 与 official 两个桌面族都已有隔离实例证据（`.65` 为历史 community A+ C，2026-11-13：agent debug run at the user's explicit request，S1–S6 lane 两个 fresh home（ui-browser 重试复用同一 home）`test:isolated`（narrow matrix 30 pass）+ `test:ui-browser` PASS，不是用户桌面验收；S7 后又以 F868 包（842,325 bytes）在 fresh home `160323` 复跑 `test:isolated` PASS（narrow matrix 30 pass、71 截图、新菜单用例通过）；release lane 用 final pack（849,797 bytes / `1AB22F70…`）在 fresh home `174117`（port 4494）`test:isolated` PASS（30/0/0、71 截图），在 fresh home `174505`（port 4495，带 `e2e/fixtures/ja-locale-pack`）`test:locale-pack` + `test:all-locales` 23/23 PASS，S7 菜单 5 条手工验收 2026-11-13 用户桌面 PASS（profile `desktop`，plugin `0.4.0-beta.65`，`lib/client.js` 662,743 B / `01F2B5B6…`），e2e 与 release lane 均为 agent 执行；official A+ O 为 `0.4.0-beta.61`；`.64` / `.65` 的 official A+ O 均未重跑；其后 `.66` release-lane 证据见 `docs/TEST-MATRIX.md` 的 `.66` 块）；仍不为“壳名”写死版本分支，写死分支等于发布未测试代码。
- DSH 的扩展点本身是 service/slot 组合，能力检测比版本判断更精确。
- 插件管理器已经承担版本范围拒绝；插件内部重复版本判断会制造双重真相源。

真正需要平行支持时，才补对应版本的独立适配器实现和测试矩阵。

## 升级检查清单

1. 用目标 DSH 安装新包。
2. 打开 Plugins 详情，确认第一层设置卡出现。
3. 做一次分组拖动/commit。
4. 检查 `/load` 和 `/dsh-session-grove/events`。
5. 调用 `session_grove_control` action `doctor`，或运行 `node scripts/session-grove-control.mjs doctor`，核对 host capabilities、storage、gates 和 routes。
6. 开启 `controlApi` 后调用一次 `session_grove_control` state。
7. 运行 `npm test` 和 `npm run test:isolated`。

## 平台支持矩阵

插件 runtime 是纯 JS/Node + DSH，没有 PowerShell 运行时依赖；`scripts/qa/*.ps1` 只是维护者测试工具，不随 npm 包发布。

| 平台 | Node/单测 | 构建/打包 | 真实 DSH UI |
|---|---|---|---|
| Windows | 本地已验证 | 本地已验证 | 本地已验证 |
| Linux | CI 已验证 | CI 已验证 | 未验证 |
| macOS | CI 已验证 | CI 已验证 | 未验证 |

当前 CI 在 Ubuntu、Windows、macOS 上运行 Node 层检查（coverage gate 仅 Ubuntu）：

```text
npm ci
语法检查
单元/契约测试 + UI runtime smoke（具体数字随所跑的树不同，见下）
客户端构建
coverage gate
npm pack --dry-run
```

CI **上一次**运行记录详见工作流历史；当前 `.68` **本地**树（2026-12-15，`feature/fix-68-host-i18n-refactor`）为 **2270** 项单元/契约测试（含 **231** 项 `check:core` 与 `N=1,500` 性能回归门禁）+ **111** UI runtime cases（coverage **94.87 / 90.14 / 90.09**，外加 `scripts/qa/check-bundled-audit.mjs`、22 份 locale / 19 份 README 一致性测试与整目录 `check:lib` 零 `require.async` 门禁），并已在 Windows 完成 Official DeepSeek Harness `0.3.0-rc.2` 与 `DSH NEXT 2.0.28-next` 用户真机桌面验收及隔离 Playwright 门禁（详见 `docs/TEST-MATRIX.md`）；`.68` 尚未在 GitHub Actions CI 运行，其 CI 结果以 PR 为准。历史本地/CI 基线保留：`.67`（`1445a86`）2249 + 96（`2e5e870` 2181 + 96）、`.65` 1031 + 45、`.63` 914 + 42、`.62` 907 + 41、`0.4.0-beta.61` 726、`v0.4.0-beta.60` 699、`v0.4.0-beta.59` 529。

它**不能**证明真实 DSH UI、真实 fence、sidebar slot、dshmarket 安装/更新在三个平台都可用。Linux/macOS 的真实 UI 在完成真实宿主回归前属于 experimental。

发布侧另有 `.github/workflows/release.yml`，只在版本 tag push 时运行 `npm run check:style`、`npm run check:lib`、`npm run check:coverage`、`npm run check:ui`、`npm run check:release`（版本一致 / tag 匹配 / release note / 客户端版本戳 / 打包路径）与 `node scripts/qa/check-bundled-audit.mjs`（打包依赖 `react-dom` 的 `high`/`critical` 审计），并生成 `SHA256SUMS` 随 tgz 上传。A+（`npm run test:isolated`）与 all-locales 是维护者本地手工证据，不在 CI / release workflow 中自动执行。

## 分发与更新

`dsh-session-grove` 已上架 **dshmarket**（`awesome-dsh-plugin` 目录）；GitHub Release 附件与本地 tarball 仅维护者/调试路径。

更新责任属于 **dshmarket / 插件管理器**，不属于插件设置页：

- 插件不实现自更新，也不内置下一版本下载地址；
- dshmarket 从 `awesome-dsh-plugin` 精选目录获取条目；
- 用户通过 dshmarket 安装和更新（目录条目已上架）；
- 不要混用本地 tarball 安装与市场更新：先通过市场重装一次，让安装来源绑定到市场。

提交目录条目的位置是 `awesome-dsh-plugin/awesome-dsh-plugin`，不是 `dshmarket` 应用仓库。
