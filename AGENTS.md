# dsh-session-grove — 项目开发与发布规则

本文件只适用于本仓库；与全局 `~/.dsh/AGENTS.md` 或外层工作区规则冲突时，以本文件为准。

## 1. 分支模型：dev 集成，main 只发布

```text
dev              开发集成主分支；日常所有工作从这里开始
main             发布分支；只接收经过验收的 dev 环形合并，不直接开发
feature/<slug>   本地临时开发分支；每个问题/需求一条
hotfix/<slug>    线上修复分支；从 main 切出
```

硬规则：

- **不再把 dev 和 main 做日常全量同步**；main 的每一次前进都必须对应一次发布或热修复。
- main 不直接提交功能、文档或测试改动。
- feature/hotfix 合并必须使用 `--no-ff`，保留环形合并边界。
- 本地临时分支默认不推送；需要协作或备份时再单独说明并推送。
- 合并前分支上必须完成对应验证；CI 绿灯是前置条件，不是验收结论。

## 2. 日常开发：feature → dev

```bash
git switch dev
git switch -c feature/<slug>

# 开发、补测试、更新文档
npm test
npm run build

git switch dev
git merge --no-ff feature/<slug> -m "merge: <简述> (feature/<slug>)"
git tag -a archive/feature/<slug> -m "archive feature/<slug>" feature/<slug>
git branch -d feature/<slug>
```

要求：

- 每个问题/需求一个分支，不把无关改动塞进同一批。
- 合并前至少运行受影响测试；UI/设置/拖拽类改动还必须跑对应 A+ 回归。
- **提交标题必须带当前批次版本号**，例如：
  ```text
  feat(settings): [0.3.0-beta.69] nest dependent switches
  fix(host): [0.3.0-beta.70] classify a corrupt backup
  ```
  版本 bump 之后，后续提交统一使用新的 beta 号，直到下一次 bump。
- **合并后必须先打 `archive/feature/<slug>` 归档 tag，再删除本地 feature 分支**；归档 tag 用来替代已删除分支的历史入口。
- 归档 tag 默认只留本地，除非用户明确要求推送；它永远不触发 Release。
- 不为了“同步”把 main 合回 dev；只有在 main 产生热修复时，才按热修复流程回收。

## 2.1 当前节奏：小步快跑

- 每个改动批次始终从 `dev` 切一条 `feature/<slug>`；完成一个小目标就 `--no-ff` 合并、打 `archive/feature/<slug>`、删本地分支。
- 不把多个无关类型堆进同一批；一个批次内仍按“代码 / 测试 / 文档 / 版本”拆小提交。
- 每个批次消费下一个 beta 号；未发布号不回收、不复用。最终是否打版本 tag/Release 由用户明示。
- 当前文档真相源：
  - 测试矩阵/语言运行时状态/aliases：`docs/TEST-MATRIX.md`
  - 本地化资源、解析和限制：`docs/I18N.md`
  - 当前架构/兼容：`docs/ARCHITECTURE.md`、`docs/COMPATIBILITY.md`；`docs/CONTRACTS.md` 是 frozen 历史契约
  - 历史 V1/Gate0/Spike/superpowers 已移出 Git，保存在用户本地归档；不要在仓库里重新引入。
- i18n 分层规则：
  - UI 只调用 `t(key, params)`，不判断语言、不选 `one/few/many`、不拼句子；
  - 语言解析、字典选择、CLDR 复数、插值集中在 client i18n 层；
  - `src/core` 不引入 locale/Intl/字典，只接收注入的 translator；
  - 新增语言必须同时补资源、registry、manifest、aliases 测试，并在 TEST-MATRIX 标出真实运行时验证级别。
- 当前包身份是 `dsh-session-grove`；旧 `dsh-session-groups` 数据不做自动迁移，手动迁移见 `docs/MIGRATION-0.4.md`。

## 3. 发布：dev → main → tag

只有用户明确宣布“这一批可以发布”时才进入本流程。

### 3.1 在 dev 上准备

1. 更新版本号，五处保持一致：
   - `package.json`
   - `dsh.plugin.json`
   - `src/shared/constants.js`
   - `package-lock.json`（`npm install --package-lock-only`）
   - 当前文档中的版本引用
2. 更新 `CHANGELOG.md`。
3. 已发布版本必须有对应的 `docs/release-notes/v<version>.md`（`check:release` 强制当前版本 note 存在）；只有仅存在于 dev、尚未发布的批次才可以不建。
4. 运行：
   ```bash
   npm run check:style
   npm test
   npm run build
   npm run check:lib
   node --check lib/client.js
   npm run check:coverage
   npm run check:ui
   npm run check:release
   npm pack --dry-run
   npm run test:isolated
   # 隔离 web + -LocalePack 上运行：
   # npm run test:locale-pack
   # npm run test:all-locales
   ```
   全语言门禁结果必须记录在发布验证中；未跑或失败不得 release。`check:release` 是可自动执行的结构门禁；A+ / all-locales 属于手工本地证据，release workflow 不会代跑。
5. UI/行为改动必须有用户本地验收或对应 A+ 证据。

### 3.1.1 版本号消费策略

- **每个改动批次消费一个新的 beta 版本号**，即使这一批不打 tag、不触发 Release。
- 未发布的版本号不回收、不复用；后续批次继续顺延。
- 只有用户选定一个“认为稳定可推出”的 beta 时，才走 3.2 合并到 main 并打版本 tag。
- 中间跳过的版本号允许永久没有 tag/Release；它们代表真实的本地改动批次，不是空洞号。
- Release workflow 只接受 `v<major>.<minor>.<patch>[-prerelease]`；`archive/*` 永不触发。

### 3.2 环形合并到 main

```bash
git switch main
git merge --no-ff dev -m "release: v<version>"
git tag -a v<version> -m "dsh-session-grove <version>"
```

确认 `main` 上只有发布边界，随后按用户授权推送：

```bash
git push origin main
git push origin v<version>
```

tag 推送会触发 `.github/workflows/release.yml`，但 workflow 先校验：

- tag 必须是 `v<semver>`；
- tag 指向的提交必须可从 `origin/main` 到达。

因此 **在 dev 提交上打版本 tag 会直接失败**；Release 只能从 main 的发布边界产生。普通 `push` 不触发发版。

### 3.3 发布后

- main 停在发布点，不跟随 dev 前进。
- dev 从当前发布点继续接收下一个 feature；main 与 dev 暂时分叉是正常状态。
- 不在每次提交后把 dev 全量合回 main。

## 4. 热修复：main → hotfix → main → dev

```bash
git switch main
git switch -c hotfix/<slug>
# 修复 + 测试
git switch main
git merge --no-ff hotfix/<slug> -m "hotfix: <简述>"
git tag -a archive/hotfix/<slug> -m "archive hotfix/<slug>" hotfix/<slug>
git tag -a v<version> -m "dsh-session-grove <version>"
git push origin main v<version>
git branch -d hotfix/<slug>

# 把这次修复回收进 dev，避免下一次发布丢失
git switch dev
git merge --no-ff main -m "merge: hotfix v<version> back to dev"
```

热修复也必须有独立版本 tag 和 release；不能只改 main 不回收 dev。`archive/hotfix/<slug>` 与 `archive/feature/<slug>` 一样只是分支归档，不是版本 tag。

## 5. CI / Release 边界

- `.github/workflows/ci.yml`：只检查 dev push / PR，不发布、不 bump 版本。
- `.github/workflows/release.yml`：只监听 `v<semver>` 形态的版本 tag；`archive/*` 等分支归档 tag 永不触发发布。
- release workflow 在 tag push 时运行 `npm test`、`npm run build`、`npm run check:coverage`、`npm run check:ui`、`npm run check:release`，并保留 tag 可达 `main` 的检查。
- `npm run check:release` 校验：四处版本一致（`package.json` / `dsh.plugin.json` / `src/shared/constants.js` / `package-lock.json`）、tag 必须等于 `v<package.version>`、当前版本 release note 存在、`lib/client.js` 带版本戳、`package.json.files` 路径全部存在。
- 打包后生成 `SHA256SUMS` 并随 tgz 上传到 GitHub Release；仅 prerelease tag（含 `-` 后缀，如 `-beta`）加 `--prerelease`，稳定版不加。
- **A+ / all-locales 是手工本地证据，不是 CI 自动 gate**：release workflow 不运行 Playwright、不启动隔离 DSH 实例；未跑或失败不得 release，结果必须人工记录在发布说明。
- CI 不自动决定版本号；版本号由发布准备阶段人工写入并验证。
- release notes 文件名必须与版本 tag 对应；发布前检查 workflow 引用的 notes 路径。
- 当前 repo 若仍是 `main` 为 GitHub 默认分支，建议在仓库设置中把默认分支改为 `dev`；main 保持发布视图。

## 6. 当前基线

- 最新本地发布边界：`0.4.0-beta.67`（本地 tag `v0.4.0-beta.67`，2026-12-14，待用户授权推送）；最新远端已发布版本：`v0.4.0-beta.66`（2026-11-16，GitHub Release assets `.tgz` + `SHA256SUMS` / npm `latest`；再上为 `0.4.0-beta.65`，2026-11-13；dshmarket 条目以市场同步为准）。
- 当前发版准备批次：`0.4.0-beta.68`（分支 `feature/fix-68-host-i18n-refactor`，无自身 tag/Release；`engines.dsh: >=0.2.0-rc.2 <0.4.0`，`peerDependencies["@deepseek-ai/dsh-home-paths"]: ">=0.2.1-rc.2 <0.4.0"`；Phase 1 洋葱圈适配器加固 + 全部 19 语种同步内嵌单文件 `lib/client.js` + Phase 2 H1–H7 鲁棒性/内聚还原/$O(N+G)$ 性能与 `minify: true` 压缩/智能整理虚拟化与交互打磨/19 语种 README 与 `meta.detail` + `zh-{TW,HK,MO}` 指针/测试债清理 + `f260d4a` E2E 升级）。
- 当前测试（`.68`，2026-12-15，本地 Windows）：**2270/2270** unit/contract（含 **231/231** `check:core` 与 `N=1,500` 性能回归基线）+ **111/111** UI runtime + **633 UI keys × 19** 完整词典（加 3 份繁体区域指针 `locale/zh-{TW,HK,MO}.json` 与 19 份多语种 README；全部 19 套运行时词典同步压缩内嵌于单文件 `lib/client.js`，实际 UTF-8 磁盘 **1,502,405 B** / SHA-256 `BBC72E918FC9E244DA228020AD77B240565295DA449E1A3E65BED208F5C8AF16` / 整目录 freshness `6a88d8dc9699`，零 `require.async`，0 份 `lib/client.locale-*.js`），V8 coverage **94.87% lines / 90.14% branches / 90.09% functions**（阈值 92/80/85）；`check:style`（328 files）、`check:lib`、`node --check lib/client.js`、`check:release`（27/27 paths）、`tests/docs/consistency.test.js`、`check-bundled-audit.mjs`（`react-dom`，threshold `high`）与 `npm pack --dry-run`（**299 files**，zero `lib/client.locale-*.js`）全绿。
- 真实宿主验收与隔离 E2E（`.68`，2026-12-15，代码包 `dsh-session-grove-0.4.0-beta.68.tgz` `1,415,800 B` / 299 files / SHA-256 `9A8C417FFE435EC523057E1DE2C776A18D0A55A29EB55670615461E326840518`，打包自 `c4c4991`，包内 `lib/client.js` 与 HEAD 逐字节一致）：
  - **用户真机桌面验收 PASS**：安装至共享 `desktop` profile（零兼容告警），于 **Official DeepSeek Harness `0.3.0-rc.2`**（`@deepseek-ai/dsh-desktop 0.3.0-rc.2` / `@deepseek-ai/dsh 0.3.0-rc.2` / Node `24.22.3` / pnpm `11.28.5`）与 **`DSH NEXT 2.0.28-next`**（`dsh-desktop-next 2.0.28-next` / `@deepseek-ai/dsh 0.3.0-rc.2`）双桌面端均验收通过。
  - **隔离 Playwright E2E & 全语言发布门禁 PASS**（Agent run at user's explicit request，配合 `f260d4a`）：Official `0.3.0-rc.2` Lane A（port 4496）`test:isolated`（home `20261215-073719`，窄矩阵 30/0/0、71 截图、preview `560×560` / narrow sidebar `248px` / scroll `3659>466px` / `[0,0,0]`、`ORGANIZE_GEOMETRY` PASS）与 `test:ui-browser`（home `20261215-074031`，`5174589/5174589`，`pageErrors=[]`）PASS；Official `0.3.0-rc.2` Lane B（port 4497，`-LocalePack e2e/fixtures/ja-locale-pack`，home `20261215-075355`）`test:locale-pack` PASS 与 `test:all-locales` **24/24 PASS**（含 `zh-MO`、3 份繁体区域 `meta.detail` 指针与真实浏览器插件详情页 24 语种本地化 README H1+H2 命中，8 截图，0 `pageErrors`）；`DSH NEXT 2.0.28-next` Lane C（port 4498，home `20261215-074950`）`start-isolated-web.ps1 -HostRoot` 自动识别并安装通过 `test:ui-browser`（`5175096/5175096`，`pageErrors=[]`）。边界：`test:organize-lifecycle` 47/47 未在 `.68` 重跑，保留为历史 `2e5e870` 记录；详见 `docs/TEST-MATRIX.md`。
- 历史发布指针：`.67`（本地 tag `v0.4.0-beta.67`，2026-12-14）、`.66`（2026-11-16，GitHub Release + npm `latest`）与 `.65`（2026-11-13）及更早记录均保留在 `docs/TEST-MATRIX.md`、`docs/TEST-RESULTS.md` 与 `docs/release-notes/`。`AGENTS.md` 不参与打包。
- main / dev：以 `git log --oneline -1` 为准，允许分叉
- 下一次开发从 `dev` 开新 feature 分支，不从 main 拉功能分支
