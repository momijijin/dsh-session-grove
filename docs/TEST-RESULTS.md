# 0.4.0-beta.68 本地测试结果（当前轮）

> `docs/TEST-MATRIX.md` 仍是当前可重复验证状态、语言覆盖与测试缺口的**真相源**；本文件记录 2026-12-14–2026-12-15 `.68` 本地发版准备批次（`feature/fix-68-host-i18n-refactor`，Phase 1 洋葱圈适配器加固 + 19 语种全量内嵌 + Phase 2 H1–H7 鲁棒性/内聚/性能压缩/UX/19 语种 README 与测试债清理 + `f260d4a` E2E 升级）的实际门禁、隔离宿主 Playwright E2E 与用户双桌面端验收结果，并保留 `.67`（`1445a86` 与 `2e5e870`）、`0.4.0-beta.65`、`0.4.0-beta.63` 与 `0.4.0-beta.13` 历史轮快照（见下文）。最新本地发布边界为 `v0.4.0-beta.67`（2026-12-14），最新远端已发布 tag 仍为 `v0.4.0-beta.66`（2026-11-16）。

- 日期：2026-12-15
- 版本：`0.4.0-beta.68`（发版准备批次，分支 `feature/fix-68-host-i18n-refactor`；最新本地 tag `v0.4.0-beta.67`，最新远端发布 `v0.4.0-beta.66`）
- 兼容范围：`engines.dsh: >=0.2.0-rc.2 <0.4.0`，`peerDependencies["@deepseek-ai/dsh-home-paths"]: ">=0.2.1-rc.2 <0.4.0"`
- 代码证据 tarball：`dsh-session-grove-0.4.0-beta.68.tgz`（打包自 `c4c4991`，**1,415,800 bytes** / **299 files**，SHA-256 `9A8C417FFE435EC523057E1DE2C776A18D0A55A29EB55670615461E326840518`；包内 `lib/client.js` 磁盘 UTF-8 **1,502,405 bytes** / SHA-256 `BBC72E918FC9E244DA228020AD77B240565295DA449E1A3E65BED208F5C8AF16`，与当前 HEAD 逐字节一致）
- 升级后双桌面端实测宿主（2026-12-15 实盘核验）：
  - **Official DeepSeek Harness**：`@deepseek-ai/dsh-desktop 0.3.0-rc.2`（内嵌 `@deepseek-ai/dsh 0.3.0-rc.2`、`@deepseek-ai/dsh-desktop-runtime 0.3.0-rc.2`、Node `24.22.3`、pnpm `11.28.5`）
  - **`DSH NEXT`**：`dsh-desktop-next 2.0.28-next`（内嵌 `@deepseek-ai/dsh 0.3.0-rc.2`）
  - 两者 `dsh plugin --profile desktop add` 零兼容告警。

## 本轮自动门禁（`.68`，2026-12-15，本地 Windows）

- `npm run check:style`：**PASS**（**328 files**）
- `npm run check:core`：**231/231 PASS**（0 fail / 0 skip；含 `tests/core/performance-regression.test.js` 5/5 性能回归基线：$N = 1,500$ 会话 / 60 分组下 `buildRenderTree` ~4.7 ms、`buildSearchIndex` ~4.1 ms、`findArchiveViolation` ~2.7 ms、`pendingDisplayItems`/`buildPreview` ~3.9 ms、i18n 热路径 4,000× `t()` + 500× `formatDateTime()` ~20.4 ms；0 import cycle，严格内向依赖方向，0 死导出）
- `npm test` / `npm run check:coverage`：**2270/2270 PASS**（0 fail / 0 skip；`tests/client/ui-layout.test.js` 由 1,822 行 / 77 项含 35 处 JS 源码 `readFileSync` 正则锁瘦身为 **460 行** / 10 项纯 CSS/公共契约校验并将渲染行为断言迁入 `tests/ui/ui-runtime.spec.mjs`；`tests/client/organize-dialog.test.js` 无损拆分为 `organize-test-helpers.js` + 5 份领域套件且精确保持 **336/336**），all files **94.87% lines / 90.14% branches / 90.09% functions**（门禁 92/80/85）
- `npm run check:ui`：**111/111 PASS**（0 fail / 0 skip；含 `SkillRepairCard`、`DocsCard`、`FlatFallback` 的 `locale-changed` 实时重渲染、虚拟列表滚动复位、H5 弹窗/键盘/Toast/RTL 与 H7 迁移渲染 DOM/样式断言）
- `npm run build` & `npm run check:lib`：**PASS**（整目录 `lib/` 严格哈希 `6a88d8dc9699`；`minify: true` 压缩单文件 `lib/client.js` 实际 UTF-8 磁盘 **1,502,405 bytes**（较 Phase 1 的 2,015,470 B 缩减 513,065 B / -25.46%），SHA-256 `BBC72E918FC9E244DA228020AD77B240565295DA449E1A3E65BED208F5C8AF16`，零 `require.async`，0 份 `lib/client.locale-*.js`）
- `node --check lib/client.js`：**PASS**
- `npm run check:release`：**PASS**（四处版本 `0.4.0-beta.68` 一致、`docs/release-notes/v0.4.0-beta.68.md` 存在、bundle 带版本戳、打包路径 **27/27** 存在，含 `docs/readme`）
- `node --test tests/docs/consistency.test.js`：**PASS**（22 份 `locale/*.json`：19 份完整词典 × **633 UI keys** + `meta.{title, description, detail}` + 3 份繁体区域指针 `locale/zh-{TW,HK,MO}.json` + 19 份多语种 README）
- `node scripts/qa/check-bundled-audit.mjs`：**PASS**（`checked react-dom; threshold: high`）
- `npm pack --dry-run`：**PASS**（**299 files**，**1.4 MB** 压缩 / **5.2 MB** 解包，含 `docs/readme/README.*.md` 与 `locale/zh-{TW,HK,MO}.json`，单一压缩 `lib/client.js`，0 份 `lib/client.locale-*.js`）
- `git diff --check`：**PASS**（0 warnings）
- locale：**633 UI keys × 19 完整词典**（客户端通过 `stripMeta` 剥离 `meta`）+ 3 份繁体区域轻量指针，全部 19 套运行时词典同步压缩内嵌于 `lib/client.js`（零 `require.async`）。

## 用户真机桌面验收（`.68`，2026-12-15）：PASS

- 验收对象：上述 `.68` 持久化安装包（SHA-256 `9A8C417FFE435EC523057E1DE2C776A18D0A55A29EB55670615461E326840518`，`lib/client.js` `1,502,405 bytes` / `BBC72E91…`），安装至共享 `desktop` profile。
- 验收环境：**Official DeepSeek Harness `0.3.0-rc.2`** 与 **`DSH NEXT 2.0.28-next`** 双桌面端真机验收均通过（用户确认“没问题了”）。

## 隔离 Playwright E2E 与全语言发布门禁（`.68`，2026-12-15，Agent run at user's explicit request）

使用上述同一 `.68` 包（`9A8C417F…`）配合 `f260d4a` E2E 升级（Tier D `280px`/`300px` 窄顶栏期望对齐、`all-locales` 升级至 24 项含 `zh-MO` 及真实浏览器插件详情页 `meta.detail` README H1+H2 断言、`locale-pack` 适配 `0.3.0-rc.2` 日文弹窗按钮 `続ける`、`start-isolated-web.ps1 -HostRoot` 自动识别 `DSH NEXT`），在独立一次性临时 home 运行：

- **Official DeepSeek Harness `0.3.0-rc.2`**（`$env:LOCALAPPDATA\Programs\DeepSeek Harness`）：
  - **Lane A（`port 4496`）**：
    - `npm run test:isolated`（fresh home `dsh-sg-e2e-20261215-073719`）：**PASS**（窄侧栏矩阵 **30 pass / 0 skip / 0 failure**，**71 截图**；Tier D `280px`/`300px`/`360px` 标题保持 `collapsed="false"`，`264px` 正常折叠与回弹；`preview geometry: dialog 560x560px, narrow sidebar 248px, body scroll 3659>466px, row gaps [0,0,0]`；`ORGANIZE_GEOMETRY` **PASS**）。
    - `npm run test:ui-browser`（fresh home `dsh-sg-e2e-20261215-074031`）：**PASS**（`UI_RUNTIME bundleEntries=1, executedBytes=5174589, sourceBytes=5174589, executedRatio=1, pageErrors=[]`）。
  - **Lane B（`port 4497`，`-LocalePack e2e/fixtures/ja-locale-pack`，fresh home `dsh-sg-e2e-20261215-075355`）**：
    - `npm run test:locale-pack`：**PASS**。
    - `npm run test:all-locales`：**24/24 PASS**（覆盖全部 19 语种 + `zh-TW`/`zh-HK`/`zh-MO`/`zh-CN`/`pt-BR`，校验 3 份繁体区域指针 `meta.detail === "docs/readme/README.zh-Hant.md"`，并在真实浏览器插件详情页逐一验证全部 24 语种命中本地化 README 的 H1 + H2；**8 截图**，`0 pageErrors`）。
- **`DSH NEXT 2.0.28-next`**（`$env:LOCALAPPDATA\Programs\DSH NEXT`，`@deepseek-ai/dsh 0.3.0-rc.2`，**Lane C**，`port 4498`，fresh home `dsh-sg-e2e-20261215-074950`）：
  - `scripts/qa/start-isolated-web.ps1 -HostRoot` 自动识别 `DSH NEXT.exe` + `resources\app.asar\node_modules\@deepseek-ai\dsh\lib\bin.js` 并安装 `.68` 包。
  - `npm run test:ui-browser`：**PASS**（`UI_RUNTIME bundleEntries=1, executedBytes=5175096, sourceBytes=5175096, executedRatio=1, pageErrors=[]`）。
- **边界如实说明**：6 分钟长跑合成套件 `npm run test:organize-lifecycle` 未在 `.68` 重跑，最新记录仍为下方 `2e5e870` 的 **47/47 PASS**。

---

## 0.4.0-beta.67 历史轮（2026-12-14，HEAD `1445a86`）

> 以下保留 `.67` 准备发版候选树（`feature/organize-batch-selection`，代码 HEAD `1445a86`）实测记录。

- 日期：2026-12-14
- 版本：`0.4.0-beta.67`（准备发版候选树；最近已发布 `v0.4.0-beta.66`，2026-11-16）
- 验证代码 HEAD：`1445a864a0ba46e6a689119c7a0e165643e5035d`
- 代码证据 tarball：`%TEMP%\dsg-pack-67-polish\dsh-session-grove-0.4.0-beta.67.tgz`（**1,394,860 bytes**，**284 files**，SHA-256 `69879A7A2FC4879BFAD3A789A061B8FFF65DF9D066DEE5E33C02576DEE3F8468`；持久化副本于 `C:\Users\Momiji\AppData\Local\DSH NEXT\plugin-packages\dsg-040-beta67-polish\dsh-session-grove-0.4.0-beta.67.tgz`；本文档记录在打包之后追加）
- 宿主基线（本轮实跑）：`DSH NEXT 2.0.27-next` / `@deepseek-ai/dsh 0.3.0-rc.1`（隔离 web 冒烟 + 用户真实桌面端深度并发整理与多语言验收 PASS；0.2 线最新自动化隔离宿主实跑为下方 `2e5e870` 轮 official 0.2.2.0）

## 本轮自动门禁（`.67`，2026-12-14，本地 Windows，代码 HEAD `1445a86`）

- `npm run check:style`：**PASS**（303 files）
- `npm test`：**2249/2249 PASS**（0 fail / 0 skip）
- `npm run build` & `npm run check:lib`：**PASS**（freshness `4ae08df9e0aa`，`lib/client.js` 1,110,927 B + 17 份按需语言分片 826,946 B；磁盘 `lib/client.js` **1,123,648 bytes**，SHA-256 `B9BBE7602A64DE031AD77C7929A8FD11DE8E05EC7EDC3B5344581F0CE9E660FD`）
- `node --check lib/client.js`：**PASS**
- `npm run check:coverage`：**PASS**，all files **95.67% lines / 90.17% branches / 91.79% functions**（门禁 92/80/85）
- `npm run check:ui`：**96/96 PASS**（0 fail / 0 skip）
- `npm run check:release`：**PASS**（四处版本 `0.4.0-beta.67` 一致、release note 存在、bundle 带版本戳、打包路径 **26/26** 存在）
- `node scripts/qa/check-bundled-audit.mjs`：**PASS**（`checked react-dom; threshold: high`）
- `npm pack --dry-run`：**PASS**（**284 files**）
- `git diff --check`：**PASS**（0 warnings）
- locale：**623 keys × 19 dictionaries**（18 份非英语词典新 UI 键 0 英文残留；含 17 份同步重建的按需语言分片）
- 真实宿主与用户桌面验收（`DSH NEXT 2.0.27-next` / `dsh 0.3.0-rc.1`，2026-12-14）：
  - 隔离 `DSH NEXT 0.3.0-rc.1` web 冒烟（P3 `0fe746c` 包）：`401` 无鉴权拦截、`200 /control/doctor`、`200 /load`（`mode=webServerAuthorize`）、`200 /organize/status` 全部 PASS；
  - 用户真实桌面验收：真实模型深度整理（103 会话零 `503`/零截断；187 会话 / 24 批多路并发深度整理并应用成功）、已分组级联三态树重整理、宽屏工作台及除中英文外其余多语言切换实测正常；
  - 边界说明：自动化 Playwright 套件（`test:isolated`、`test:ui-browser`、`test:organize-lifecycle`、`test:locale-pack`、`test:all-locales`）未在 `1445a86` 上重跑，最新自动化 Playwright 证据见下方 `2e5e870` 轮与 `docs/TEST-MATRIX.md`。

---

## 0.4.0-beta.67 稳定化轮（2026-12-14，历史 HEAD `2e5e870`）

- 日期：2026-12-14
- 版本：`0.4.0-beta.67`（历史稳定化节点）
- 验证代码 HEAD：`2e5e870a03bbc84183f8cb65534226d54c37d63b`
- 代码证据 tarball：`%TEMP%\dsg-pack-67-final\dsh-session-grove-0.4.0-beta.67.tgz`（**1,339,824 bytes**，**282 files**，SHA-256 `40DDE3D45FBFE57911962756BD3248F4F3C75D28635077EE51596C2810A73D08`；本文档记录在打包之后追加）
- 宿主基线（本轮实跑）：official DeepSeek Harness 0.2.2.0 / `@deepseek-ai/dsh` 0.2.2-rc.1（一次性隔离 home，agent 运行，非用户桌面验收）

### 稳定化轮自动门禁（`.67`，2026-12-14，本地 Windows，代码 HEAD `2e5e870`）

- `npm run check:style`：**PASS**（292 files）
- `npm test`：**2181/2181 PASS**（0 fail / 0 skip）
- `npm run build`：**PASS**（可复现；`lib/client.js` **1,056,815 bytes**，SHA-256 `094164666F364087F64D64E86507E091F28BA207896ED6167B4F6738F6E662C6`，freshness `835c3ffef355`）
- `npm run check:lib`：**PASS**（`835c3ffef355`）
- `node --check lib/client.js`：**PASS**
- `npm run check:coverage`：**PASS**，all files **94.56% lines / 89.61% branches / 91.40% functions**（门禁 92/80/85；`src/host/routes.js` 恢复至 **91.36% / 85.91% / 100.00%**，`src/host/organize-run-host.js` **90.82% / 78.05% / 93.75%**）
- `npm run check:ui`：**96/96 PASS**（0 fail / 0 skip）
- `npm run check:release`：**PASS**（四处版本 `0.4.0-beta.67` 一致、release note 存在、bundle 带版本戳、打包路径 **26/26** 存在）
- `node scripts/qa/check-bundled-audit.mjs`：**PASS**（`checked react-dom; threshold: high`）
- `npm pack --dry-run`：**PASS**（**282 files**）
- `git diff --check 6341d87..HEAD`：**PASS**（0 warnings）
- locale：**596 keys × 19 dictionaries**（与 2026-11-28 `05:31` 构建逐字节一致）

## Loopback Chromium 生命周期套件（`.67`，2026-12-14）

- `npm run test:organize-lifecycle`：**47/47 PASS**（0 fail / 0 skip，`browserClosed: true`，总耗时 **509.3 s**）。
- 长跑用例在 **322.991 s** 到达预览（`47` 次串行摘要 + `3` 批聚类 `[16, 16, 15]`，`50` 次合成调用 / `600` 合成 token，**0 次真实模型调用**）。

## 隔离宿主证据（`.67`，2026-12-14，Official DeepSeek Harness 0.2.2.0，agent 运行）

使用上述代码证据包（`40DDE3D4…`），在独立一次性临时 home 运行（均非用户桌面验收、0 次真实模型调用，结束后已停进程、未触碰真实 `~/.dsh`）：

- `npm run test:isolated`（port 4461，home `dsh-sg-e2e-20261214-014556`）：**PASS**；narrow matrix **30/30**（0 skip / 0 failure）；preview geometry `560×560` / narrow sidebar `256px` / body scroll `3659>466` / row gaps `[0,0,0]`；organizer 在 `320×180` 测得 `288×153` at `(24, 19)`，`stubbedGET: true`，`organizerPosts: 0`。
- `npm run test:ui-browser`（port 4462，home `dsh-sg-e2e-20261214-014836`）：**PASS**；`executedRatio: 1`（**3,597,560 B**）。
- **边界与待补项（如实记录）**：
  - 本轮测试机器未安装 Community Desktop，因此未对本包复跑 community `test:isolated` / `test:locale-pack` / `test:all-locales`。
  - 在 Official DeepSeek Harness 0.2.2.0 上，`test:locale-pack` 与 `test:all-locales` 被官方宿主初始欢迎遮罩（`_mask_14mp3_18` / `"Get started"` 对话框，两个旧 Community 口径脚本尚未关闭该遮罩）阻塞。
  - `lib/client*.js`（`835c3ffef355`）与 `locale/*.json`（596 keys × 19）与 2026-11-28 `05:31` 通过 Community `test:isolated` / `test:ui-browser` / `test:locale-pack` / `test:all-locales`（23/23）的构建逐字节一致；任何正式发布 tag 之前仍需补跑新鲜的 locale 运行时扫描与用户桌面验收。

---

## 0.4.0-beta.65 历史轮（2026-11-13，已发布）

日期：2026-11-13  
版本：`0.4.0-beta.65`（已发布 2026-11-13；上一发布 `0.4.0-beta.64`，2026-11-12）  
宿主基线：`@deepseek-ai/dsh` 0.2.1-rc.2（community）/ 0.2.2-rc.1（official，`.61` A+ 证据；0.2.1-rc.5 为 `.60` 历史）  
变更范围：对话框键盘时序修复（焦点守卫 + rect 兜底 + e2e 定位/焦点断言）+ 菜单滚动稳定性（S7：scroll 关闭移入 `MenuPopover`、O(1) `contains`/`isConnected` 判定、scroll 路径无布局读）+ 架构债清理（plugin-host / dialog-host 拆分、host 原子写/文件锁去重、sessionContainer / registry 分类器 / MAX_PROFILES 去重、import-cycle 守卫）；无公开 API/存储/locale/UX 契约变更

### 本轮自动门禁（`.65`，2026-11-13，本地 Windows）

- `npm run check:style`：**PASS**（228 files）
- `npm test`：**1031/1031 PASS**（0 failed / 0 skipped；S7 +4 个用例）
- `npm run build`：**PASS**（`lib/client.js` 实际 662,743 bytes（S7 重建）；构建日志打印的 654,255 是字符数；17 个 lazy locale chunks 497,865 bytes；版本戳 `0.4.0-beta.65`）
- `npm run check:lib`：**PASS**
- `node --check lib/client.js`：**PASS**
- `npm run check:coverage`：**PASS**，all files **94.84% lines / 86.92% branches / 91.46% functions**（门禁 92/80/85；同批运行在 94.68–94.85 / 86.79–86.94 / 91.44–91.55 波动，最终门禁轮为 94.84 / 86.92 / 91.46）
- `npm run check:ui`：**45/45 PASS**（1 module-load + 44 component tests，覆盖 19 components / 28 client modules）
- `npm run check:release`：**PASS**（`check:release` 校验四个机器源版本一致：`package.json` / `dsh.plugin.json` / `src/shared/constants.js` / `package-lock.json`；文档中的版本引用是人工同步，不由该门禁校验。`.65` release note 存在、bundle 版本戳、`package.json.files` 路径 25/25 存在）
- `npm pack --dry-run`：**PASS**，**246 files**（dry-run 不修改仓库）
- 证据 tarball（两类，均不进仓库）：
  - **S1–S6 历史证据**：`dsh-session-grove-0.4.0-beta.65.tgz`，**835,756 bytes**，sha256 `AE0DE4AC115B0E39FD9ADBFDDA89A0BFCB211DAF9D5E116972226331F190B766`，位于 `%TEMP%\dsh-grove-pack\`。它在 `a60f616`（证据文档之前的最后一个提交）打包；包内 `lib/client.js`（662,098 B）与当时 HEAD 逐字节一致、版本戳 `.65`，但**早于 S7 菜单修复**，不含 S7 代码；包内 docs 早于 S1–S6 证据段、release note 仍写 pending，**不得**把包内 docs 当作 HEAD。
  - **S7 代码证据**：`dsh-session-grove-0.4.0-beta.65.tgz`，**842,325 bytes**，sha256 `F8680868A88B119DBC0158C81CD2D818AE9AF8DABDEFD06972CEFA548001D2F7`，位于 `%TEMP%\dsh-grove-pack-s7\`；从 `a24a414` 树打包，包内 `lib/client.js` 662,743 B / sha256 `01F2B5B62FAF3AE9B649607B5698F5ADF7C1846C55AEEE8676B2E9A54D0A7E8B`。S7 的 fresh-host e2e 使用此包。
  - 从 HEAD 重打包会得到另一个 **docs-current** 包（仅 docs 不同，代码/lib 相同），字节/sha 记录在 `AGENTS.md`（不打包）与批次台账。
- locale：**397 keys × 19 dictionaries** 不变（本批无 locale 资源改动）

## 真实宿主证据（S1–S6，`.65`，2026-11-13，agent debug run at the user's explicit request）

用户 2026-11-13 明确要求“这次你先跑”，因此本轮 fresh-host e2e 由 **agent** 执行，**不是**用户桌面验收。被测包为上面的 S1–S6 证据包（历史，不含 S7 代码）`dsh-session-grove-0.4.0-beta.65.tgz`（**835,756 bytes**，sha256 `AE0DE4AC115B0E39FD9ADBFDDA89A0BFCB211DAF9D5E116972226331F190B766`，`%TEMP%\dsh-grove-pack\`，仓库外）。

- `npm run test:isolated`：**PASS**（exit 0），fresh home `<temp>\dsh-sg-e2e-20261113-024652`；**narrow matrix** 计 **30 pass / 0 skip / 0 failure**（不是整个 suite 的计数），**71 screenshots** (69 narrow-matrix cells + 2 baseline)；preview geometry dialog **560×560**、narrow sidebar **252**、body scroll **3659>466**、row gaps **[0,0,0]**；之前失败的 dialog keyboard 段通过。
- `npm run test:ui-browser`：**PASS（第 2 次）**（exit 0），使用 S1–S6 lane 的第二个 fresh home `<temp>\dsh-sg-e2e-20261113-025209`（02:52 创建，02:57 重试复用同一个 home——**1 次干净失败 + 1 次同 home 复跑**，不是换 home；S1–S6 lane 共两个 fresh home：isolated `024652` + ui-browser `025209`，S7 另有第三个 `160323`）；`bundleEntries 1`、`executedBytes 2,572,166 = sourceBytes`、`executedRatio 1`、`pageErrors []`。首跑 log 只有 12s `session-groups-view` 可见性超时，**未保留失败截图**；宿主 “Get started” 对话框在脚本 3.5s overlay 探测之后才挂载并挡住视图是从该超时与 `e2e/ui-runtime.spec.mjs:74-82` **推断**的，不是直接观察；判断为测试脚本时序竞态，不是插件问题。重试 log 没有显式 PASS 行；PASS 依据 = exit 0 + `UI_RUNTIME {...}` 行 + 无 FAIL 行 + `ui-runtime-coverage.json`（`pageErrors: []`）。`e2e/ui-runtime.spec.mjs` 的 `dismissOverlays` 后续可加固（本批未改）。
- 无 locale sweep：397 keys × 19 dictionaries 未变；official A+ O 未跑、不声称（最新 official 证据仍是 `.61`）。

## S7 追加证据（`.65`，2026-11-13；e2e 为 agent debug run，手工 5 条为用户桌面验收）

S7（侧栏菜单无关滚动误关闭）在 S1–S6 证据之后追加：`lib/client.js` 重新构建为 **662,743 bytes** / sha256 `01F2B5B62FAF3AE9B649607B5698F5ADF7C1846C55AEEE8676B2E9A54D0A7E8B`（build commit `a24a414`），代码证据包为 **842,325 bytes** / sha256 `F8680868A88B119DBC0158C81CD2D818AE9AF8DABDEFD06972CEFA548001D2F7`（`%TEMP%\dsh-grove-pack-s7\`，仓库外）。

- `npm test`：**1031/1031 PASS**（比 S1–S6 的 1027 +4：`tests/client/menu-scroll.test.js` 覆盖 `scrollAffectsMenu` 全分支 + `menuSourceRow` 命中/未命中，`tests/client/ui-layout.test.js` 增加源码断言）；`check:ui` **45/45 PASS**；`check:coverage` **PASS** 94.84 / 86.92 / 91.46（范围 94.68–94.85 / 86.79–86.94 / 91.44–91.55）。
- `npm run test:isolated`：**PASS**（exit 0），fresh home `<temp>\dsh-sg-e2e-20261113-160323`（port 4493），被测包为上面的 S7 code-evidence 包（F868…）；**narrow matrix 30 pass / 0 skip / 0 failure**（不是整个 suite 的计数），**71 screenshots**（69 cell + 2 baseline）；preview geometry dialog **560×560**、narrow sidebar **252**、body scroll **3659>466**、row gaps **[0,0,0]**；S7 新菜单用例通过；宿主仍是 community DSH Desktop 2.0.18 / DSH `0.2.1-rc.2`。
- 新 e2e 用例口径：打开组菜单后，从 `.dsg-root` 之外的探针元素 dispatch `scroll`（菜单必须保持可见），再对 `.dsg-tree` dispatch `scroll`（菜单必须关闭）。**真实右侧会话容器 target 未在该 e2e 中直接验证**（不是打开真实流式会话后滚右侧），因此真实右侧会话区的行为由下面的 2026-11-13 用户桌面验收直接确认；e2e 本身仍是 agent 执行。
- **用户桌面验收（2026-11-13，PASS）**：用户把最终 docs-current 包装进桌面客户端 profile `desktop`（plugin `0.4.0-beta.65`，`lib/client.js` 662,743 B / sha256 `01F2B5B62FAF3AE9B649607B5698F5ADF7C1846C55AEEE8676B2E9A54D0A7E8B`），5 条菜单手工验收全部 PASS（用户原话“效果很好，手动验收完成”）：①菜单打开后滚右侧会话区 → 菜单保持；②流式输出期间菜单稳定；③滚左侧树 → 菜单关闭；④点外部 / Escape → 菜单关闭；⑤菜单项 action 正常。这是 **user desktop acceptance**，与上面的 agent-run e2e 是两条独立证据；e2e probe 不针对真实右侧容器，故该手工 PASS 才是真实右侧面板的直接验证。用户未升级桌面客户端本体，宿主矩阵保持 community 2.0.18 / DSH `0.2.1-rc.2` 不变。
- `.65` 的旧证据包 **835,756 B / `AE0DE4AC…`** 是 **S1–S6 历史证据**，不含 S7 代码；S7 代码证据以 F868 为准。

## Release host-test lane (2026-11-13)

发布证据包为 final docs-current 包 `dsh-session-grove-0.4.0-beta.65.tgz`，**849,797 bytes**，sha256 `1AB22F709F708DB70FF3E0564C6FE44C9D39DD09C25EAFF1AF915BEB1DD94D3C`（从 `ef33b20` 树打包，246 files，仓库外 `%TEMP%\dsh-grove-pack-s7-final4\`）。两个 fresh home：

- `npm run test:isolated`：**PASS**（exit 0），fresh home `<temp>\dsh-sg-e2e-20261113-174117`（port 4494）；**narrow matrix 30 pass / 0 skip / 0 failure**（不是整个 suite 的计数），**71 screenshots**（69 cell + 2 baseline）；preview geometry dialog **560×560**、narrow sidebar **252**、body scroll **3659>466**、row gaps **[0,0,0]**。
- `npm run test:locale-pack`：**PASS**（`PASS: third-party ja locale pack activates Japanese onboarding and dialog copy`）；`npm run test:all-locales`：**PASS 23/23**（最后一行 `PASS: all 23 locale switch cases`）；两者使用同一个 fresh home `<temp>\dsh-sg-e2e-20261113-174505`（port 4495），带 `e2e/fixtures/ja-locale-pack`。
- 用户桌面 5 条菜单手工验收 **2026-11-13 PASS**（见上节；与 e2e 是两条独立证据）。
- 两个 host 均已停止；e2e 仍为 **agent run at the user's explicit request**、不是用户运行。宿主未升级，仍为 community DSH Desktop 2.0.18 / DSH `0.2.1-rc.2`；official A+ O 最新仍为 `.61`。

## 0.4.0-beta.63 历史轮（2026-11-12，已发布）

版本：`0.4.0-beta.63`（已发布，2026-11-12；上一发布为 `0.4.0-beta.62`，2026-11-11）  
变更范围：首次引导漏斗（入口一次性提示 + 动作化说明卡）+ 4 处就地提示 + 三处文档站点入口（入口提示 / 说明卡 / 设置页）+ README 瘦身为入口页（长文迁移到文档站点）+ 移除 QQ 群图片 + 19 语言 397 keys；无文档 schema 变更

### 本轮自动门禁（2026-11-12，本地 Windows）

- `npm run check:style`：**PASS**（217 files）
- `npm test`：**914/914 PASS**（0 failed / 0 skipped）
- `npm run build`：**PASS**（`lib/client.js` 实际 642,180 bytes；构建日志打印的 634,341 是字符数；17 个 lazy locale chunks 497,865 bytes；版本戳 `0.4.0-beta.63`）
- `npm run check:lib`：**PASS**
- `node --check lib/client.js`：**PASS**
- `npm run check:coverage`：**PASS**，all files **95.20% lines / 86.02% branches / 91.31% functions**（门禁 92/80/85）
- `npm run check:ui`：**42/42 PASS**（1 module-load + 41 component tests，覆盖 19 components / 25 client modules）
- `npm run check:release`：**PASS**（五处版本一致、release note 存在、bundle 版本戳、`package.json.files` 路径 25/25 存在）
- `npm pack --dry-run`：**PASS**，**238 files**，package **797.7 kB**，unpacked **3.1 MB**（tarball `dsh-session-grove-0.4.0-beta.63.tgz`；QQ 群图片已移出插件仓并同步移出 `package.json.files`；dry-run 不修改仓库）
- locale：**397 keys × 19 dictionaries**（385 → 397，新增 12 个 key；`onboarding.title/body` 改写、`onboarding.docs` 指向文档站点）

### 用户本地桌面验收（`.63`，2026-11-12，PASS）

用户在真实桌面宿主安装 `0.4.0-beta.63` 后验收通过（2026-11-12），覆盖：

- 官方工作区视图：首次启动时入口提示（圆点 + 小气泡）出现一次，气泡里有「使用文档」链接；点「进去看看」或直接点图标进入视图后不再出现；
- 首次进入视图：空状态动作卡（新建分组 / 使用文档 / 知道了）与文案，链接打开文档站点；退出重开后说明卡不再出现；
- 插件设置页：顶部「使用文档」卡片可打开文档站点（`https://momijijin.github.io/dsh-session-grove-docs-site/`）；
- 视图选项里的归档说明、状态弹层三态说明、会话分叉与分组归档菜单的 hover 文案；
- 264px 窄栏、深色主题与阿拉伯语 RTL 下入口气泡不越界。

这是用户本地验收记录，不替代 A+ / locale sweeps；自动化证据见下节。

### 本轮隔离宿主证据（`.63`，2026-11-12，community）

A+ 宿主：community DSH Desktop Stable 2.0.18 / DSH `0.2.1-rc.2` 隔离实例（新 test home `<temp>\<isolated-home>`，port <ephemeral>；安装包 `dsh-session-grove-0.4.0-beta.63.tgz`，安装版本 `0.4.0-beta.63`）。

- `npm run test:isolated`：**PASS**（exit 0）。文档站点相关断言：入口提示的 docs 链接为 `https://momijijin.github.io/dsh-session-grove-docs-site/`；说明卡标题 "Free Groups"、docs 链接为同一文档站点、dismiss 为 "Got it"，dismiss 后重载不再出现。首次运行还覆盖入口提示英文标题、进视图后提示元素消失。其余既有全量路径保持 PASS（onboarding/search/archive filter/drag/dialog/status/head insertion/collapse/264px/dark/host rail/external SSE/workspace round-trip/rapid revision/multi-window SSE/CAS/reconnect/profiles/limits/session actions/clipboard/settings/localized title/diagnostics/switch/destructive confirm）。preview geometry：dialog 560×560px、narrow sidebar 252px、body scroll 3659>466px、row gaps [0,0,0]。隔离 web 进程已停止；test home 未删除（按删除纪律留给用户）。
- `npm run test:locale-pack`：**PASS**。third-party `ja` locale pack 激活日文 onboarding/dialog 文案；本轮把 fixture 的日文 onboarding 标题期望更新为缩短后的「フリーグループ」（locale 宿主 test home `<temp>\<isolated-home>`，port <ephemeral>）。
- `npm run test:all-locales`：**PASS 23/23**。19 languages + aliases：`en/zh/zh-Hant/zh-TW/zh-HK/zh-CN/ja/ko/de/fr/es/pt/pt-BR/it/nl/pl/tr/vi/th/id/ru/hi/ar`；含 settings/config；397 keys；VISUAL ru/hi/ar root 252px、header 4px、scroll 124/57/96。
- **未运行**：`test:ui-browser`（需要 fresh 隔离宿主，本轮未起第二个）；不得写成 `.63` 的 fresh-host browser PASS。`.62` 历史证据见下节。

## 历史隔离宿主证据（`.62`，2026-11-11，community）

`.63` 的 `test:ui-browser` **未运行**；`test:isolated` 与 locale sweeps 见上节。下列四项是 `.62` tarball 的历史 PASS，只作为基线参考，不能写成 `.63` 证据。

宿主：community DSH Desktop Stable 2.0.18 / DSH `0.2.1-rc.2` 隔离实例。被测包：`.62` tarball `dsh-session-grove-0.4.0-beta.62.tgz`，**829,055 bytes**，sha256 `47DFB392…11B34`（用户提供的截断摘要）。以下四项均为 **PASS**（exit 0）：

- `npm run test:isolated`：**PASS**。全量覆盖 onboarding/search/archive filter/drag/dialog/status/head insertion/collapse/264px/dark/host rail/external SSE/workspace refresh/rapid revision/multi-window SSE/CAS/reconnect/profiles/limits/session actions/clipboard/settings/localized title/diagnostics/switch/destructive confirm。preview geometry：dialog **560×560px**、narrow sidebar **252px**、body scroll **3659>466px**、row gaps **[0,0,0]**。
- `npm run test:ui-browser`：**PASS**（fresh isolated host）：`bundleEntries:1`、`executedBytes:2538003`、`sourceBytes:2538003`、`executedRatio:1`。**fresh-host 约束（非阻断环境限制）**：第一次在刚跑完 `test:isolated` 的共享宿主上执行，profile 已达 20 上限、Save-as 按钮 disabled；这是宿主残留状态，不是代码失败。换 fresh host 重跑 PASS；`test:ui-browser` 必须在 fresh 隔离宿主上跑。
- `npm run test:locale-pack`：**PASS**。third-party `ja` locale pack 激活日文 onboarding/dialog 文案。
- `npm run test:all-locales`：**PASS 23/23**。19 languages + aliases：`en/zh/zh-Hant/zh-TW/zh-HK/zh-CN/ja/ko/de/fr/es/pt/pt-BR/it/nl/pl/tr/vi/th/id/ru/hi/ar`；含 settings/config；VISUAL ru/hi/ar root 252px、header 4px、scroll 124/57/96。

**official A+ O `.62` 未重跑**：最新 official 证据仍是 `.61`（official DeepSeek Harness 0.2.2.0 / DSH `0.2.2-rc.1`，2026-11-10，`test:isolated` + `test:ui-browser`）；不得写成 official `.62` PASS。分组归档专用的 `e2e/groups.spec.mjs`（group 三态段、group 选择保持 popover 打开）不在这四项命令内，**未单独执行**；这四项里的 `archive filter` 是 session 归档三态路径。

## 0.4.0-beta.13 历史快照

日期：2026-11-05  
版本：`0.4.0-beta.13`  
宿主基线：`@deepseek-ai/dsh` 0.2.1-rc.2（community）/ 0.2.1-rc.5（official）  
已验证壳：community DSH Desktop **Stable** 2.0.18（rc.2）；official DeepSeek Harness desktop 0.2.1.0（rc.5，隔离 A+ + 维护者桌面窗口验收）  
不官方支持：community DSH Desktop Beta、community DSH NEXT（`-next`）

## 当时的结论（0.4.0-beta.13 历史）

- 本地候选 0.4.0-beta.13：**486/486 PASS**（identity reset + i18n fallback + 15 locales + CLDR plural templates + a11y + maintainability + perf + icon/title + session reorder + official rc.5 compatibility）
- 身份边界：package/manifest/bundle、host 路由、record/token/diagnostics/debug、client localStorage、skill/tool 名称全部为 grove；旧 `dsh-session-groups` 标识没有残留于 active source。
- i18n fallback：英文客户端在 Host locale handle 缺失时按 Host snapshot → `<html lang>` → navigator 解析；onboarding、settings、menu、dialog 英文断言已补入隔离 A+。
- i18n 基础：BCP 47 基础语言归一化、未知语言回退英文、全量字典 Host 注册；已打包 `en/zh/ja/ko/de/fr/es/pt/it/nl/pl/tr/vi/th/id` 十五种 locale（各 287 keys，key/placeholder/非空值一致），区域变体解析到基础语言，其他未支持语言回退英文。
- 复数机制：`Intl.PluralRules` + per-category JSON；`group.sessionCount` 与 `sessions.expand` 已迁移 one/other，其他数量文案后续迁移。
- 第三方语言包 fixture：test-only ja bundle 调用 `addLanguage({id:ja})` + `setLocale(ja)`，隔离 A+ 断言日文 onboarding 与新建分组弹窗 PASS。
- 时间复数：`time.minutes/hours/days/years` 已迁移 one/other；`dialog.deleteMoveBody` 双计数仍为已知限制。
- 构建修复：重建 `lib/client.js`，确保 it/nl 最终润色文案进入客户端 bundle（纯构建产物修正）。
- 子智能体状态复数：`status.subagentsRunning` 改为复数对象，波兰语 one/few/many/other 完整覆盖。
- 无自动迁移：旧 `dsh-session-groups` 记录/localStorage 被刻意忽略且不删除；手动迁移见 `docs/MIGRATION-0.4.md`。
- 包声明：`@deepseek-ai/schemastery` 从 `dependencies` 移到 `peerDependencies`，保留 `devDependencies` 供测试；隔离安装的插件包不再携带重复运行时副本。
- 控制面：只读 catalog、严格 icon/color/colorHex 校验均已覆盖边界测试。
- Node 内置 coverage：**93.63% lines / 82.20% branches / 88.98% functions**
- community A+ 隔离 Playwright（0.2.1-rc.2）：**PASS**
- official A+ 隔离 Playwright（0.2.1-rc.5，官方 bundle 的 DSH host/core + 独立 web profile）：**PASS**
- Core 纯函数测试：**29/29 PASS**
- 构建：`lib/client.js` 成功
- 语法检查：通过
- 真实 `~/.dsh`：隔离测试未写入真实分组记录
- 真实非空会话 Fork（隔离 DSH home + 临时独立 API key）：**PASS**，源会话 `Greeting` 生成子会话 `Greeting (1)`
- 损坏记录 + 有效 `.bak`：隔离坏文件并自动恢复上一 revision，warning `recovered-backup`
- 真实恢复演练（隔离实例）：主文件 rev15 损坏 → 自动恢复 `.bak` rev14，4 个分组保留，坏文件进入 `.corrupt-*`
- 损坏记录 + 无效 `.bak`：降级为空分组，保持两份原文件不删除
- 原生工具 `doctor` 只读兼容性报告（host capabilities/adapter/gates/storage-health/services/routes）：486 项套件覆盖
- 真实 CLI `doctor` 返回 storage.health.status=ok、revision、backup=true、quarantined=0
- doctor CLI compatibility gate：host compatibility 不支持时退出非零，JSON 报告保留
- 真实 CLI `doctor`（隔离实例，交换 DSH web launch cookie + 插件 bearer token）：**PASS**，返回 14 条路由与 host 服务状态
- 真实模型原生工具（隔离实例）：**PASS**，session log 记录 `tool/call` / `tool/result`，返回 `protocol: 1` 和成功 state
- 官方 rc.5 兼容：优先 `sessions.create`，会话创建不再复用已归入其他分组的 blank；社区 rc.2 fallback 保留并复跑

- 跨进程锁：两个独立 Node 进程竞争同一记录时一个成功、一个 conflict；过期锁自动回收；活跃锁超时返回 `store-busy`
- 包图标：`package.json` 根部 `icon` + `assets/icon-180.png` 打包，A+ 验证插件管理器实际渲染 data URL；英文标题统一为 Free Groups。
- 会话菜单：上移/下移与分组菜单对齐，边界禁用，覆盖 group 内与显式 ungrouped 顺序。
- A11y：对话框有 `aria-labelledby` 标题、初始/返回焦点、Tab 焦点陷阱、Escape；标题栏和右下 resizer 支持键盘移动/缩放；分组菜单支持 Arrow/Home/End。A+ 键盘路径 PASS
- 性能：spinner 只旋转外层 transform，弧线不再逐帧重绘；会话订阅先裁到主会话 + 当前 retained 子代理；未归组滚动只在挂载/resize 时读取布局。
- 维护性拆分：`components.js` 3051→1366 行；`routes.js` 1040→520 行；客户端模块、route-contract 和 control-routes 均有完整测试与 A+ 回归

## A+ 覆盖

A+ 使用独立 `DSH_HOME`、隔离端口和临时 profile（community `sg-e2e` / official `sg-official76`），覆盖：

- 首次引导出现/关闭后刷新不重现
- 三状态按钮存在，后台任务按钮不存在
- 分组移动/会话归入后的 head 顺序
- 收起/展开后的会话顺序
- 264px 窄侧栏、深色、宿主 Rail
- 搜索、归档 tri-state
- 拖拽自动展开、分组边缘占位、弹窗拖动/缩放
- 外部 commit 通过 SSE 触发刷新
- 同浏览器上下文两个页面均收到外部 commit 的 SSE 刷新
- 两页面在同一 baseRevision 上并发 commit：一个 200、一个 409，双方收敛到胜者
- EventSource 路由强制断开后恢复，onopen 触发强制 reload
- change stream adapter 单测：revision 回调、onopen 重连回调、关闭清理
- 中文 locale 隔离页面：插件设置/标题/选项文案为中文，未出现英文控件回退
- 切到官方工作区再切回自由分组后重新 load
- 快速连续 revision 收敛
- 会话菜单无 Pin；Copy Session ID 写入真实剪贴板并显示 toast
- hover archive 控件存在
- 第一层插件设置卡、本地化 `Free Groups` 标题
- 详情 Tooltip 打开
- 标准 Switch 交互；diagnostics 开关热启动/关闭 HUD
- `controlDestructive` 打开前出现确认，取消后仍保持关闭

## Fork 和核心策略

- `placeForkedSession` 纯函数：源分组组头、未归组头部、确定性、不修改输入文档
- 真实非空会话 Fork 成功路径仍需可控的非空 session fixture；当前未伪造该数据
- 组件拆分：`Toast`/`MenuPopover` -> `session-menu.js`，`ScrollArea` -> `scroll-area.js`，`GroupListPicker` -> `group-list-picker.js`，`DialogHost` -> `dialog-host.js`，session routes -> `host/session-routes.js`，DOM/test id 不变

## 原生工具和隔离控制

- `session_grove_control`：注册、state/resolve/plan/apply/CAS、session 动作、开关门禁
- 隔离 control E2E：state/resolve/plan/apply、icon/color、同名歧义、未知字段
- 隔离 session E2E：inspect / rename / archive / unarchive 实际 CLI 通过；HTTP/CLI 仍受 Host 浏览器 fence 限制，AI 使用原生工具
- 自动 skill 安装：`controlApi` 开启后写入 `<DSH_HOME>/skills/session-grove-control/SKILL.md`
- skill repair：managed skill 可修复；用户自有同名文件返回 `409 skill-user-owned`，不被覆盖

## 运行方式

```powershell
cd <repo-path>
npm test
npm run check:core
npm run check:coverage
npm run build
npm run test:isolated   # 需先启动隔离 web
```

## 当时的未决验证（历史快照，后续版本可能已覆盖）

- 真实桌面回归（首次引导、侧栏宽度、主题、中文视觉）
- 非空会话 Fork 成功路径已在隔离实例真实 E2E 验证（beta.53）
- 原生工具被真实模型发现并完成 state → plan → apply 的端到端链路
- SSE 断线重连和多窗口并发
- Windows 下 control token ACL 的实际审计

## 备注

- 当前默认自动门禁是 `e2e/isolated.spec.mjs`。
- `e2e/groups.spec.mjs` 是历史手工脚本，未纳入默认门禁。
- 发布包 SHA256 以最终 `npm pack` 输出为准。





