# 架构：纯函数核心 + DSH 适配器

当前实现：**0.4.0-beta.68**（2026-12-15 发版准备批次；最新本地发布边界 `v0.4.0-beta.67`，2026-12-14；最新远端已发布 `v0.4.0-beta.66`，2026-11-16，GitHub Release + npm latest）<br>
支持宿主：`@deepseek-ai/dsh` 0.2.1-rc.2 / 0.2.1-rc.5 / 0.2.2-rc.1 / 0.3.0-rc.1 / 0.3.0-rc.2（`engines.dsh`: `>=0.2.0-rc.2 <0.4.0`，`peerDependencies["@deepseek-ai/dsh-home-paths"]`: `>=0.2.1-rc.2 <0.4.0`）<br>
壳验证范围：`.68`（2026-12-15）已完成 **Official DeepSeek Harness `0.3.0-rc.2`** 与 **`DSH NEXT 2.0.28-next`** 用户真机桌面验收 PASS，并由 agent 在独立临时 home 完成 Official `0.3.0-rc.2` `test:isolated`（窄矩阵 30/0/0、71 截图）、`test:ui-browser`、`test:locale-pack`、`test:all-locales`（**24/24 PASS**，含 `zh-MO` 与插件详情页 `meta.detail` 本地化 README H1+H2 命中）及 `DSH NEXT 2.0.28-next` `test:ui-browser` PASS（`test:organize-lifecycle` 47/47 仍为历史 `2e5e870` 记录）；详见 [TEST-MATRIX.md](TEST-MATRIX.md)。<br>
明确不支持：未经适配的旧版 Beta 壳或 `@deepseek-ai/dsh >=0.4.0`（Official DeepSeek Harness `0.3.0-rc.2` 与 `DSH NEXT 2.0.28-next` 已由纯化后的 `dsh-0.3` 适配器支持并通过实测，见 [COMPATIBILITY.md](COMPATIBILITY.md)）<br>
分发状态：`.60` 已上架 dshmarket；GitHub Release 附件与本地 beta tarball 仅维护者/调试路径。`.62` 是更早的发布版本（分组归档 + 双三态 + 结构锁）；`.63` 已发布（2026-11-12，首次引导漏斗 + 就地提示 + 文档站点入口），README 已瘦身为入口页；`.64` 已发布（2026-11-12，浮层统一策略）；`.65` 已发布（2026-11-13，对话框键盘时序修复 + 菜单滚动稳定性（S7）+ 架构债清理）；`.66` 已发布（2026-11-16，侧栏性能批次）；`.67` 为本地发布边界（2026-12-14，智能整理 + 初始 `dsh-0.3` 适配器）。<br>
测试基线（`.68`，2026-12-15，本地 Windows）：**2270/2270** unit/contract（含 **231/231** `check:core` 与 `N=1,500` 性能回归门禁）、**111/111** UI runtime、**633 UI keys × 19** 完整词典（`meta.{title, description, detail}` 由 `stripMeta` 在客户端运行时剥离，另含 3 份繁体区域指针 `locale/zh-{TW,HK,MO}.json` 与 19 份多语种 README；全部 19 套运行时词典同步压缩内嵌于单文件 `lib/client.js`，磁盘 **1,502,405 B** / SHA-256 `BBC72E918FC9E244DA228020AD77B240565295DA449E1A3E65BED208F5C8AF16`，零 `require.async`，0 废弃分片），coverage **94.87% lines / 90.14% branches / 90.09% functions**（阈值 92/80/85）；`check:style`（328 files）、`check:lib`（`6a88d8dc9699`）、`check:release`（27/27 paths）、`tests/docs/consistency.test.js`、`check-bundled-audit.mjs`（`react-dom`，threshold `high`）与 `npm pack --dry-run`（299 files）全绿；双桌面端用户验收与隔离 E2E 实录详见 [TEST-MATRIX.md](TEST-MATRIX.md)。

插件按洋葱圈分层，宿主升级时只改外圈。

## 图层

```text
src/core/        纯函数核心：无 React、无 DSH、无 DOM、无存储
src/shared/      共享领域内核：GroupDoc 模型、常量（host/client 都可依赖）
src/adapters/    DSH 版本相关适配器：runtime 注入、locale、slot、storage
src/client/      DSH 客户端 UI 与交互编排
src/host/        DSH host 路由 / fence / store
src/index.js     Cordis host 入口
```

## 核心规则

- `src/core/**` 只能依赖自身、`src/shared/**` 中的纯常量/模型，以及标准 JavaScript。
- `src/shared/**` 是共享领域内核，必须保持纯函数、无 React/DSH/DOM/存储依赖；host 和 client 都允许依赖它。唯一平台能力是 `globalThis.crypto` 用于生成 UUID。
- 目前不把 `src/shared/model.js` 物理迁入 `src/core`：它是 host/client 共同消费的稳定领域层，迁移只会制造 22 处 import churn，不增加隔离价值。边界测试直接覆盖 `src/shared`。
- `src/core/**` 不允许 import：
  - `react` / `react-dom`
  - `@deepseek-ai/*`
  - `src/client/**`、`src/host/**`、`src/adapters/**`
  - `document`、`window`、`localStorage`、`globalThis` 等宿主全局
- 宿主 API 变化时优先改 `src/adapters/**` 或 `src/client/**`；只要插件功能不变，`src/core/**` 不改。
- 核心函数必须能直接用 Node 测试，不需要浏览器、DSH 窗口或真实 profile。
- 依赖方向由 `tests/core/dependency-direction.test.js` 强制：
  - `shared` 只能依赖自己
  - `core` 只能依赖 `core` / `shared`
  - `adapters` 只能依赖 `adapters` / `core` / `shared`
  - `client` 只能依赖 `client` / `core` / `shared` / `adapters`
  - `host` 只能依赖 `host` / `core` / `shared` / `adapters`
  - `src/index.js` 是 composition root，可依赖 `host` / `core` / `shared` / `adapters`；`adapters` 只承载 DSH 版本相关能力检测与双代 host 端口（且禁止导入 `node:*` 以保持浏览器 bundle 安全），不向上依赖 client/host。
- `npm run check:core` 独立加载全部核心模块，不启动 DSH。

## 浮层统一策略（0.4.0-beta.64）

所有浮在分组视图之上的表面共用一套定位策略，窄侧栏、小窗口、缩放视口与 RTL 不再各自发明几何。

- `src/core/popover-position.js`（纯几何，无 DOM/React）
  - `resolvePopoverRect({ anchor, size, viewport, align, rtl, gap, padding, maxWidth, maxHeight, flip })`；`size` 是 **border-box 外框**，所以把测得的 `offsetWidth`/`offsetHeight` 回灌不会让面板被自身的 padding/border 撑大；
  - `align` 是逻辑边（`inline-end`/`inline-start`），RTL 镜像到相反的物理边；
  - 解析顺序：首选边 → 越界翻边（flip）→ 仍越界才 clamp；`horizontal` 返回实际策略（`inline-end`/`inline-start`/`flipped`/`clamped`）；
  - 高度按所选一侧的剩余空间限高（下方 `vh - pad - topBelow`，上方 `anchor.top - gap - pad`，两侧都放不下才用整个 `vh - 2*pad` 并标 `vertical: 'clamped'`）；设计高不会压过视口；
  - 非有限/负值/零视口回退到 `padding`，不产出 NaN 坐标；常量 `POPOVER_GAP` / `POPOVER_VIEWPORT_PADDING` / `POPOVER_MIN_USABLE_HEIGHT`。
- `src/client/floating-panel.js`（`useFloatingPanel`）
  - 同一个 `useLayoutEffect` 里两段测量：设计常量 → 真实 `offsetWidth`/`offsetHeight`，都在首帧绘制前完成；
  - 只有任一数值变动 ≥1px 才写 DOM，测得的宽度回灌因此收敛而不是逐轮增长（I5）；
  - `window.resize` + 触发器上的 `ResizeObserver` 重排；
  - I2 自检：每次打开用 `elementFromPoint` 探测面板四角内缩点；未命中则把面板折进最近的 `overflow != visible` 祖先并写 `data-fallback="clip"`（正常路径该属性不存在），宿主 `transform`/`filter` 让 fixed 重新被包含时退化为被裁剪的盒子而不是直接消失；
  - `maxHeightCap`：内容自适应面板按视口高减 `2*padding` 取上限，避免“设计高 0”被当成 `max-height: 0` 而恒零高。
- 三个状态 popover（running/blocked/unread）与配置 popover 改为 `position: fixed`，`left`/`top`/`width`/`max-height` 由挂载器写入；CSS 只留静态首帧约束：`box-sizing: border-box`、`max-width: min(<设计值>, calc(100vw - 16px))`、`max-height: calc(100vh - 24px)`（配置 popover 沿用自身的 `60vh` 静态兜底）。原来的物理 `left`/`right` 边锚与 RTL 物理边覆盖已删除（逻辑边在 JS 里解析）。
- `src/core/menu-position.js` 的 `menuBoxLimits({ viewport, top, maxWidth })` 只把 **box** 委托给 `resolvePopoverRect`：宽度上限 `min(maxWidth, vw - 2*pad)`、高度取 `top` 以下的剩余空间；**位移夹取保留原实现、不委托**（`clampMenuPosition` 的实现与返回形状逐值不变，指针锚定的菜单不继承元素锚定的翻边语义）。
- additive 属性（不改 testid / class 契约）：`data-placement`（实际策略：逻辑 token、`flipped` 或 `clamped`）、`data-width`（取整的实测 root 宽）、`data-title-collapsed`、`data-fallback="clip"`。
- 紧凑态由实测驱动：`data-narrow` 取 `.dsg-root` 实测宽，377/385 滞回（首帧用 `appliedWidth - 12` 估计），不取头部行溢出——flex 行只会压缩标题、不会溢出，溢出判据永远不会触发。`data-title-collapsed` 量的是始终参与布局的 `.dsg-header-title` 可用宽（扣 24px chevron 与 4px/窄态 2px 内联间距，<42 折叠、≥50 恢复），绝不量被隐藏的 label（隐藏后读 0，会把自己永久锁在折叠态）。
- 5 个 header 触发器（3 个状态按钮、视图选项、配置 chevron）关闭后统一 `focus({ preventScroll: true })` 回焦：`wasOpen` 记录，回焦放在关闭后的 `useEffect` 里，避免被浏览器默认聚焦覆盖；首帧不抢焦。行菜单既有回焦不动。

## 菜单关闭与滚动语义（0.4.0-beta.65 S7）

行菜单（组/会话）的关闭条件在 `.65` 收窄：frozen `docs/CONTRACTS.md` 里 V1.1（0.2.7）的旧描述“Escape/外部/滚动/resize 关闭”只保留其余三项，**“任意滚动关闭”不再成立**；该文件是 frozen 历史契约，不追溯修改，当前行为以本节为准。

- **源行祖先容器 scroll** → 关闭：菜单锚在源行上，只有源行自己的祖先滚动容器（左侧分组树）会移动锚点。判定为 `target.contains(row)`（O(1)）。
- **row 失效** → 关闭：`row.isConnected === false`（流式重渲染把行替换掉）时允许**一次** `menuSourceRow(menu)` 重查；仍找不到才关闭。
- **resize** → 关闭：`plugin-host.js` 的 window `resize` 监听（`closeMenuOnResize`）保留。
- **无关容器 scroll 忽略**：右侧会话区自己的滚动容器不是源行祖先，`scrollAffectsMenu` 返回 `false` 后直接 return——不 dispatch、不 setState、不触发 `GroupsView` 重渲染；流式自动滚动因此不再关闭菜单。
- **scroll 路径无布局读、无子树查询**：每次 scroll 最多一次 `target.closest('.dsg-menu, .dsg-dialog')` 祖先检查，加上行缺失/detached 时的一次 `menuSourceRow` 重查；不做 `querySelectorAll`，也不调用 `getBoundingClientRect` / `getComputedStyle` / `offset*` / `scrollTop`（源行只在菜单打开时缓存一次）。
- **监听器所有权**：`MenuPopover`（`src/client/session-menu.js`）在 `useEffect([menu])` 里挂 `document` 的 `scroll`（`{ capture: true, passive: true }`），菜单关闭/卸载时移除；`plugin-host.js` 不再有 document scroll 监听，避免双监听。`menuSourceRow` / `scrollAffectsMenu` 在 `src/client/groups-view-menu-handlers.js`（React-free），由 popover 单向 import。
- 菜单定位/夹紧、outside pointerdown、Escape、菜单项 action 与公开 testid/ARIA 均不变。

## 侧栏性能与观测（0.4.0-beta.66）

`.66` 是侧栏性能批次，新增 4 个 DOM-free 客户端模块与一层可控观测：

- `src/client/frame-batch.js`：一帧合并器，同一帧只保留最新回调（dialog 手势与自定义滚动条共用）。
- `src/client/dialog-frame.js`：dialog move/resize 指针按 rAF 合并、滚动条 thumb 按帧重算，挂载首测与 thumb 拖动保持同步。
- `src/client/drag-frame.js`：拖拽目标 70ms 候选保持 + 100ms 滑窗速度门控（0.5 px/ms，40ms 子窗升级）+ 拖拽期分组名缓存。
- `src/client/width-gesture.js`：拖宽手势的 begin/end/isActive/onEnd 极小状态，未分组段测量与 chrome 测量共用同一闸门。
- perf 子系统（`src/client/perf.js` + 宿主 `POST /dsh-session-grove/perf`）：**默认关闭**；客户端 `localStorage['dsh-session-grove.perf']` 与宿主插件配置 `perf` 两端可开。开启后按 `gesture`/`window`/`final` 写 NDJSON 到 storage 目录的 `dsh-session-grove.perf.ndjson`，只含计数、耗时、尺寸、组件名与版本，不含会话 id、标题、分组名。`npm test`（Node 无 DOM）不启动 reporter，`check:ui` 不受影响。

## 智能整理（0.4.0-beta.67）

智能整理是 **additive** 的 A 阶段能力，默认关闭，路由常驻、配置在请求时判定。关闭时不能估算、开始、取结果或应用；任务状态和显式停止仍可用。`GroupDoc` schema 不变（`DOC_VERSION` 仍 1），`/load`/`/commit` 的请求/响应形状不变，`docs/CONTRACTS.md` 保持 frozen、不动。生命周期验收与历史宿主验收分开记录，见 [TEST-MATRIX.md](TEST-MATRIX.md#background-organize-lifecycle-t6--2026-11-19)。

Host（`src/host/organize-*`）：

- `organize-enumerator.js`：能力探测 + 候选枚举。只做一次 `sessionQuery.listSessions()` 加内存/projection 读取（live：`sessionProjections.snapshot`/`stateOf`、`sessionTitle.get`、`session.seq`；冷：`sessionProjectionCache.cachedSnapshot`/`cachedPredecessorTitle`、`sessionPersistence.stat`），**零日志 I/O**——不调用 `readTitleSnapshots`/`readSession`/`open().read()`。`llm` 四层探测（`get('llm')` → `listProviders()` → `agentDefaultModel.currentSelection()` → `listModels(provider)`）与 `sessionQuery`/`sessionProjectionCache`/`sessionProjections`/`agents`/`workspaceRegistry` 缺失时 fail-closed（`no-llm`/`no-query`/`no-cache`/`no-projections`/`no-agent`/`no-registry`），不把归档会话当候选，也不把“能力缺失”显示成“0 个候选”。
- `organize-models.js`：借用宿主原生模型目录，只返回可路由模型和各自的思考档位；整理选项不写回会话或全局设置。
- `organize-llm.js`（1,074 行）/ `organize-pool.js`（145 行）/ `organize-budget.js` / `organize-limits.js`：唯一的模型调用边界，只走宿主 `ctx.llm.prepareCall` → `stream`。`.68` 将纯提示词/归并逻辑抽入 `src/core/organize-prompt.js`，将纯 JSON 提取/回复解析/用量归并与错误分类抽入 `src/core/organize-reply.js`，并将快速批、深度摘要与深度聚类的三套重复并发池收敛为共享可取消工作池 `src/host/organize-pool.js`（供 `organize-llm.js` 与 `organize-service.js` 共用）。估算、发送、单批上限与超时缩放结合所选模型的原生窗口/最大输出元数据与宿主 `tokenMeter.estimateMessage`；`defaultMaxTokens` 是默认基线，不是硬上限。缺少可校验元数据或最小请求仍超限时不发送，不静默换模型或档位。`promptGroups` 附带通用层级拓扑提示（`depth`/`childCount`/`sessionCount`），深度摘要提取客观 `stage` 以维持既有父/子分组结构。快速批、深度摘要与深度聚类均支持用户可配多路并发（`1–8`，UI 默认 `3`），运行快照上报实时 `inFlight` 与微阶段（摘要/分组并发/统一合并预览）。不压缩真实会话、不丢候选；计量是估算，不是供应商实际计费；首条消息与摘要只进宿主提示词，不发给浏览器。
- 宿主每个存储身份只有一个执行或待处理槽。快速和深度均在估算后由用户确认。估算票据有效期 15 分钟，启动先保存最小接纳记录再返回 202。同一票据不会重复调用模型。关闭或取消时，已经派发的调用用量仍可结算。
- 新任务落盘接纳后，宿主在状态快照中附同一次接纳的 `acceptedAt`。运行界面据此显示接纳后的耗时，刷新或在另一窗口观察同一任务时沿用相同起点。宿主报告运行失败时，界面以失败快照上的更新时间冻结该次耗时。
- 生成完成后，宿主通过原子替换保存结构化建议、草稿版本和应用所需的候选基线。预览可跨宿主重启恢复，完整退出时未确认保存的编辑可能尚未落盘。应用成功或用户确认放弃后，宿主释放待处理槽。记录仅含恢复需要的字段，不含会话正文、提示词、模型摘要或自由文本理由。恢复中的任务需显式重启，已经完成的预览直接打开。
- 整理生命周期使用 `background-v2`。能力查询之外的估算、启动、状态、预览、保存、应用和停止均校验协议及所属分组配置。状态快照在能核实预览身份时携带 `planId`，用于区分复用同一 `runId` 的不同方案。预览保存校验草稿版本，放弃还校验应用版本。草稿路由为 `POST /organize/run/draft`，旧 `POST /organize/plan` 已停用。
- 草稿保存回执丢失时，状态或结果查询可在原有占用和配置授权下核对落盘记录。确认记录与待核实草稿一致后，宿主在内存中同步草稿、版本和状态序号。查询过程只读盘。
- 草稿查询确认还是上个版本时，页面上的「重试保存」可以重放本页保留的原请求。完成核对前，预览继续只读。运行终态落盘遇到临时故障时，宿主在原有占用下按退避重试，确认终态后释放任务槽。
- 应用重新对账候选并核对文档基线。宿主在保存应用意图后进入一次分组文档 CAS，确认成功后保留可查询的回执。明确未写的拒绝可按新版本调整后重试，结果未知的预览保持只读。通用分组提交及其文档格式维持原约定。
- 事前候选用 `GET .../status?candidates=1&includeGrouped=1&profileId=…` 读取当前 profile 的未分组与活跃已分组候选 ID、标题、工作区与 `sourceGroupId`（已归档子树冻结、不进入候选）。候选读取、显式选择的估算/执行和 Apply 对账按宿主顺序取每个有效 ID 的第一条记录。`estimate` 将所选 ID、`includeGrouped`、每批上限（`1–16`，默认 `16`）与并发路数（`1–8`，默认 `3`）绑定到票据。估算和执行重新核对候选，任一所选不再符合资格时返回 `organize-stale`。已分组会话若目标与原分组相同，Apply 视为保持原地 no-op 并保留原分组容器（即使会话移出后为空）。快速调用和深度聚类按上限及模型预算装箱，深度摘要仍每次一条并支持并发调度。新请求的时间桶按模型批次裁剪。`estimate` 的请求体上限为 256 KiB，`run/draft` 为 2 MiB，`run/start`、`apply` 和 `cancel` 为 64 KiB。启动和应用先严格校验 UTF-8，用原始请求字节的 SHA-256 校验精确重放。
- 诊断日志与优雅卸载排空（`src/host/routes.js` + `src/host/organize-routes.js`）：`routes.js` 通过跨重载注册表 `organizeLogWrites`（`Symbol.for('dsh-session-grove.organize-log-writes.v1')`）串行写 2 MiB 上限的 `dsh-session-grove.organize.ndjson`，保留 R3 `403 organize-disabled` 能力记录与 `pendingOrganizeLogWrite()` 可观测性，并向 `registerOrganizeRoutes` 注入有界排空回调 `flushLog`（`drainOrganizeLog(key, timeoutMs = 2000)`，单一定时器 `timer.unref?.()` 兜底、不阻断事件循环、永不 reject）。`organize-routes.js` 的 Cordis `effect` 卸载器在 `lifecycle.dispose()` 落定之后（无论 resolve——如 owner-claim 重试耗尽记 `dispose` `io` 日志后 resolve `false`——还是 reject）调用 `await flushLog()`，排空在途及卸载期间入队的日志写操作，同时原样透传 `lifecycle.dispose()` 的返回值或异常。

Client（`src/client/organize-*`）：

- 控制器从权威预览或回执恢复同一项任务。它在关闭待处理窗口和应用之前等待编辑保存，用草稿版本处理多窗口冲突。明确确认前不执行模型，断线不会自动重发启动或应用。查到成功回执后强制刷新当前分组文档。
- 步骤条和进度正文使用同一阶段判断。等待首个状态时四步均待处理。宿主报告 Apply 已开始或结果不明时，预览标为已完成，Apply 为当前阶段。结果读取错误通过状态提示呈现。
- 整理窗口使用 DialogHost 的移动、缩放、键盘和焦点管理。遮罩和窗口通过 React portal 挂到所属文档的 `body`，继承原侧栏的字号、字体和文字方向，侧栏折叠时仍可操作。首开以 `920×700` CSS px 宽屏双栏工作台为基线（窄容器自动折叠为单栏），视口临时缩小时保留用户选择的尺寸。首次说明单独显示；准备页左栏为支持级联三态勾选的未分组 + 活跃自定义分组树（`organize-tree.js`，支持按标题/工作区/分组名筛选与「仅未分组」/「全选匹配项」/「清空」），右栏承载模式、分组逻辑、模型/思考强度/单批上限/并发路数配置与原位无跳页估算确认卡（修改任意配置即自动失效估算并释放锁）。运行页展示确定性进度条、微阶段与实时在途数（`inFlight`）、尾批等待提示及显式「停止」/「重新配置」操作。预览页展示原分组徽章与默认折叠的「保持原位」段，已跳过会话可恢复。X 和 Escape 的明确停止或放弃确认绑定所见任务、宿主代际和对应版本。
- `react-dom` portal 打包边界：`scripts/build-client.mjs` 将 `react-dom`（`19.2.8`）的轻量 `createPortal` production 入口（约 6.5 KB）直接打入 `lib/client.js`，`react` / `react/jsx-runtime` 保持 external 由宿主提供；`react-dom` 留在 `devDependencies`（宿主安装插件时不额外安装），MIT 声明附在 `THIRD-PARTY-NOTICES.txt`，并由 CI / release 工作流运行 `scripts/qa/check-bundled-audit.mjs` 做 `high`/`critical` 安全审计。因打包入口与宿主 React 19 内部接口（`__CLIENT_INTERNALS`）存在主版本耦合，未来宿主变更 React 主版本时需同步重建客户端 bundle（详见 [COMPATIBILITY.md](COMPATIBILITY.md)）。
- `organize-run-observer.js` 用只读短轮询发现或跟踪任务。启动回包丢失时，宿主确认原票据未消费后，持有完整原请求的页面可手动重试。放弃回包不明时，页面在收到新的具名状态、确认方案身份和版本仍匹配后，才提示重试原放弃请求。重试按钮绑定所见方案的授权。已确认的其它方案终态可解除旧等待。轮询和重连只读。有本地指针时可按 `runId` 查询，首次浏览器访问只能发现宿主已登记且当前 profile 可见的任务。
- 窗口失焦或隐藏时暂停轮询，重新聚焦后发起新的状态读取。宿主任务继续运行。
- `organize-preview.js`：预览支持勾选/待决定、改目标/改名/换父/合并/跳过；另一个窗口可只读观察。
- `organize-lock.js`：`localStorage` 编辑锁，5 秒心跳、60 秒过期、token 匹配释放；它不是宿主执行锁，不决定任务是否继续。
- `organize-undo.js`：只保留一个内存快照（`beforeDoc/beforeRevision/afterRevision`），严格可用条件（同 profile、无乐观写、revision 与 ready 匹配）；结果页和菜单共享单飞撤销，经同一严格提交入口恢复整份 doc。准备新任务时仍保留上一轮撤销。页面能凭应用回执匹配自身保存的前置快照时才提供撤销。updater 在排队结束后重验快照身份、profile ID 和 epoch。仅权威成功且通过 revision 与内容校验才显示已撤销，回复不明时提醒检查分组并锁住该快照的再次提交。
- `organize-run.js`（2,747 行）+ `organize-draft-sync.js`（229 行）+ `organize-apply-guard.js`（190 行）：`.68` Phase 2 彻底拆除 82 键可变 `sharedCtx` 与循环 getter 反模式，恢复状态机内聚性：`organize-run.js` 独占内部状态簇并负责全部控制器状态迁移（闭窗空转跳过无谓 `publish()`，并在关键订阅 `catch` 打出有界告警）；`organize-draft-sync.js` 收缩为 ≤12 字段窄依赖的草稿防抖与 CAS 序列状态机；`organize-apply-guard.js` 仅保留自包含的跨窗口 `COMMIT_GUARD_KEY`/`ADMISSION_GUARD_KEY` 存储守卫与纯结算谓词；纯预览建模/编辑变换留在 `src/core/organize-preview-model.js`，外部 `createOrganizeRun` 契约不变。
- `organize-dialog.js`（864 行）+ `organize-dialog-setup.js`（598 行）+ `organize-preview.js`（785 行）：`.68` 将纯弹窗阶段/进度/汇总数据描述符抽入 `src/core/organize-dialog-state.js`，将配置与确认子视图抽入 `organize-dialog-setup.js`；Phase 2 新增底部非滚动固定停靠区 `.dsg-organize-dock`（`estimating`/`ConfirmingBody` 置于滚动区之外、footer 之上）、候选树与预览项 `> 80` 行虚拟滚动（复用 `src/core/virtual-list.js`）、按需目标选择器（消除每行 $N \times G$ `<option>` 爆炸）、安全合并组确认按钮（排除自身 + 显式确认）及未勾选组卡原位保留变暗。
- `src/shared/doc-utils.js`（23 行，`.68` Phase 2 提取）：无环纯共享模块，提供 `cloneDoc` 与 `normalizeColorHex`，由 `src/shared/model.js`（保留 re-export）与 `src/shared/archive.js` 共用。
- 入口：`profile-switcher.js` 在 profile 列表之后、footer 之前插入分割线与「智能整理…/撤销上次整理」两行；图标用现有 `bulb`/`restore` 16px 字形；设置卡在 `skill-repair.js` 的 `CONFIG_FIELDS` 新增 `organize` 一行。

纯逻辑在 `src/core/organize-plan.js`、`organize-candidates.js`、`organize-estimate.js`、`organize-reconcile.js`、`organize-apply.js`、`organize-lock.js`、`organize-limits.js`、`organize-tree.js`（含 `findNodeInTree`）、`organize-prompt.js`、`organize-reply.js`、`organize-preview-model.js`、`organize-dialog-state.js`，全部零 React/DSH/DOM/Node 依赖。

## 分组归档与子树冻结（0.4.0-beta.62）

`src/shared/archive.js` 是分组归档的共享领域内核（只依赖 `constants.js`；`model.js` 从它导入，反向导入会成环）：

- `isOwnArchived` / `normalizeGroupArchived`：只有 `group.archived === true` 才算归档；缺失按 `false` 读取，写盘归一化为显式 boolean。
- `archivedInfo` / `effectiveArchived`：own 或任一祖先归档；`archivedBy` 是最近的归档祖先 id（自身归档时即自身），纯派生、不落盘、cycle-safe。
- `hasArchivedDescendant`：递归子树含 effective 归档分组。
- `computeGroupVisibility(doc, groupFilter)`：一次算出 `{ full, path, sessionGroups, ungroupedVisible }`。`full` 是 effective 归档集合；`path` 是 `only` 下通往 full 的组头祖先（`hidden`/`all` 为空）；`sessionGroups` 决定哪些组的自身会话可渲染；`only` 下 `ungroupedVisible=false`。渲染树、搜索、状态计数共用这一份结果，避免三套判定漂移。
- `findArchiveViolation` / `assertArchiveInvariant`：before-state 指纹 = 归一化 name/icon/color/colorHex + `parentId` + 同级 index + `sessionIds` 顺序 + 直接子组 id 顺序 + 每个祖先的 `parentId`/同级 index（祖先元数据不比较）。冻结组自身唯一允许的变化是 `archived` 开关；`unarchive + 编辑` 必须拆两笔，`archive + 编辑` 合法。
- `setGroupArchived`：只切 own flag，不级联；同值返回原 doc（控制层据此报 `no-change`，不 bump revision）。

`src/shared/model.js` 的 `Group.archived?: boolean` 是 `DOC_VERSION` 1 的 additive 字段；`validateDoc` 只拒绝非 boolean（`group-archived-type:<id>`），缺失合法；现有 mutator 在生成 next doc 后调用 `assertArchiveInvariant`，失败抛结构化错误。

拖拽/放置：

- `src/core/drag.js` 的 `checkSessionDrop`：会话落入 effective archived 容器返回 `archived-destination`；预览与提交共用。
- `src/core/archive-drop.js` 的 `checkGroupDrop` / `applyGroupDrop`：先复用 `src/core/group-drag.js` 的 `resolveGroupDrop` 按**完整 doc**解析坐标，再叠加 `archived-source`、`archived-source-subtree`、`archived-destination` 与 `archived-anchor`（插入会推动冻结锚点的同级 index）；预览与提交共用同一判定。部分剪枝的 `only` 视图里 slot 锚点仍用稳定 id + 完整 children，不用可见数组 index；归档组 body 保留拒绝 handler，不渲染 placeholder。

Host 权威守卫：

- `src/host/store.js` 的 `commit` 在锁内先按 group id 继承入站缺失的 `archived`（旧客户端整份提交不会隐式取消归档），再 `validateForWrite`，最后用 current doc 作 before 跑同一个不变量；违反返回 `kind:'archive-frozen'`，不写文件、不 bump revision。
- `src/host/http/respond.js` 把该结果映射为 409 `{ ok:false, code:'archive-frozen', reason:<op code>, groupId, field }`；`reason` 是结构化操作码（`group-archived` 等），`message` 不作为用户文案直接展示。
- `store.save()` 新建 profile 没有 current doc（缺失按 `false`），`writeDoc(backup)` 恢复路径按备份内容原样写回；两者是不变量的明确例外。

控制协议：

- 新增独立操作 `group.archive { groupId, archived }`；`group.update` 仍只改 icon/color/colorHex。
- `state.groups[]` 增加 `archived`（own）、`effectiveArchived`、`archivedBy`，不暴露视图态 `pathOnly`。
- `group.create/rename/update/move/delete/session.assign` 按归档状态守卫（源/目标/目的地/锚点）；`group.archive` 自身始终允许、不级联。
- 批量顺序执行，最后用**原始 doc**做整批终校验（失败 `operationIndex: -1`）；归档冲突走 409，schema/类型/未知字段仍是 422。

客户端：

- 视图选项 popover 拆成两段独立三态：会话沿用 `archiveFilter` 与 `dsh-session-grove.archive.v1`；分组新增 `groupArchiveFilter`（默认 `hidden`）与 `dsh-session-grove.archive.groups.v1`。选择后保持展开，Escape/外部点击关闭；header 按钮同时镜像 `data-filter` 与 `data-group-filter`。
- `src/client/groups-view-state.js` 把 `groupFilter` 同时接进 `buildVisibleTree` 与 `statusSectionsByGroup` 的 memo deps；树先按 `computeGroupVisibility` 剪枝，再在已渲染分组内套会话三态；搜索用同一 visibility 并在渲染前 split visible/hidden。
- `SessionRow` 用 `data-structural-locked` 表示“容器归档导致的会话结构锁”，`data-archived` 只表示会话自身归档；`GroupNode` 用 `data-archived`（effective）/`data-path-only`/`data-contains-archived`；归档组只对最外层应用一次变暗，内部嵌套组/会话行重置 `opacity:1`，`pathOnly` 不变暗。
- 归档/取消归档、不可见结果、`archive-frozen` 失败都有 toast/inline 本地化文案；`optimistic.js` 按 code 映射失败 key，409 后重新 load。

## 多配置（profiles）

配置（profile）是分组文档的命名作用域：官方工作区与会话数据不分叉，切换只决定当前显示哪份 GroupDoc。元数据在独立 registry 中，不塞进 GroupDoc，因此 `DOC_VERSION` 保持 1。

- `src/host/profile-registry.js`
  - registry schema（`version/revision/activeId/profiles[]`）与不变量校验；
  - 原子写（临时文件 → fsync → `.bak` → rename → 目录 fsync）、跨进程 `.lock`、同进程 promise tail；
  - 除 `activate` 外的写操作走 CAS（`baseRevision`）；损坏时优先 `.bak`，否则 quarantine 并进入 degraded；
  - 未归档上限 20、名字校验（trim 后 1–40、无控制字符、大小写不敏感唯一）、归档只写 `archivedAt`。
- `src/host/profile-manager.js`
  - 固定 `storageDir`，解析 default 与 `profiles/<id>/` 路径；拒绝逃出 `storages` 的 id；
  - 按绝对路径缓存 `createStore` 实例，保证同一 profile 的 store 身份稳定（客户端 store 订阅依赖身份）；
  - `activeId/activeStore/storeFor/peekFor/peekRegistry/newProfileId/entryFor/orphans`；registry degraded 时 active 回落 default；
  - 创建采用 doc-first：先写新文档，再 CAS registry 加条目并设 active；registry 失败保留孤儿目录，由 doctor 报告，不自动删除。
- `src/host/profile-routes.js`
  - 6 条精确 path 路由：list/preview/create/rename/archive/activate（预览用 `?id=`，不引入路径匹配器）；
  - preview 全程只读：`peekRegistry` + `peekFor`，不 quarantine、不写 registry、不改 active；
  - `previewToken = sha256({activeId, activeRevision, targetId, targetRevision, registryRevision})`，activate 时重算，防止 TOCTOU；
  - active 不健康时 `activeRevision=null`，仍允许预览健康目标并切到它（default 优先）。
- `src/host/store.js` 的 additive `peek()`
  - 读文件 → 解析 → 归一化颜色 → `validateDoc`，返回 `{kind, doc, revision, exists}` 或 `{kind:'missing'|'corrupt'|'invalid'|'unsupported-version', detail}`；
  - 不加锁、不写文件、不 quarantine；`load()` 语义不变（可隔离/恢复）。
- `src/index.js`
  - composition root 创建 manager 并传给 `registerRoutes`/`createControlTool`/storage-health；每个请求解析 active store，不在 apply 时快照单一 store；
  - diagnostics/debug/control-token/skill dshHome 固定到 `storageDir`，不从 per-profile `filePath` 回推。
- SSE（`src/host/change-hub.js`）
  - `revision` 事件带 `profileId`；新增 `active` 事件（`activeId, registryRevision`），在 create/activate 后广播；
  - 客户端只接受缺失 `profileId`（旧 host）或等于本地 active 的 revision；`active` 事件触发 epoch++、清队列、`/load` + `/profiles`。
- 客户端
  - `src/client/profile-switcher.js`：header chevron、popover、recovery strip；
  - `src/client/profile-preview.js`：切换差异预览 body 与预览 footer；
  - `src/client/profile-switch.js`：预览→激活→撤销/恢复编排与 GroupsView handler facade；
  - `src/client/profile-storage.js`：preview 偏好（localStorage 开关）读写；
  - `src/client/components-profile-dialogs.js`：save-as/rename/archive/manage 弹窗主体；
  - `src/client/dialog-profile.js`：DialogHost 的 profile 弹窗 body、名字校验与 footer 动作；group/session body 仍在壳内；
  - `src/client/state.js`：`profiles`/`profilePreview`/`profileEpoch`/`profileSwitching`；切换成功或收到 active 事件时递增 epoch、清零 `latestSeenRevision`、清空 optimistic/doc 状态（存储适配在 `state/persistence.js`，SSE 变更判定在 `state/external-change.js`，`state.js` 保留 `createStore` 与 re-export）；`.62` 新增 `groupArchiveFilter`（持久化键 `dsh-session-grove.archive.groups.v1`）；
  - 折叠状态键不变，值变为 `{[profileId]: {[groupId]: true}}`；旧扁平值按 default 读取，下一次写入升级；
  - 旧 host（`/profiles` 404）→ `profiles.available=false`，不渲染 chevron。
- `src/core/profile-diff.js`
  - 纯函数 `normalizeDocForCompare/sameDocs/diffDocs`；忽略 `version/revision`，按 id-first + 唯一 path-fallback 匹配分组；
  - 返回完整数组，`truncated` 恒为 false；100/300 行截断只在 UI 层（`profile-preview.js`）。

## 客户端 i18n 分层

`src/client/locale.js` 只是兼容 facade。运行时 i18n 拆为六个模块，另有 1 个向后兼容垫片与 1 个纯适配器端口：

- `src/client/i18n/resources.js`：唯一 import `locale/*.json` 的模块，通过 `stripMeta(raw)` 剥离宿主详情元字段 `meta` 后导出全部 19 套运行时字典注册表（633 UI keys）与 `FALLBACK_LANGUAGE`（构建时经 `minify: true` 同步压缩打包进单文件 `lib/client.js`，不再拆出分片）；17 份本地化 README 位于 `docs/readme/README.<lang>.md`（连同根 `README.md`/`README.zh.md` 与 3 份繁体区域指针 `locale/zh-{TW,HK,MO}.json` 供宿主 `@deepseek-ai/dsh-plugin-detail` 读取，不打入 `lib/client.js`）
- `src/client/i18n/locale-id.js`：基础语言归一化（带 32 项上限缓存、`REGION_SCRIPTS` 的 `parts.slice(1)` 区域码查找）、Host snapshot（支持字符串与 `{ active, id, locale, language, current }`）/ `<html lang>` / navigator 解析
- `src/client/i18n/message-format.js`：CLDR 类别选择（缓存 `Intl.PluralRules`）、`{placeholder}` 插值、英文兜底
- `src/client/i18n/translator.js`：字典选择（缓存 `dictionaryFor`，`registerRuntimeDictionary` 时失效）与 `createTranslator`
- `src/client/i18n/direction.js`：RTL 检测（基础语言 + `Intl.Locale` textInfo）
- `src/client/i18n/date-format.js`：缓存 `Intl.DateTimeFormat` 的绝对时间格式化（UI 通过 runtime bridge 调用）
- `src/client/i18n/resources-lazy.js`（最小向后兼容垫片）：透传 `./resources.js`，导出 `needsLazyDictionary = () => false` 与 `loadLazyDictionary = () => Promise.resolve(null)`
- `src/adapters/client-locale-port.js`（纯适配器端口，零 `src/client/*` 依赖）：统一封装宿主 `locale` 服务发现、`ctx.inject(['locale'])` 延迟绑定/重载与 `onDetach` 卸载回收、快照读取、变更订阅，以及“先注销旧注册句柄 + 批量失败自动降级逐语种注册”的冲突安全注册

以下其余客户端模块不属于 i18n 分层：

- `src/client/groups-view-width.js`：`GroupsView` 的 sidebar width controller hook（持久化/视口 clamp/host DOM 生命周期）
- `src/client/groups-view-state.js`：framework session/workspace/status hooks 与可见树（纯数据适配）
- `src/client/groups-view-search.js`：搜索 reveal/highlight 的 DOM 控制器与 timer 生命周期
- `src/client/command-runtime.js`：非 React 命令/Toast bridge（dispatch 与 toast）
- `scripts/build-client.mjs`：单文件 `lib/client.js` 压缩构建（`minify: true` + CSS 空白/注释压缩 + 头注释 `// PLUGIN_VERSION = "<version>"`，同步内嵌全部 19 套词典，零 `require.async`）
- `src/client/groups-view-menu-handlers.js`：菜单锚点/上下文菜单/导航命令；`menuSourceRow` 与 `scrollAffectsMenu`（S7，React-free，供 `MenuPopover` 判定 scroll 是否移动锚点）
- `src/client/groups-view-dialog-handlers.js`：新建/重命名/移动/删除/归档/fork 等 dialog 命令
- `src/client/profile-switcher.js`：配置 chevron/popover 与 recovery strip
- `src/client/profile-preview.js`：切换差异预览 body 与预览 footer
- `src/client/profile-switch.js`：预览/激活/撤销/恢复流程与 handler facade
- `src/client/profile-storage.js`：preview 偏好 storage 开关
- `src/client/components-profile-dialogs.js`：另存为、重命名、归档与管理列表弹窗
- `src/client/plugin-locale.js`：locale service 注册/订阅、translator/direction/time 运行时
- `src/client/plugin-settings.js`：`plugins.bundle.config` slot 注册与 config form
- `src/client/plugin-workspace-chrome.js`：workspace overlay toggle + width retry 生命周期
- `src/client/floating-panel.js`：header popover 与配置 popover 的统一挂载器（两段测量 / 1px 收敛写 / I2 四角自检）

边界规则：

- UI 组件只调用 `t(key, params)`；不 import 语言 JSON，不判断语言，不直接调用 `Intl.PluralRules`
- `src/core` 不依赖 locale 字典或格式化；`statusLabel` 只接收注入的 translator
- 新语言只增加资源、registry、manifest 和测试，不把分支写进组件
- 架构测试 `tests/client/i18n-architecture.test.js` 校验以上边界

## 当前核心

- `src/core/session-row.js`
  - `sessionRowPropsEqual`：memo 行是否重绘
  - `statusLabel`：状态无障碍文案
- `src/core/layout.js`
  - `estimatedTreeHeight`：虚拟列表首帧估算
- `src/core/drag.js`
  - `hitTest` / `applyDrop` / sticky target / ungrouped target
  - `checkSessionDrop`：会话放置的完整 doc 合法性（含 `archived-destination`）
- `src/core/archive-drop.js`
  - `checkGroupDrop` / `applyGroupDrop`：分组拖拽的归档子树合法性（源、源子树、目的地、冻结锚点位移），预览与提交共用
- `src/core/tree.js`
  - 状态聚合、树扁平化、祖先展开、分组路径
  - `statusSectionsByGroup`：按 group visibility 过滤 running/blocked/unread 计数
- `src/core/filter.js`
  - 可见树、会话归档三态、分组归档三态（`buildVisibleTree` 的 `groupFilter`）、标题/子代理判定
- `src/core/search.js`
  - 搜索索引、匹配与 reveal 折叠补丁
  - 渲染前按 `computeGroupVisibility` 拆 visible/hidden 命中；`pathOnly` 祖先的自身会话不参与，`only` 下 ungrouped 不参与
- `src/core/virtual-list.js`
  - 虚拟列表窗口与 spacer 算术
- `src/core/group-drag.js`
  - 分组拖拽目标解析与稳定 anchor
- `src/core/dialog-selection.js`
  - 选择弹窗初始值、合法性与 Confirm payload
- `src/core/dialog-geometry.js`
  - 矩形 viewport clamp、居中、拖动、八方向缩放
  - `src/client/dialog-geometry.js` 保留 localStorage 持久化并 re-export 纯数学
- `src/core/group-drag.js` 补充
  - `isCurrentGroupPosition`：当前兄弟位置 no-op 判定
  - `groupHeaderZoneFromRect`：上/下 25% 边缘 zone
- `src/core/menu-position.js`
  - 菜单 anchor/clamp 纯数学；viewport 由调用方注入
  - `menuBoxLimits`：菜单外框的宽度上限与锚点下方剩余高度（`.64`）
- `src/core/popover-position.js`
  - 浮层视口几何：border-box 外框、逻辑边 + RTL 镜像、翻边 → clamp、按剩余空间限高、非有限输入回退
- `src/core/control.js`
  - `resolveGroupPath`：完整根路径 → 唯一 ID；不存在/同名歧义/控制字符均结构化失败
  - AI 控制协议：catalog（共享图标/色板词表）、state、结构化 operation、plan/apply 候选 doc
  - `group.archive` 独立操作；其余分组/会话操作按归档状态做源/目标/目的地/锚点守卫；批量语义顺序执行 + 原始 doc 终校验
  - 无 HTTP、无设置、无 revision/CAS、无审计；这些在 `src/host/routes.js` 与 `src/index.js`
  - 删除操作必须显式 `allowDestructive`，无 raw-doc 写入
  - 严格 operation schema：未知字段、错误类型、负数/非整数 index、未知 icon/color、非法 colorHex、color+colorHex 并用一律结构化拒绝，不做静默降级
  - `group.create` 的 plan 不返回随机 ID；apply 后通过 state 读取
- `src/core/color.js`
  - `groupColorCss` 自定义 hex 优先、palette token 回退
- `src/core/profile-diff.js`
  - 配置切换的纯差异核心：`sameDocs` 判断结构相同（忽略 `version/revision`）、`diffDocs` 输出分组/会话变化与计数
  - 不依赖 locale/Intl/存储；不做展示截断，由 UI 按 100/300 行截断

## 当前适配器

- `src/adapters/client-runtime.js`
  - `installClientRuntime` / `clientRuntime`
  - 由 `plugin.js` 注入，React 组件只读取这个薄桥
- `src/adapters/client-locale-port.js`（`.68` 新增，纯适配器）
  - 统一封装客户端宿主 `locale` 服务发现、`ctx.inject(['locale'])` 响应式绑定/重载、快照读取、变更订阅与冲突安全字典注册，避免 `src/client/*` 直接碰触宿主 `locale` 服务细节
- `src/adapters/dsh-capabilities.js` + `dsh-0.2.js` + `dsh-0.3.js` + `dsh-selector.js`（0.2 / 0.3 双代洋葱圈，`.68` 加固）
  - `dsh-capabilities` 统一导出 `serviceOf`、`HOST_DOCTOR_SERVICES` 与共享 `readColdStatWith`，`requestFenceAvailable` 与 `checkHostFence` 严格同口径（`connectionRequestRejection || webServerAuthorize`）；`HOST_ORGANIZE_REQUIRED_0_2` / `HOST_ORGANIZE_REQUIRED_0_3` 与跨代 `HOST_ORGANIZE_REQUIRED` 单独报告智能整理依赖
  - `dsh-0.2`（`tested: 0.2.2-rc.1`）与纯化后的 `dsh-0.3`（代码审计常量 `tested: 0.3.0-rc.1`，实盘已验证至 `0.3.0-rc.2` / `DSH NEXT 2.0.28-next`，不再误要求 `connection`、不再混杂 0.2 `snapshot`/`stateOf` 回退）封装双代 request fence / route auth / live & cold projection / live state / cold stat 端口；`dsh-selector.js` 强制 `routeAuthFor` 与 `fenceAdapterOf` 同代一致并给出中性 fail-closed 诊断；`src/host/*` 只通过 `dsh-selector.js` 与 `serviceOf` 调用，不含版本/模式分支
  - 0.2.2 及 0.3 的 `ctx.slots` 服务由 `dsh-client-ui-renderer` 提供，`dsh-client-ui-slots` 退为纯 core；插件 manifest 同时列出二者，宿主没有旧 `ui-slots` row 时跳过
- `src/host/session-control.js`（`.68` 去重提取）
  - 统一封装会话 inspect / rename / archive / unarchive 的宿主控制逻辑，由 `src/host/session-routes.js` 与 `src/host/tool.js` 共用，保留各自路由/工具的精确错误码与顺序契约
- `src/client/dialog-geometry.js`
  - 只保留 geometry key、read/save/clear 与 localStorage 适配
- `src/host/routes.js` + `src/index.js`
  - 路由始终注册；`controlApi` / `debugProbe` / `diagnostics` 在请求时读取配置门禁，关闭时分别返回 404/403，而不是依赖 apply 时快照
  - 本地 bearer token（0600）+ host fence；token 目前会预生成，合法 token 在插件内部放行 control 路由，但不绕过 Host 外层浏览器 fence
  - revision CAS、planHash、idempotency、审计日志
  - `change-hub` 在每次 commit 后广播 revision；浏览器通过 `/events` SSE 重新 load
  - 0.3.0-beta.79 拆分：`routes.js` 只保留注册编排；控制路由在 `control-routes.js`
  - 0.4.0-beta.61 再拆分：HTTP 原语/请求体解析在 `host/http/wire.js`，冻结响应形状在 `host/http/respond.js`，profile 策略（planHash/目标解析/doctor 存储报告/名称策略）在 `profile-policy.js`，legacy 单 store 适配器在 `legacy-profile-manager.js`
  - 0.4.0-beta.65 再拆分：host 文档存储与 profile registry 里重复的原子写 helper 与跨进程锁收敛为 `host/atomic-write.js` 与 `host/file-lock.js`（写序列与 `enqueue` promise tail 仍在各模块）；client 的 host command 层移到 `plugin-host-commands.js`（shell → commands 单向），group/session 弹窗 body 移到 `dialog-bodies.js`（`DIALOG_KEYS` / `DESTINATION_REASON_KEYS` 随 body 迁入）
  - 0.4.0-beta.62：`/commit` 的 `archive-frozen` 结果在 `respond.js` 固定为 409 `{ code, reason, groupId, field, message }`；`/control/apply` 的归档冲突由 `control-routes.js` 映射 409，schema/类型错误保持 422
- `src/client/components.js` + `components-*.js`
  - 模块拆分只覆盖 primitives、rows、ungrouped、resize-handle、search-box、header；`components.js` 仍是 **1450 行**的单体，`GroupsView` 一个函数占 **1316 行**（handlers、拖拽/弹窗接线与整树渲染都在函数体内），"只保留编排"并不成立，拆分列为后续批次待偿债务
  - DOM、testid、CSS 类与 props 契约不变
- `src/client/plugin-host.js` + `src/client/plugin-host-commands.js`（0.4.0-beta.65 拆分）
  - `plugin-host.js`（split 时 312 行；S7 移除 document scroll 监听后 309 行）只是 mount shell：slot 生命周期、宽度/布局、workspace chrome、settings/styles 安装、store 订阅、window/document 监听、mount/dispose，以及字面列出的 21 键返回面
  - `plugin-host-commands.js`（682 行）是 host command 层：`createActions` bridge、archive/session 动作、new-session follow、dialog 命令与 `confirmDialog`、filter/epoch、follow-guard 安装/清理；`clipboard` 由 shell 注入
  - 依赖方向单向：shell → commands → core/shared/client 纯模块；commands 不 import DSH 包、不反向依赖 shell
- `src/client/dialog-host.js` + `src/client/dialog-bodies.js`（0.4.0-beta.65 拆分）
  - `dialog-host.js`（710 行）是 modal shell：effects、geometry、focus guard、Tab/Escape、gestures、keyboard、body 组装、footer、`shouldFocusDialogTarget`
  - `dialog-bodies.js`（315 行）是 group/session 弹窗 body（delete-group、archive-group、archive-running、move-session、move-group、icon、group-color）；`DIALOG_KEYS` / `DESTINATION_REASON_KEYS` 随 body 语义迁入，shell 单向 import 仍在用的键；testid/ARIA/键盘行为不变
- `src/host/storage-health.js`
  - doctor 的只读存储健康检查；不使用 store.load，不触发 quarantine 或写入
  - 多配置后同时检查 registry、每个 profile 文档、`.bak` 与 quarantine 家族，报告 `storage.registry` 与 `storage.profiles[]`
  - `.65` 起 registry 状态直接复用 `profile-registry.js` 的分类器，doctor 与 registry 判定不会各写一套
- `src/host/atomic-write.js` + `src/host/file-lock.js`（0.4.0-beta.65 去重）
  - `atomic-write.js`（69 行）只导出原子写 helper 原语：retry 循环与可重试错误码、`pathExists`、best-effort 目录 fsync、quarantine 时间戳、`temporaryPathForWrite` 临时路径构造；temp → fsync → `.bak` → rename → 目录 fsync 的写序列本身仍在 `src/host/store.js` 与 `src/host/profile-registry.js` 各自模块
  - `file-lock.js`（149 行）只共享跨进程 `.lock` 获取、stale lock 回收与 token 校验释放；错误码固定为 `store-busy`，只有 busy 文案由调用方注入（`group store is busy` / `profile registry is busy`），`enqueue` 的同进程 promise tail 仍留在 store / registry 各自模块
  - 两者只共用 helper 原语，host 层不再各留一份重复实现；写路径行为与拆分前逐字一致
- `src/host/profile-registry.js` + `profile-manager.js` + `profile-routes.js`
  - registry 原子性/CAS/degraded 在 `profile-registry.js`；路径解析、per-profile store 缓存与只读 peek 在 `profile-manager.js`
  - `/profiles*` 六条路由与 previewToken 在 `profile-routes.js`；`/load`/`/commit` 只按 active 解析，不信任请求里的 profileId
- `src/host/tool.js`
  - 原生 `session_grove_control`；Host 进程内执行，不经过 HTTP fence
  - action 门禁：`controlApi` / `controlSessions` / `controlDestructive`；`doctor` 只读且不受 write gates 阻挡
  - 分组写走同一套 core control + CAS；session 动作走 Host registry
- `src/client/skill-repair.js`
  - `plugins.bundle.config` 第一层设置卡
  - 标准 `Switch` / `Button` / `Tooltip`；destructive 有二次确认
- `src/host/skill-install.js`
  - managed skill 安装/校验；用户自有同名文件不覆盖
- `scripts/session-grove-control.mjs`
  - 本地 CLI；只调用 state/plan/apply，不直接写 JSON
  - 读取 DSH_HOME 下的 control token；受 Host 浏览器 fence 限制
- `skills/session-grove-control/SKILL.md`
  - 模型侧操作流程与安全约束

## 已有纯模块

这些模块目前仍在原位置，但同样必须保持纯函数性质，后续可按同样方式迁入 `src/core`：

- `src/shared/doc-utils.js`（`.68` Phase 2 纯共享模块：`cloneDoc` / `normalizeColorHex`）
- `src/shared/model.js`
- `src/shared/archive.js`（分组归档投影/可见性/$O(G)$ 预索引不变量/单组开关；只依赖 `constants.js` 与 `doc-utils.js`）

## 测试边界

`tests/core/boundary.test.js` 会扫描 `src/core/**`，阻止 React/DSH/DOM 依赖倒灌进来。  
`tests/core/shared-boundary.test.js` 对共享领域内核施加同样的约束。  
`tests/core/session-row.test.js` 直接测试纯比较与文案策略。  
`tests/unit/archive.test.js` / `tests/core/archive-drop.test.js` / `tests/host/archive-guard.test.js` 覆盖归档指纹矩阵、可见性、拖拽合法性与 host 提交守卫。
































