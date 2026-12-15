# Test Matrix

Status: `0.4.0-beta.68`<br>
`.68` combines **Phase 1** (host onion hardening, synchronous 19-locale single-file `lib/client.js`, pure core extractions) and **Phase 2 hardening (H1–H7)** (runtime/storage robustness, cohesion restoration removing the 82-key `sharedCtx`, $O(N+G)$ algorithms & `Intl` caches, `minify: true` single-file bundle, Smart Organize virtualization & UX polish, sidebar hover overlays/narrow/RTL polish, 19-locale READMEs with DSH `meta.detail` + 3 Traditional Chinese regional pointers, and test-debt cleanup) on `feature/fix-68-host-i18n-refactor` (`engines.dsh: >=0.2.0-rc.2 <0.4.0`, `peerDependencies["@deepseek-ai/dsh-home-paths"]: ">=0.2.1-rc.2 <0.4.0"`). `DOC_VERSION` stays 1 and `docs/CONTRACTS.md` is untouched.

## Host onion hardening, Phase 2 hardening (H1–H7), 19-locale READMEs & `0.3.0-rc.2` / `2.0.28-next` acceptance (2026-12-14–2026-12-15, `0.4.0-beta.68`)

- Local release-candidate batch on `feature/fix-68-host-i18n-refactor` (version `0.4.0-beta.68`; latest local release boundary `v0.4.0-beta.67`, 2026-12-14; latest remote published release `v0.4.0-beta.66`, 2026-11-16).
- **Evidence package (`c4c4991`)**: persistent tarball `dsh-session-grove-0.4.0-beta.68.tgz` (**1,415,800 bytes**, **299 files**, SHA-256 `9A8C417FFE435EC523057E1DE2C776A18D0A55A29EB55670615461E326840518`); packaged `lib/client.js` on-disk UTF-8 **1,502,405 bytes** / SHA-256 `BBC72E918FC9E244DA228020AD77B240565295DA449E1A3E65BED208F5C8AF16` (byte-identical to current HEAD). Subsequent commit `f260d4a` updated E2E/QA scripts only (`e2e/isolated.spec.mjs`, `e2e/all-locales.spec.mjs`, `e2e/locale-pack.spec.mjs`, `scripts/qa/start-isolated-web.ps1`).
- Local automated gates (all PASS on Windows, 2026-12-15):
  - `npm run check:style`: **PASS** (**328 files**)
  - `npm run check:core`: **231/231 PASS** (0 fail, 0 skip; includes `tests/core/performance-regression.test.js` 5/5 at $N = 1,500$ sessions / 60 groups: `buildRenderTree` ~4.7 ms, `buildSearchIndex` ~4.1 ms, `findArchiveViolation` ~2.7 ms, `pendingDisplayItems`/`buildPreview` ~3.9 ms, i18n hot path 4,000× `t()` + 500× `formatDateTime()` ~20.4 ms; zero import cycles, strict inward dependency direction, zero dead exports)
  - `npm test` / `npm run check:coverage`: **2270/2270 PASS** (0 fail, 0 skip; `tests/client/ui-layout.test.js` cleaned from 1,822 lines / 77 tests with 35 JS source `readFileSync` locks to 460 lines / 10 refactor-safe CSS/contract tests with behavioral assertions migrated to `tests/ui/ui-runtime.spec.mjs`; `tests/client/organize-dialog.test.js` losslessly split into `organize-test-helpers.js` + 5 domain suites preserving **336/336** tests); V8 coverage **94.87% lines / 90.14% branches / 90.09% functions** (thresholds 92/80/85)
  - `npm run check:ui`: **111/111 PASS** (0 fail, 0 skip; includes live `SkillRepairCard`/`DocsCard`/`FlatFallback` `locale-changed` re-render verification, virtualized scroll reset, H5 dialog/keyboard/toast/RTL checks, and H7 migrated rendered DOM/style tests)
  - `npm run build` & `npm run check:lib`: **PASS** (strict whole-directory `lib/` digest `6a88d8dc9699`; minified single-file `lib/client.js` **1,502,405 B** UTF-8 on disk / SHA-256 `BBC72E918FC9E244DA228020AD77B240565295DA449E1A3E65BED208F5C8AF16`, -25.46% vs Phase 1, zero `require.async`, 0 `lib/client.locale-*.js` files), `node --check lib/client.js` **PASS**
  - `npm run check:release`: **PASS** (four version sources `0.4.0-beta.68`, `docs/release-notes/v0.4.0-beta.68.md` present, `.68` bundle stamp, **27/27** packaged paths including `docs/readme`)
  - `node --test tests/docs/consistency.test.js`: **PASS** (19 full locales × **633 UI keys** + `meta.{title, description, detail}` + 3 Traditional Chinese regional pointers `locale/zh-{TW,HK,MO}.json` + 19 READMEs)
  - `node scripts/qa/check-bundled-audit.mjs`: **PASS** (`checked react-dom; threshold: high`)
  - `npm pack --dry-run`: **PASS** (**299 files**, **1.4 MB** compressed / **5.2 MB** unpacked, includes `docs/readme/README.*.md`, `locale/zh-{TW,HK,MO}.json`, single minified `lib/client.js`, 0 `lib/client.locale-*.js`); `git diff --check`: **PASS**
  - Locales: **633 UI keys × 19 full dictionaries** (with `meta` stripped at client runtime via `stripMeta`) + 3 regional metadata pointers, all 19 runtime dictionaries synchronously minified and bundled into `lib/client.js`.
- **Upgraded dual desktop hosts verified on 2026-12-15**:
  - **Official DeepSeek Harness**: `@deepseek-ai/dsh-desktop 0.3.0-rc.2` (bundled `@deepseek-ai/dsh 0.3.0-rc.2`, `@deepseek-ai/dsh-desktop-runtime 0.3.0-rc.2`, Node `24.22.3`, pnpm `11.28.5`).
  - **`DSH NEXT`**: `dsh-desktop-next 2.0.28-next` (bundled `@deepseek-ai/dsh 0.3.0-rc.2`).
  - Both hosts match `engines.dsh: >=0.2.0-rc.2 <0.4.0` and `peerDependencies["@deepseek-ai/dsh-home-paths"]: >=0.2.1-rc.2 <0.4.0` (`dsh plugin --profile desktop add` produces zero compatibility warnings).
- **User real desktop acceptance (2026-12-15): PASS**
  - Installed `.68` persistent tarball `9A8C417F…` (`lib/client.js` `1,502,405 B` / `BBC72E91…`) into the shared `desktop` profile; user verified **PASS** on both **Official DeepSeek Harness `0.3.0-rc.2`** and **`DSH NEXT 2.0.28-next`**.
- **Isolated Playwright E2E & all-locales release gates (Agent run at user's explicit request, 2026-12-15; same `.68` tarball `9A8C417F…` + E2E commit `f260d4a`)**:
  - E2E suite upgrades in `f260d4a`: aligned Tier D `280px`/`300px` narrow header assertions with `.68` H5 compact controls (while keeping `264px` collapse & re-expand); expanded `all-locales` to **24 cases** (adding `zh-MO`, verifying all 3 Traditional Chinese regional pointers `meta.detail === "docs/readme/README.zh-Hant.md"`, and asserting all 24 locales hit their localized README H1+H2 in the real browser plugin detail page); updated `locale-pack` / `all-locales` overlay dismissal for Official `0.3.0-rc.2` Japanese modal (`続ける`); added `DSH NEXT` auto-detection (`DSH NEXT.exe` + `resources\app.asar\node_modules\@deepseek-ai\dsh\lib\bin.js`) to `scripts/qa/start-isolated-web.ps1 -HostRoot`.
  - **Official DeepSeek Harness `0.3.0-rc.2`** (`$env:LOCALAPPDATA\Programs\DeepSeek Harness`):
    - **Lane A (`port 4496`)**:
      - `npm run test:isolated` (fresh home `dsh-sg-e2e-20261215-073719`): **PASS** — narrow matrix **30 pass / 0 skip / 0 failure**, **71 screenshots**; Tier D `280px`/`300px`/`360px` header title stays `collapsed="false"`, `264px` collapses and re-expands cleanly; `preview geometry: dialog 560x560px, narrow sidebar 248px, body scroll 3659>466px, row gaps [0,0,0]`; `ORGANIZE_GEOMETRY` **PASS**.
      - `npm run test:ui-browser` (fresh home `dsh-sg-e2e-20261215-074031`): **PASS** (`UI_RUNTIME bundleEntries=1, executedBytes=5174589, sourceBytes=5174589, executedRatio=1, pageErrors=[]`).
    - **Lane B (`port 4497`, `-LocalePack e2e/fixtures/ja-locale-pack`, fresh home `dsh-sg-e2e-20261215-075355`)**:
      - `npm run test:locale-pack`: **PASS**.
      - `npm run test:all-locales`: **24/24 PASS** (all 19 full locales + `zh-TW`/`zh-HK`/`zh-MO`/`zh-CN`/`pt-BR`, verifying all 3 Traditional Chinese regional `meta.detail` pointers and localized README H1+H2 rendering on the real browser plugin detail page; **8 screenshots**, `0 pageErrors`).
  - **`DSH NEXT 2.0.28-next`** (`$env:LOCALAPPDATA\Programs\DSH NEXT`, `@deepseek-ai/dsh 0.3.0-rc.2`, **Lane C**, `port 4498`, fresh home `dsh-sg-e2e-20261215-074950`):
    - `scripts/qa/start-isolated-web.ps1 -HostRoot` detected `DSH NEXT.exe` + in-asar CLI and installed `.68` cleanly.
    - `npm run test:ui-browser`: **PASS** (`UI_RUNTIME bundleEntries=1, executedBytes=5175096, sourceBytes=5175096, executedRatio=1, pageErrors=[]`).
- **Truthful boundaries**:
  - `npm run test:organize-lifecycle` (the 6-minute synthetic loopback Chromium lifecycle suite) was **not** re-run on `0.4.0-beta.68`; the latest recorded run remains the **47/47 PASS** on `2e5e870` (2026-12-14) below.

## Release-prep verification: DSH 0.3, concurrency, grouped reorganize & workbench (2026-12-14, `0.4.0-beta.67` HEAD `1445a86`)

- Verified code HEAD `1445a864a0ba46e6a689119c7a0e165643e5035d`
  (`feature/organize-batch-selection`, version `0.4.0-beta.67`, release-prep
  tree; latest published tag prior to release remains `v0.4.0-beta.66`,
  2026-11-16). Code-evidence tarball: **1,394,860 bytes**, **284 files**,
  SHA-256 `69879A7A2FC4879BFAD3A789A061B8FFF65DF9D066DEE5E33C02576DEE3F8468`
  (`lib/client.js` **1,123,648 B** / SHA-256 `B9BBE760…`). Documentation synced
  after packaging.
- Local gates (all PASS on `1445a86`):
  - `npm run check:style`: **PASS** (**303 files**)
  - `npm test` / `npm run check:coverage`: **2249/2249 PASS** (0 fail, 0 skip);
    coverage **95.67% lines / 90.17% branches / 91.79% functions** (thresholds
    92/80/85)
  - `npm run check:ui`: **96/96 PASS**
  - `npm run build` & `npm run check:lib`: **PASS** (`4ae08df9e0aa`,
    `lib/client.js` **1,110,927 B** build output + 17 lazy locale chunks
    **826,946 B**), `node --check lib/client.js` **PASS**
  - `npm run check:release`: **PASS** (four version sources `0.4.0-beta.67`,
    release note present, `.67` bundle stamp, **26/26** packaged paths)
  - `node scripts/qa/check-bundled-audit.mjs`: **PASS** (`react-dom`,
    threshold `high`)
  - `npm pack --dry-run`: **PASS** (**284 files**); `git diff --check`: **PASS**
  - Locales: **623 keys × 19 dictionaries** (100% key/placeholder/plural parity,
    0 English leftovers across the 18 non-English dictionaries for new UI keys).
- **DSH 0.3 (`DSH NEXT 2.0.27-next` / `@deepseek-ai/dsh 0.3.0-rc.1`) evidence**:
  - Isolated `DSH NEXT 0.3.0-rc.1` live web smoke (agent run on P3 `0fe746c`
    build): unauthenticated `401`, `200 /control/doctor`, `200 /load`
    (`mode=webServerAuthorize`), and `200 /organize/status` **PASS**.
  - **User real desktop acceptance on `DSH NEXT 2.0.27-next`** (2026-12-14):
    - Real live-provider Deep organize runs verified end-to-end (103-session
      run with zero `503`/truncations; 187-session / 24-batch concurrent Deep
      organize with Apply completing cleanly);
    - Cascading tri-state grouped-session selection, wide workbench UI, and
      non-`zh`/`en` multi-language switching (via 17 synchronized lazy locale
      chunks) verified normal by user on real desktop.
- **Automated Playwright boundaries (truthful gaps)**:
  - Automated Playwright suites (`test:isolated`, `test:ui-browser`,
    `test:organize-lifecycle`, `test:locale-pack`, `test:all-locales`) were
    **not** re-run on `1445a86`; the latest automated Playwright runs remain
    `2e5e870` (2026-12-14, below) and `2026-11-28` (community 23/23 locales).

## Organizer teardown, audit & coverage stabilization evidence (2026-12-14, historical HEAD `2e5e870`)

- Verified code HEAD `2e5e870` (`feature/organize-batch-selection`, version
  `0.4.0-beta.67`, local unpublished batch; latest published release remains
  `v0.4.0-beta.66`, 2026-11-16). The code-evidence tarball was
  **1,339,824 bytes**, **282 files**, SHA-256
  `40DDE3D45FBFE57911962756BD3248F4F3C75D28635077EE51596C2810A73D08`. This
  documentation record was added after packaging.
- Local gates (all PASS on `2e5e870`): `check:style` (**292 files**),
  `npm test` (**2181/2181**, 0 fail, 0 skip), `check:ui` (**96/96**),
  `check:coverage` (**94.56% lines / 89.61% branches / 91.40% functions**
  against 92/80/85 thresholds; `src/host/routes.js` restored to
  `91.36% / 85.91% / 100.00%`, `src/host/organize-run-host.js`
  `90.82% / 78.05% / 93.75%`), `npm run build` (reproducible), `check:lib`
  (`835c3ffef355`, `lib/client.js` **1,056,815 B**), `node --check lib/client.js`,
  `check:release` (**26/26** packaged paths), `check-bundled-audit.mjs`
  (`react-dom`, threshold `high`) PASS, `npm pack --dry-run` (**282 files**),
  and `git diff --check 6341d87..HEAD`.
- Loopback Chromium `npm run test:organize-lifecycle`: **47/47 PASS**
  (**509.3 s** total, `browserClosed: true`). The long case reached preview in
  **322.991 s** (`47` serial summaries + `3` cluster batches `[16, 16, 15]`,
  `50` synthetic calls / `600` synthetic tokens, **0 real provider calls**).
- Official DeepSeek Harness 0.2.2.0 (`@deepseek-ai/dsh` 0.2.2-rc.1, agent runs
  in separate disposable homes — **not** user desktop acceptance, **0 real
  provider calls**):
  - `npm run test:isolated` — **PASS** (port 4461, home
    `dsh-sg-e2e-20261214-014556`): narrow matrix **30/30** (0 skip, 0 failure);
    preview geometry `560×560` / narrow sidebar `256px` / body scroll
    `3659>466` / row gaps `[0,0,0]`; organizer at `320×180` → `288×153` at
    `(24, 19)`, `stubbedGET: true`, `organizerPosts: 0`.
  - `npm run test:ui-browser` — **PASS** (port 4462, home
    `dsh-sg-e2e-20261214-014836`): `executedRatio: 1` (**3,597,560 B**).
- Community & locale boundaries (truthful gaps):
  - Community Desktop was not installed on this machine during this run, so
    community A+ and community locale sweeps were **not** re-run on this tarball.
  - On Official DeepSeek Harness 0.2.2.0, `test:locale-pack` and
    `test:all-locales` were blocked by the official host's initial welcome
    overlay (`_mask_14mp3_18` / `"Get started"` modal, which those two legacy
    Community-targeted specs do not yet dismiss).
  - `lib/client*.js` (`835c3ffef355`) and `locale/*.json` (**596 keys × 19**)
    are byte-identical to the 2026-11-28 `05:31` build that passed Community
    `test:isolated` (30/30), `test:ui-browser`, `test:locale-pack`, and
    `test:all-locales` (**23/23**). A fresh locale runtime sweep (and user
    desktop acceptance) remains required before any release tag.

## Organizer workflow acceptance (2026-11-28)

- The same **1,334,715-byte** code-evidence tarball was installed in both
  hosts. It contained 282 files and had SHA-256
  `F33704DE2C9E73E275055E5BE4C90CF7958C983660D59B82C54E464317D5F0E3`.
  Build, bundle freshness and syntax, style, release structure, and packaging
  checks passed. The source, test, and generated file set matched all 348
  pre-run SHA-256 values after validation. This record was added after packaging.
- The independent integration reviews passed. Unit and contract tests passed
  **2112/2112**, and UI runtime tests passed **96/96**. Coverage was
  **94.54% lines / 89.33% branches / 91.02% functions**. The controller and
  UI checks covered Apply rejection and separate Result read or compatibility
  notices. A matching success receipt kept Done, Finish, and eligible Undo
  available while the next Status was pending or returned 403.
- The loopback Chromium lifecycle suite passed **47/47**. The long case
  reached preview in **320.071 s**, retained the run across disconnect and
  reload, and recorded zero real model calls. All four steps stayed pending
  during the first run lookup. A named scanning status activated Scan. After
  restart with a persisted Apply intent, Model output showed Preview as
  complete and Apply as current.
- The old-window close tests preserved the mounted rename input and text when
  the user canceled confirmation. A restart required the matching Ready Result
  before the protected window could close. Closing and reopening caused zero
  additional POSTs or group CAS operations, kept the recovery record
  byte-identical, and restored the saved preview with Apply still protected.
- Community Desktop and official DeepSeek Harness 0.2.2.0 each passed full
  `test:isolated` with a narrow matrix of **30/30** and passed `test:ui-browser`
  in separate disposable homes. At 320 × 180 the installed organizer measured
  **288 × 153** at **(24, 19)** with pointer, focus, scroll, and close verified.
  The host menu trigger was obscured at that size. The installed test reopened
  at 1280 × 900, and the loopback fixture reopened at 320 × 180. The installed
  organizer smoke sent zero organizer POSTs. The community Japanese locale-pack
  test and all **23/23** locale and alias switch cases passed in a disposable home.

## Organizer workflow integration evidence (2026-11-28)

This snapshot precedes two review fixes for a draft-version change during
Apply settlement and a Result notice that persisted into a newer draft.

- The installed code-evidence tarball was **1,333,699 bytes** with 282 files
  and SHA-256 `566B6B1BA69264FA99DD325404E2BD6969F2F1B45D4436EC0944F655C69EC89B`.
  Build, bundle freshness and syntax, style, release structure, and packaging
  checks passed. All 348 source, test, and generated file hashes matched before
  and after the validation lanes. This record was added after packaging.
- Unit and contract tests passed **2098/2098**, and UI runtime tests passed
  **96/96**. Coverage was **94.41% lines / 89.28% branches / 90.89% functions**.
  The controller and UI tests covered confirmed Apply rejection alongside a
  Result 403, ongoing Apply alongside a compatibility 409, and late replies
  from a prior attempt. The settlement snapshots kept actions unavailable
  until the matching Ready Status and Result made the preview available.
- The complete loopback Chromium lifecycle suite passed **47/47**. The long
  case reached preview in **320.578 s**, retained the run across disconnect
  and reload, and recorded zero real model calls.
- Community Desktop and official DeepSeek Harness 0.2.2.0 each passed full
  `test:isolated` with a narrow matrix of **30/30** and passed `test:ui-browser`
  in separate disposable homes. At 320 × 180, the installed organizer measured
  **288 × 153** at **(24, 19)** with pointer, focus, scroll, and close verified.
  The host menu trigger was obscured at that size. The installed test reopened
  at 1280 × 900, and the loopback Chromium fixture also reopened at 320 × 180.
  The installed organizer smoke sent zero organizer POSTs.
- The community Japanese locale-pack test and all **23/23** locale and alias
  switch cases passed in a disposable home. The switch sweep covered the host
  header, group dialog and menu, profile controls, and settings.

## Organizer elapsed and focus integration evidence (2026-11-28)

This snapshot includes elapsed time across reload and focus-aware observation.
The final Draft Retry and anonymous cancellation corrections came later.

- Unit and contract **1976/1976**, UI runtime **81/81**, coverage
  **93.94% lines / 88.60% branches / 90.49% functions**, and complete
  loopback Chromium **42/42** passed. The long case reached preview in
  **321.055 s**. Elapsed time rose from **2 to 10 s** offline, then showed
  **13 s** after reload and **14 s** in an independent view on the same run.
  The two views received the same preview. Real model calls were zero.
- The **1,319,335-byte** code-evidence package SHA-256 was
  `B2469E88565980419B529199C1CBEB860534C7C2F3731882A6D1BBCCAB115DC3`.
  Build, freshness, syntax, style, release structure, and pack checks passed.
  Both isolated host matrices passed **30/30**, and both browser UI tests passed.
  Community Japanese locale-pack and all locale switches passed **23/23**.
  Community A+ and the locale sweep passed in fresh homes on retry after a
  detached confirmation button and an incorrect profile-popover language
  in their respective first runs.

## Organizer follow-up integration evidence (2026-11-28)

This snapshot precedes the final fixes for draft conflict confirmation,
run identity handoff, running time, and focus-aware observation.

- Unit and contract tests passed **1939/1939**, and UI runtime tests passed
  **79/79**. Coverage was **96.02% lines / 89.42% branches / 93.91% functions**.
  Build, bundle freshness and syntax, style, release structure, and pack dry
  run passed. The loopback Chromium suite passed **42/42**. The long case took
  **321.534 s**, kept one run through disconnect and reload, and recorded zero
  real model calls.
- Both Community Desktop 0.14.0 and official DeepSeek Harness 0.2.2.0 passed
  full `test:isolated` in disposable homes using the same **1,314,681-byte**
  code-evidence pack, SHA-256
  `E2300623508A7A4C9E2FCDE048265170F20FAB77C8F70A3CCB57E4DACB441A1A`.
  Each narrow matrix passed **30/30**. At 320 × 180 the organizer measured
  **288 × 153** at **(24, 19)**, with pointer, focus, scroll, and close verified.
  The installed host covered the profile trigger at that size. The installed
  test reopened at 1280 × 900, and the separate Chromium fixture reopened at
  320 × 180. The installed organizer smoke used GET fixtures and sent zero
  organizer POSTs.
- Community browser UI, the Japanese locale pack, and all **23/23** locale
  switch cases passed. Official browser UI passed on a second fresh home
  after a groups-view visibility timeout on the first run. These browser
  runs used the same pack and disposable profiles.

## Organizer recovery and flow stage evidence (2026-11-27)

- The integration run passed **1806/1806** unit and contract tests and
  **72/72** UI runtime tests. Coverage was **95.98% lines / 89.18% branches /
  93.80% functions**. Build, bundle freshness and syntax, style, and release
  structure checks passed. Later changes require another integrated run.
- The loopback Chromium lifecycle run passed **34/34** with synthetic models.
  Its long case took **320.760 s** from confirmation to preview, retained the
  same run across disconnection and reload, and recorded zero real provider
  calls. The suite also covered cross-process draft recovery, Apply and Undo,
  and candidate selection across 250 sessions.
- The community isolated host used a 1,300,625-byte stage pack with SHA-256
  `4B7BD32A62077ECD5A2FEA6886C1F3B3242150880F1CB1E384EE9F01263BE855`.
  `test:ui-browser`, `test:locale-pack`, and `test:all-locales` (**23/23**)
  passed. `test:isolated` failed two fractional-width assertions and one RTL
  profile-popover placement assertion. The host ran with a disposable profile.

## Earlier organize dialog flow and geometry (.67)

- The earlier dialog-flow build passed **1688/1688** unit and contract tests and **58/58**
  UI runtime tests. The full Chromium lifecycle suite passed **20/20** on
  loopback routes with a synthetic provider, including a 321.062 s run that
  reconnected and retained all 47 candidates. It also checked selection with
  the candidate scrollbar, background detachment, confirmed discard,
  strict undo, and frame position across dialog stages.
- Browser geometry checks covered a fixed footer in RTL, a German completion
  page resized to 180 px tall, and keyboard and pointer access to the footer
  when a 350 × 120 viewport requires the dialog to scroll. The preview and
  model output scroll independently of the footer when the dialog has room.
- The community DSH `test:isolated` lane passed with the code-evidence tarball
  `F967AA71104B7A9DA11DAEC5D594CADA521F9693A856729431D82A8D7568BB6D`
  before this documentation update. The narrow matrix passed 30/30. The
  installed dialog opened from the profile menu and passed pointer movement,
  pointer and keyboard resizing, Home, and Escape. The smoke page stubbed
  organizer GETs and observed zero organizer POSTs.

## Background organize lifecycle (T6 / 2026-11-19)

T6 evidence-package gates: **1595** unit/contract, **58** UI runtime, coverage
**95.73–95.74% lines / 87.52% branches / 93.08% functions** (thresholds 92/80/85),
**542 keys × 19**. Build, bundle freshness/syntax, style, release structure and
pack dry run pass; `DOC_VERSION` is still 1. Browser lifecycle tests are an
opt-in lane (`npm run test:organize-lifecycle`), not included in the coverage
percentages.

| Lane | Evidence and boundary |
|---|---|
| Lifecycle: wide model window | Chromium on a disposable loopback Node host with real routes/coordinator, controller, React views and CAS. 47 serial synthetic summaries + 1 cluster, 576 synthetic reported tokens. The run took **317.472 s** wall time and remained the same run/plan through 8.229 s offline, reload and a separate observer. The browser received `202` in **53 ms** with model work held. |
| Lost ACK, retry, crash and cancellation | The transport fixture truncates a real `202`; the browser's request fails, then actual status discovery recovers without another start. Explicit byte-identical replay simulates an intermediary (not an assertion of automatic Chromium POST retry). A separate unconsumed case requires user action to resend. New process and port with empty browser storage report `interrupted` and reject the old ticket; no worker resumes. Explicit summary/cluster cancellation retains late synthetic usage but publishes no plan. |
| Small context, RTL and expiry | 47 summaries + two cluster batches (24 + 23) against a synthetic 4,200-token native window and an 800-token output default; all 47 identities survive exactly once. At 360×620, Arabic RTL preview measures 340×588 and content scrolls vertically without horizontal overflow. Ready TTL is 15 minutes; expiry is tested by advancing the fixture host clock, not waiting another 15 minutes. |
| Apply / Undo safety | Preview and observations do not change revision. One manual Apply commits revision 0 → 1 then releases; Undo commits 1 → 2 via the same CAS. Denied and stale Apply do not write; a racing real CAS conflict returns 409 and neither releases nor overwrites the winning document. Archive, title/content and profile reconciliation also remain covered by the unit/contract suites. |
| Same-pack isolated installed host | `test:isolated` initially exited 1 on a stale English profile-count assertion; same pack on a fresh home passed once the test was corrected (no product change). Narrow matrix 30/0/0; profile preview 560×560, sidebar 256 px, scroll 3659 > 466, row gaps [0,0,0]. `test:ui-browser` passed on a separate fresh home. |
| Same-pack community locale host | In a fresh temporary home with the Japanese fixture, `test:locale-pack` **PASS** (Japanese onboarding/dialog) and `test:all-locales` **PASS 23/23** (locale/alias cases). The sweep checked the header, new-group dialog, group menu, profile popover/preview and settings/config with organize off. This is not organizer locale coverage, official-host A+ O or user desktop acceptance. |

The installed host lanes used the single code-evidence tarball SHA-256
`CF65FF58683D2143917DA4CE174B6054FFEBFC5773C45324804681A58D2E53E3`
(1,208,684 bytes, 277 entries; pre-T6-docs pack), not the older `.67` packs below.
The lifecycle lane uses the same production source and a synthetic host-service
fixture, not the installed desktop web shell. No real provider calls, billing,
user desktop acceptance, or user-profile installation are claimed in T6.

### Historical `.67` Step 5 baseline (2026-11-17)

The final Step 5 gate sequence (the style/test/release rerun after the docs
writeback) runs **1419/1419** unit/contract tests (0 fail, 0 skip; 4.3 s
across the batch's gate logs) with coverage **95.74% lines / 87.03% branches /
92.54% functions** (the batch's coverage-gate logs read 95.73–95.74 /
87.03–87.05 / 92.54; 92/80/85 thresholds).
`check:ui` is **53/53** (1 module-load + 52 cases across **32** client modules),
`DOC_VERSION` stays 1, and the dictionaries carry **493 keys × 19**.
The host registers **five** `/dsh-session-grove/organize/*` routes (`status`,
`estimate`, `plan`, `apply`, `cancel`) and no `/organize/signal`.
`check:style` is **PASS (265 files)**, `check:lib` **PASS** (the build
reproduces the on-disk bundle byte-for-byte), `check:release` **PASS** (four
version sources, this batch's release note, `.67` bundle stamp, 25/25 packaged
paths) and `npm pack --dry-run` reports **268 files**.
Both A+ commands passed for their dated evidence builds below. The later
per-run model-picker change uses six additional keys (499 × 19) and is covered
by model-catalog/argument/revalidation contract tests and a UI runtime case;
the dated A+ evidence below is not a rerun against that change.

For that November 17 `.67` baseline, the coverage denominator is what `npm test` loaded:
**107 of the 136** `src/**/*.js` files. Every `src/core`, `src/host`,
`src/shared` and `src/adapters` module is in the denominator; the **29**
unloaded files are all client modules — 28 non-entry client modules plus the
bundle entry `src/client/index.js` — and include the new
`organize-dialog.js` / `organize-preview.js`, which are exercised only by
`check:ui` and the browser runtime. That is a different number from
`check:ui`'s **32** `uiModules`: the UI runtime loads the component graph that
`npm test` does not, so the two figures must not be mixed. The `.66` baseline
denominator was **93 of 120** (the 27 unloaded files were 26 non-entry client
modules plus `src/client/index.js`; of the component modules only
`components-resize-handle.js` loaded, dynamically, from
`width-gesture.test.js`).

| Step | Scope | Unit/contract | Coverage (lines / branches / functions) |
|---|---|---|---|
| 9 | drag line via `transform`, preview/commit split, adaptive backpressure | 1096/1096 (pre-patch 1085/1085) | 94.80–94.82 / 86.58–86.66 / 91.67 |
| 10 | dialog gesture / scrollbar / drag-target coalescing + drag label cache | 1156/1156 (patch round) | 94.92 / 86.73 / 91.65 |
| 11 | A: 70 ms drop-target candidate hold | 1160/1160 | 94.94 / 86.79–86.82 / 91.93 |
| 12 | A2: 100 ms speed gate + 40 ms hold upgrade | 1168/1168 | 94.97–94.99 / 86.85–86.88 / 91.96 |
| 13 | closeout: capture off by default, audit hardening, final docs | 1171/1171 | 95.00–95.01 / 86.89–86.92 / 91.97 |
| 14 | cheap-debt cleanup: docs truth, dead aliases, comment drift, threshold contract tests | 1173/1173 (+2) | 95.00 / 86.89 / 91.97 |

The Step 12 delta is +8 cases in `drag-frame.test.js` (22 → 30): the drop-target
committer now has the v10 speed gate — a fast sweep still holds a new target for
70 ms, a slow aim (net speed below 0.5 px/ms over a 100 ms sample window) or a
pause above 100 ms commits it immediately, a pending hold is upgraded when the
same target's last 40 ms of samples slow down, a missing pointer falls back to
the fixed hold, and the `drag:targetImmediate` counter stays disjoint from
`drag:targetPending`. The wiring is a `{ x, y, t }` pointer sample taken once
per native dragover at the dispatch boundary (`event.timeStamp` dedupe) and
passed only by the four non-null set points. The Step 11-A delta was +4 cases
in `drag-frame.test.js` (18 → 22): the committer holds a candidate for
`TARGET_HOLD_MS` (70 ms) under a fake clock instead of committing on the next
animation frame — a repeated same target does not restart the hold, a changed
target restarts it, drop/dragend/dragleave flush synchronously, and one case
exercises the default `performance.now` / `setTimeout` / `clearTimeout` path.
It supersedes the frame batch only for the drop target (`frame-batch.js` still
serves the dialog and scrollbar). The Step 10 delta was +60 cases:
`frame-batch.test.js` (13), `dialog-frame.test.js` (17),
`scroll-frame.test.js` (12) and `drag-frame.test.js` (18) cover the rAF
coalescer, the dialog gesture settle, the scrollbar mount-vs-frame split and
the drag-target/label-cache contract; the step adds three DOM-free client
modules (`frame-batch.js`, `dialog-frame.js`, `drag-frame.js`) that the React
modules import. The Step 13 delta was +3 cases: the 0.55 px/ms sweep sampled at
3–9 ms steps over 100+ ms (0–1 immediate decisions, exactly one commit), the
`resetSamples()` cross-drag isolation case, and a wiring lock proving both drag
starts reset the window and the pointer dedupe; `perf.test.js`,
`scroll-frame.test.js`, `dialog-frame.test.js` and `tests/host/entry.test.js`
now opt in explicitly because the release build ships capture off, and the
default-off case was kept as the first assertion (it fails if
`PERF_MEASURE_BUILD` is flipped back to `true`). The Step 14 delta is +2 cases
in `drag-frame.test.js` (33 → 35) and no production behavior change: one case
pins the six drag thresholds as literals (70 ms hold, 0.5 px/ms gate, 100 ms
entry window, 40 ms upgrade window, 2 ms sample dedupe, 100 ms pause) so a
silent retune fails, and one 0.45 px/ms aim case (3–9 ms samples) proves the
slow path counts a `drag:targetImmediate` decision and publishes its target
exactly once without requiring the publish on one particular event. The same
step deletes the unused `handleWidthChange` / `handleWidthCommit` aliases (the
tests call `previewWidth`/`commitWidth` directly) and fixes the `frame-batch` /
`drag-frame` / `dialog-frame` header comments; none of that changes runtime
behavior.

**Historical `.67` community A+ evidence (2026-11-17, first code-evidence package).**
The package is `dsh-session-grove-0.4.0-beta.67.tgz`, **1,089,345 bytes**, sha256
`AF73ABCD4315384755B5E1771F9CA21C8C4A14CBB754B70BA4C798042D39DF22`, **268
files**, packed to `%TEMP%\dsg-org-67\` (outside the repository) from the
November 17 tree. The packaged `lib/client.js` is **824,426 bytes**, sha256
`F86A6623809373D25C6CE680F91F6E44E8A32CCC2A5EC4DD68B7341A7E5BD2AF`, version
stamp `.67`; it is byte-for-byte identical to the on-disk `lib/client.js` and
to a fresh `npm run build`. Its packaged docs predate this evidence block and
still say the A+ runs are pending, so the repository docs — not the tarball's
docs — are the current ones; repacking the final tree yields a separate
docs-current package. Both isolated instances below installed this package and
report plugin version `0.4.0-beta.67`. These are **agent debug runs at the
user's explicit authorization**, not user runs.

- `npm run test:isolated` — **PASS** (exit 0) on fresh home
  `<temp>\dsh-sg-e2e-20261117-121037` (port 4420): narrow matrix **30 pass /
  0 skip / 0 failure** (the narrow-matrix count, not the whole suite), **71
  screenshots** (69 narrow-matrix cells + 2 baseline), preview geometry dialog
  **560×560**, narrow sidebar **252px**, body scroll **3659>466**, row gaps
  **[0,0,0]**; log `%TEMP%\dsg-org-67\isolated-A.log`. The start script's 8 s
  fixed wait plus 20 × 500 ms URL probe (≈18 s upper bound) expired before the
  redirected stdout flushed on this cold start and it raised `isolated web URL
  not found on port 4420`; the instance was running and the URL was read from
  `<TEST_HOME>\web.out` (the web process was stopped after the run, no files
  were deleted).
- `npm run test:ui-browser` — **PASS** (exit 0) on a **second** fresh home
  `<temp>\dsh-sg-e2e-20261117-121917` (port 4421; not reused from A):
  `UI_RUNTIME {"bundleEntries":1,"executedBytes":2732313,"sourceBytes":2732313,
  "executedRatio":1}`, coverage JSON `pageErrors: []`; this spec takes **no
  screenshots** (0); log `%TEMP%\dsg-org-67\ui-browser-B.log`.
- Neither command needed a retry and no failure screenshot exists.
- The November 17 evidence packages did **not** run `test:locale-pack` or
  `test:all-locales`. The separate November 19 T6 community results above
  used a later code-evidence package and do not apply to these older packs.

**Community Desktop 0.14.0 / DSH 0.2.2-rc.1 isolated A+ (2026-11-17, agent debug runs; not official A+ O or user desktop acceptance).** This historical compatibility lane used `dsh-desktop 0.14.0` with `@deepseek-ai/dsh 0.2.2-rc.1` and Cordis 4.1.0. It is separate from the November 19 T6 pack and temporary-host run. The 0.2.2 adapter audit found the plugin's used slots (`sidebar.workspaces`, `sidebar.footer.action`, `plugins.bundle.config`), client row fields (`id`/`displayTitle`/`projectionValues`/`retainedBy`), `useSessions` / `useWorkspaces` / `useSessionStatus`, `uiWorkspace`, `webServer`, `connection`, `sessions`, `sessionTitle.get` and `workspaceRegistry.archivedSessionIds` still present. In 0.2.2 the `ctx.slots` service is owned by `dsh-client-ui-renderer` (`dsh-client-ui-slots` is pure core), so the manifest lists both. Code-evidence package: `$TEMP\dsg-compat-022\dsh-session-grove-0.4.0-beta.67.tgz`, **1,095,110 bytes**, sha256 `41B825513689E4B1F38B0107E61FBF9DCDE06B643BF58F368B316D2E2ABEAA2C`, 268 files; packaged `lib/client.js` **827,325 bytes**, sha256 `C433ED00120DD5C78DCD7CB336B3C7E4F877187F50ECB5B39F4FDF2ADBC85D10`. The isolated host was started with the updated `start-isolated-web.ps1` fallback to `resources\app.asar\node_modules\@deepseek-ai\dsh\lib\bin.js`; installed plugin version reports `0.4.0-beta.67`.

- `npm run test:isolated` — **PASS** (exit 0) on fresh home `<temp>\dsh-sg-e2e-20261117-154142` (port 4431): narrow matrix **30 pass / 0 skip / 0 failure**, **71 screenshots**, preview geometry dialog **560×560**, narrow sidebar **256px**, body scroll **3659>466**, row gaps **[0,0,0]**. The Desktop 0.14.0 shell has an **8px** host inset (community 2.0.18 has 12px); the e2e now measures that inset instead of hard-coding 12 and accepts the 300px Tier D title staying expanded because its measured title box lands in the documented 42–50px hysteresis band. Default-off organize still produces expected `403 organize-disabled` console lines for `/organize/status`; they are not page errors and did not fail the suite.
- `npm run test:ui-browser` — **PASS** (exit 0) on a second fresh home `<temp>\dsh-sg-e2e-20261117-154430` (port 4432): `UI_RUNTIME {"bundleEntries":1,"executedBytes":3378425,"sourceBytes":3378425,"executedRatio":1}`; coverage JSON `pageErrors: []`. No screenshots in this spec.
- Both isolated web processes were stopped; no files were deleted. The previous community 2.0.18 / 0.2.1-rc.2 evidence above remains the old-host record and was not overwritten.

**`.66` release-lane evidence (2026-11-16, final package).** The package is
`dsh-session-grove-0.4.0-beta.66.tgz`, **899,088 bytes**, sha256
`FB2A4EE93E742B30D85A51A1778A21A3518408C7E444D748D406E9C6C32ABDB8`, **251
files**, built from the `87a70b4` dev tip and packed to
`%TEMP%\dsg-perf-66\` (outside the repository); the packaged `lib/client.js`
is sha256 `7B3ED334FB7417AD65705DFA9137F1A510C717C88F70D577B2416BD179169641`.
Both isolated instances below installed this package and report plugin version
`0.4.0-beta.66`. These are **agent debug runs at the user's explicit request**,
not user runs.

- `npm run test:isolated` — **PASS** (exit 0) on fresh home
  `<temp>\dsh-sg-e2e-20261116-034628` (port 4418): narrow matrix **30 pass /
  0 skip / 0 failure** (the narrow-matrix count, not the whole suite), preview
  geometry dialog **560×560**, narrow sidebar **252px**, body scroll
  **3659>466**, row gaps **[0,0,0]**; log
  `%TEMP%\dsg-perf-66\aplus-final.log`.
- `npm run test:locale-pack` — **PASS** and `npm run test:all-locales` —
  **23/23 PASS** on fresh home `<temp>\dsh-sg-e2e-20261116-035128` (port 4419)
  with `e2e/fixtures/ja-locale-pack`; log
  `%TEMP%\dsg-perf-66\locale-final.log`.
- The latest **user desktop acceptance** remains the 2026-11-15 run of the
  `.66` behavior; the post-acceptance Step 14 delta is dead code, comments,
  docs and the rebuilt artifact only, so runtime behavior is unchanged.

This `.66` block was written before the 2026-11-16 tag; `.66` was published
afterwards (GitHub Release plus npm `latest`).

This file is the single source of truth for **what has actually been verified**
and at which level. Other docs should link here instead of restating counts.

Automated gates are `npm run check:style`, `npm run check:lib`, `npm test`,
`npm run check:coverage` and `npm run check:ui` in CI, plus
`npm run check:style`, `npm run check:lib`, `npm run check:ui` and
`npm run check:release` in the release workflow. Since the `.61` batch both
workflows also run a production dependency audit
(`npm audit --omit=dev --audit-level=high`) and the two third-party actions are
pinned to immutable commit SHAs. `check:ui` is now 53 UI runtime cases (1
module-load + 52 cases across 32 client modules) + 1 browser runtime spec, not
full browser UI coverage. The A+ / LP
rows below are manual local evidence: the release workflow does not start an
isolated DSH instance or run Playwright, so a release note cannot claim A+ or
all-locales as an automated CI result.

Counts in this file describe the current `dev` tree unless a line says
otherwise; the **`.67` batch evidence** above is the current count; the
**`.66` release-lane block** below and the **`.65` batch evidence** below are
historical (as are the published `.64`/`.63` figures). The `.65` tree runs **1031/1031** unit/contract tests and
**45/45** `check:ui` cases with **397 locale keys in 19 dictionaries** (no
locale resource changed); its real-host evidence is **PASS** (2026-11-13,
agent debug run at the user's explicit request; the S1–S6 lane used two
fresh homes, the ui-browser retry reusing its home, with the 835,756-byte
tarball; after S7 the full `test:isolated` run used the **842,325-byte** S7
code-evidence tarball on fresh home `160323`).
The `.64` tree (released as `v0.4.0-beta.64` on 2026-11-12) ran
**938/938** unit/contract tests and 44/44 `check:ui` cases; the `.64` community
run passed `test:isolated`, `test:ui-browser`, `test:locale-pack` and
`test:all-locales` on 2026-11-12. The `.63` tree (released as
`v0.4.0-beta.63` on 2026-11-12) ran **914/914** unit/contract tests and 42/42
`check:ui` cases with **397 locale keys in 19 dictionaries** (385 → 397 in that
batch: 12 keys for the entry hint, in-place hints and the documentation-site
entries; `onboarding.title` / `onboarding.body` were rewritten shorter). The
`.63` community run passed `test:isolated`, `test:locale-pack` and
`test:all-locales` on 2026-11-12; only the fresh-host browser spec
(`test:ui-browser`) was **not** run for `.63`. The `.62` four-command A+ C
evidence below is the previous complete sweep and applies to the `.62` tarball;
the `.64` batch below also has all four commands.

**`.65` batch evidence (dialog keyboard timing + architecture cleanup + menu
scroll stability (S7), 2026-11-13).** This batch is **released as
`v0.4.0-beta.65`** (2026-11-13; GitHub Release assets: `.tgz` +
`SHA256SUMS`); the previous published release is `v0.4.0-beta.64`
(2026-11-12). The tree
runs **1031/1031** unit/contract tests and **45/45** UI runtime cases (1
module-load + 44 component tests, 19 components across 28 client modules;
`plugin-host-commands.js` and `dialog-bodies.js` are the new client modules),
with the same **397** locale keys in 19 dictionaries (no locale resource
changed). No public API, control-protocol, storage-format, locale resource,
test id, CSS or ARIA contract changed; the only behavior change is the S7 menu
scroll-close bug fix. `DOC_VERSION` stays 1.

- `npm run check:coverage` — **PASS**: **94.84% lines / 86.92% branches /
  91.46% functions** on the final local run (thresholds 92/80/85; batch runs
  varied within 94.68–94.85 / 86.79–86.94 / 91.44–91.55).
- `npm run check:style` — **PASS** (228 files); `npm run build` — **PASS**
  (`lib/client.js` **662,743 bytes** on disk after the S7 rebuild, sha256
  `01F2B5B6…`, plus 17 lazy locale chunks **497,865 bytes**, version stamp
  `0.4.0-beta.65`); `npm run check:lib` —
  **PASS**; `node --check lib/client.js` — **PASS**; `npm run check:release` —
  **PASS** (four version sources agree, `.65` release note present, bundle
  stamp, 25/25 packaged paths); `npm pack --dry-run` — **PASS** (**246
  files**).
- **S1–S6 evidence tarball (historical):** `dsh-session-grove-0.4.0-beta.65.tgz`
  (**835,756 bytes**, sha256
  `AE0DE4AC115B0E39FD9ADBFDDA89A0BFCB211DAF9D5E116972226331F190B766`) is
  packed to `%TEMP%\dsh-grove-pack\` (outside the repository) from the
  `a60f616` tree — the last commit before the fresh-host evidence docs. Its
  `lib/client.js` was byte-for-byte identical to the then-HEAD (version stamp
  `0.4.0-beta.65`) but predates the S7 rebuild (662,098 bytes, not 662,743), so
  it does not contain the menu scroll fix; its packaged docs predate the
  evidence section and still say pending, so they must not be read as HEAD.
- **S7 code-evidence tarball:** `dsh-session-grove-0.4.0-beta.65.tgz`,
  **842,325 bytes**, sha256
  `F8680868A88B119DBC0158C81CD2D818AE9AF8DABDEFD06972CEFA548001D2F7`, packed to
  `%TEMP%\dsh-grove-pack-s7\` (outside the repository) from the `a24a414` tree;
  it carries the rebuilt `lib/client.js` (662,743 bytes) and is the package used
  for the post-S7 fresh-host `test:isolated` run. The repository HEAD docs are
  current; repacking HEAD gives a separate **docs-current** package with only
  the docs changed, recorded in `AGENTS.md` (not packaged) and the batch ledger.
- `npm run test:isolated` — **PASS** (exit 0) on fresh home
  `<temp>\dsh-sg-e2e-20261113-024652` with the S1–S6 evidence tarball: the
  **narrow matrix** ran **30 pass / 0 skip / 0 failure** (the narrow-matrix
  count, not the whole suite) and **71 screenshots** (69 narrow-matrix cells +
  2 baseline); preview geometry dialog **560×560**, narrow sidebar **252**,
  body scroll **3659>466**, row gaps **[0,0,0]**; the dialog-keyboard section
  that had failed before now passes.
  This was an **agent debug run at the user's explicit request** ("this time
  you run it first"), not a user run; it is **not** user desktop acceptance.
- `npm run test:ui-browser` — **PASS on the second attempt** (exit 0) on the
  S1–S6 lane's second fresh home `<temp>\dsh-sg-e2e-20261113-025209` (created
  02:52; the 02:57 retry reused the same home — **one clean failure plus one
  same-home retry**, not a home swap; the S1–S6 lane used two fresh homes, and
  S7 has a third fresh home, `160323`): `bundleEntries 1`,
  `executedBytes 2,572,166 = sourceBytes`, `executedRatio 1`, `pageErrors []`.
  The first attempt failed with only a 12s `session-groups-view` visibility
  timeout in its log; **no failure screenshot was retained**. The suspected
  cause — the host "Get started" dialog mounting after the script's 3.5s
  overlay probe and covering the view — is an **inference** from that timeout
  plus `e2e/ui-runtime.spec.mjs:74-82`, not a directly observed DOM state; it
  points to a test-script timing race, not a plugin failure. The retry log has
  no explicit PASS line; PASS is established by exit 0, the `UI_RUNTIME {...}`
  line, the absence of a FAIL line, and `ui-runtime-coverage.json`
  (`pageErrors: []`). Hardening `dismissOverlays` in
  `e2e/ui-runtime.spec.mjs` is left to a later batch (not changed for `.65`).
- **S7 post-rebuild `test:isolated`** — **PASS** (exit 0) on fresh home
  `<temp>\dsh-sg-e2e-20261113-160323` (port 4493) with the S7 code-evidence
  tarball (**842,325 bytes**, sha256 `F8680868…D2F7`): **narrow matrix 30 pass /
  0 skip / 0 failure** (the narrow-matrix count, not the whole suite),
  **71 screenshots** (69 cells + 2 baseline), preview geometry dialog
  **560×560** / narrow sidebar **252** / body scroll **3659>466** / row gaps
  **[0,0,0]**; the new S7 menu case (a probe scroll outside `.dsg-root` keeps
  the menu, a `.dsg-tree` scroll closes it) passes, and the host is still
  community 2.0.18 / DSH `0.2.1-rc.2`. The real conversation-pane scroller was
  **not** targeted by that case. The five manual menu checks **passed in the
  user's desktop client on 2026-11-13** (user desktop acceptance: profile
  `desktop`, plugin `0.4.0-beta.65`, `lib/client.js` 662,743 B / sha256
  `01F2B5B6…`); that manual PASS is the direct validation of the real
  right-hand pane. The e2e runs above remain an **agent debug run at the user's
  explicit request**, not a user run.
- **Release host-test lane (2026-11-13, final pack):** the release evidence
  tarball is `dsh-session-grove-0.4.0-beta.65.tgz`, **849,797 bytes**, sha256
  `1AB22F709F708DB70FF3E0564C6FE44C9D39DD09C25EAFF1AF915BEB1DD94D3C`, packed
  from the `ef33b20` tree. `npm run test:isolated` — **PASS** (exit 0) on
  fresh home `<temp>\dsh-sg-e2e-20261113-174117` (port 4494): narrow matrix
  **30 pass / 0 skip / 0 failure**, **71 screenshots** (69 cells + 2 baseline),
  preview geometry dialog **560×560** / narrow sidebar **252** / body scroll
  **3659>466** / row gaps **[0,0,0]**. `npm run test:locale-pack` — **PASS**
  (`PASS: third-party ja locale pack activates Japanese onboarding and dialog
  copy`) and `npm run test:all-locales` — **PASS 23/23** (last line `PASS: all
  23 locale switch cases`) on fresh home `<temp>\dsh-sg-e2e-20261113-174505`
  (port 4495) with `e2e/fixtures/ja-locale-pack`. Both were **agent** runs (at
  the user's explicit request), not user runs; the user desktop acceptance is
  the separate five-menu-check PASS above. Both hosts were stopped; the host
  matrix stays community DSH Desktop 2.0.18 / DSH `0.2.1-rc.2`.
- Architecture guards: import graph **116 source modules / 335 adjacency edges
  / 0 cycles** (the detector was exercised with a synthetic cycle during
  development, not committed as a fixture); `createHostCommands` exposes the
  **17** documented keys; the shell returns the **21**-key
  `createHostIntegration` contract; `uiModules` is **28**.
- No locale resource changed in `.65`, but the release lane above re-ran both
  locale commands anyway (`test:locale-pack` PASS, `test:all-locales` 23/23
  PASS); no official A+ O run is claimed, the latest official evidence remains
  `.61`.

The `.64` section below records the previous release (historical; not `.65`
evidence).

**`.64` batch evidence (narrow-viewport floating panels, 2026-11-12).**
This is the `.64` release (`v0.4.0-beta.64`, published 2026-11-12). The plugin
tarball used below was packed from this tree, so it carries the `.64` version
string:
`dsh-session-grove-0.4.0-beta.64.tgz` (**824,070 bytes**). The batch superseded
the `.63` counts in the then-current status
paragraph: the `.64` dev tree ran **938/938** unit/contract tests and
**44/44** UI runtime cases (1 module-load + 43 component tests, 19 components
across 26 client modules; `floating-panel.js` is the new module), with the same
**397** locale keys in 19 dictionaries (no locale resource changed).

- `npm run test:isolated` — **PASS** (exit 0) on a local isolated DSH Desktop
  instance (community-host A+ C lane, `.64` plugin tarball packed from this
  tree, fresh test home `<temp>\<isolated-home>`, port <ephemeral>). The
  narrow-viewport matrix ran **30 cells: 30 pass, 0 failure,
  0 `SKIP(host-rail)`** — identical to the earlier `.63`-tarball run, so the
  counts below are unchanged. The 4-key `HOST_RAIL_ALLOWLIST` (264/420 × 960×600 and
  264/420 × 823×514) was not needed this run, so the 150%/175% zoom geometries
  were reachable:
  - **Tier A** — all five surfaces (running/blocked/unread counts, view options,
    profile) × sidebar {264, 420} × viewport {1440×900, 1152×720 (125%),
    823×514 (175%), 1440×480 (short)} = **8 cells**; I1/I2/I3/I7.
  - **Tier B** — blocked + view options × {320, 340, 380} × {1440×900,
    1152×720} and × {264, 420} × {1280×800, 960×600, 1280×400} = **12 cells**,
    with the compact flags (`data-narrow` true at 264/320/340/380 and false at
    420; `data-title-collapsed` true only at 264).
  - **Tier C** — focus return, two-frame stability, exact outer width equal to
    the computed border-box width and internal scrolling × {264, 420} ×
    1440×900, plus a 1440×480 short-viewport sub-cell where view options really
    overflow (content 402 > box 228, `scrollTop` 174 > 0) = **4 cells**.
  - **Tier D** — data-* only × {280, 300, 360} × 1440×900 (280/300
    `data-title-collapsed=true`, 360 false, all three `data-narrow=true`) plus
    the 264 → 420 → 340 → 420 re-expand cell = **4 cells**.
  - **RTL subset** — 264 × 1440×900 with `dir=rtl` (`data-placement` mirrors:
    the profile panel stays `inline-start`, the status panel is `flipped` in LTR
    and `inline-end` in RTL, four corners still hit) = **1 cell**.
  - **Menu cell** — 264 × 800×600 with a >40-character group name: width ≤
    min(360, vw−16), `box-sizing: border-box`, label span + `title` +
    single-line ellipsis, long row label 576 > 88 = **1 cell**.
- **69 screenshots** were written to the test home as
  `narrow-<sidebar>-<vw>x<vh>-<surface>.png` (40 Tier A + 24 Tier B + 2 A12
  scroll + 2 RTL + 1 menu); the `.64` rerun produced the same count. Key names:
  `narrow-264-1440x900-running.png`, `-blocked`, `-unread`, `-view-options`,
  `-profile`, `narrow-420-1440x900-blocked.png`,
  `narrow-264-1152x720-view-options.png`, `narrow-264-823x514-profile.png`,
  `narrow-264-1440x480-unread.png`, `narrow-320-1440x900-blocked.png`,
  `narrow-380-1152x720-view-options.png`, `narrow-264-1280x400-view-options.png`,
  `narrow-264-1440x480-view-options-scroll.png`,
  `narrow-264-1440x900-rtl-profile.png`, `narrow-264-1440x900-rtl-blocked.png`,
  `narrow-264-800x600-menu-long-label.png`.
- `npm run test:ui-browser` — **PASS** (exit 0) on a **second fresh** test home
  (`<temp>\<isolated-home>`, port <ephemeral>, `.64` tarball):
  `bundleEntries:1`, `executedBytes:2570294`, `sourceBytes:2570294`,
  `executedRatio:1`. Reusing the home right after `test:isolated` fails at the
  20-profile limit (Save-as disabled): the fresh-host requirement already
  recorded for `.62`, not a code failure.
- **Launcher note (non-blocking):** `scripts/qa/start-isolated-web.ps1`'s URL
  polling timed out again on the first home. That suite was executed against the
  **same test home** with the isolated web process started manually (`web.json`
  → `DSH_TEST_URL` / `DSH_TEST_HOME`), so the instance, the plugin package and
  the isolation are unchanged; only the launcher path differed. Port 4490 was
  already held by an unrelated local process on this machine, so the manual
  instance used port <ephemeral>; the second fresh home launched through the script
  without a workaround. Recorded as environment evidence, not as a product
  failure.
- `npm run test:locale-pack` — **PASS** (exit 0) on a dedicated fresh isolated
  instance (`.64` tarball + `e2e/fixtures/ja-locale-pack`, home
  `<temp>\<isolated-home>`, port <ephemeral>): `PASS: third-party ja locale
  pack activates Japanese onboarding and dialog copy`.
- `npm run test:all-locales` — **PASS 23/23** (exit 0, same instance): 19
  languages plus aliases, 397 keys, including settings/config; last line
  `PASS: all 23 locale switch cases`.
- `npm run check:coverage` for this tree is **≈94.3% lines /
  86.3% branches / 91.0% functions** (94.29–94.31 / 86.26–86.28 / 90.97 across
  repeated runs; 0.02pp run-to-run variation; 92/80/85 thresholds), `check:release`
  **PASS**, and `npm pack --dry-run` reports **241 files, 3.2 MB unpacked**
  (tested `.64` tarball: 824,070 bytes).
- Not claimed for `.64`: official A+ O was not run (the latest official evidence
  remains `.61`), and the manual spot checks are **not done** — `test:all-locales`
  PASS 23/23 only covers header / new-group dialog / group menu / profile
  popover / switch-preview copy (plus VISUAL ru/hi/ar narrow-sidebar metrics and
  `ar` direction/bounds for those same surfaces). It does **not** open the view
  options popover, so the ru/de/ar view-options check and the 1960×1080 manual
  review remain uncovered, and there is still no Arabic screenshot review. The
  RTL geometry above comes from the injected `dir=rtl` cell.

**`.63` community evidence (partial: `test:isolated` + locale sweeps PASS,
2026-11-12).**
The `.63` tarball (`dsh-session-grove-0.4.0-beta.63.tgz`, built from this tree)
was exercised on a community DSH Desktop Stable 2.0.18 / DSH `0.2.1-rc.2`
isolated host (new test home `<temp>\<isolated-home>`, port <ephemeral>):
`npm run test:isolated` PASS (exit 0), including the first-run additions (entry
hint copy + docs link + retirement on entering, onboarding title / docs-site
link / dismiss and the reload non-reappearance) plus the full existing
regression (onboarding/search/archive filter/drag/dialog/status/head insertion/
collapse/264px/dark/host rail/external SSE/workspace round-trip/rapid revision/
multi-window SSE/CAS/reconnect/profiles/limits/session actions/clipboard/
settings/localized title/diagnostics/switch/destructive confirm; preview
geometry dialog 560×560px, narrow sidebar 252px, body scroll 3659>466px, row
gaps [0,0,0]). A second locale host (`<temp>\<isolated-home>`, port
4421, with `e2e/fixtures/ja-locale-pack`) then passed `npm run test:locale-pack`
(third-party `ja` pack; fixture expectation updated to the shortened
`フリーグループ` onboarding title) and `npm run test:all-locales` **23/23** (19
languages + aliases, 397 keys, including settings/config). `test:ui-browser`
(fresh host) was **not** run for `.63`, so no fresh-host browser PASS is
claimed. Both isolated web processes were stopped; the test homes were left in
`<temp>`.

**`.62` community A+ C evidence: PASS (2026-11-11).** The `.62` tarball
(`dsh-session-grove-0.4.0-beta.62.tgz`, **829,055 bytes**, sha256
`47DFB392…11B34`) was exercised on the community DSH Desktop Stable 2.0.18 /
DSH `0.2.1-rc.2` isolated host: `npm run test:isolated` PASS (exit 0; preview
geometry dialog 560×560px, narrow sidebar 252px, body scroll 3659>466px, row
gaps [0,0,0]); `npm run test:ui-browser` PASS on a **fresh** isolated host
(`bundleEntries:1`, `executedBytes:2538003`, `sourceBytes:2538003`,
`executedRatio:1`); `npm run test:locale-pack` PASS (third-party `ja` pack);
`npm run test:all-locales` PASS **23/23** (19 languages + aliases, 385 keys).
The four commands above are manual local evidence, not CI artifacts, and this
section is the `.62` claim. **The official `.62` A+ O run was not executed**:
the latest official evidence remains `.61` (official DeepSeek Harness 0.2.2.0 /
DSH `0.2.2-rc.1`), and no official `.62` PASS is claimed. Full command output
and the fresh-host constraint are in [TEST-RESULTS.md](TEST-RESULTS.md) and the
`.62` release note.

The `.62` e2e scripts were updated for the new UI contract and
`e2e/isolated.spec.mjs` was executed in the 2026-11-11 run (the session archive
tri-state picks keep the popover open and are closed with Escape; PASS).
`e2e/groups.spec.mjs` remains a historical manual script for the **group**
tri-state segment (6 rows, separate `data-filter` / `data-group-filter`,
`aria-checked`, 30px rows, titled `role=group` sections, keep-open across group
picks, group picks do not change the session filter); it was **not executed** in
this run, so its group-specific assertions are not `.62` A+ evidence.

The last published release, `v0.4.0-beta.61`, was gated by 726/726
unit/contract tests and 39/39 UI runtime cases; the `.60` release used 699/699
and 39/39, and `.59` used 529/529 + 15/15. Those published/dev-batch numbers
are historical and must not be quoted as `.62` evidence.

## Evidence levels

| Code | Meaning |
|---|---|
| `U` | Unit/contract tests: `npm test` (907 tests on the historical `.62` dev tree; 726 at the `.61` dev tree; 699 at the `.60` release; 529 at the `.59` release) |
| `A+ C` | Isolated Playwright, community DSH Desktop 2.0.18 / DSH `0.2.1-rc.2` (`.62`: 2026-11-11 PASS, `.62` tarball 829,055 bytes; `.64`: 2026-11-12 PASS; `.65`: 2026-11-13 PASS, agent debug run at the user's explicit request. S1–S6 lane: evidence tarball 835,756 bytes on two fresh homes, the ui-browser retry reusing its home. S7 lane: code-evidence tarball **842,325 bytes** / sha256 `F868…`, full `test:isolated` PASS on fresh home `160323` (narrow matrix 30 pass, 71 screenshots, new menu case); release lane: final pack **849,797 bytes** / sha256 `1AB22F70…`, `test:isolated` PASS on fresh home `174117` (narrow matrix 30 pass, 71 screenshots) and `test:locale-pack` + `test:all-locales` 23/23 PASS on fresh home `174505` (ports 4494/4495, ja locale pack); separately, the five manual menu checks passed in the user's desktop client on 2026-11-13 — **user desktop acceptance PASS**, profile `desktop`, plugin `0.4.0-beta.65`, `lib/client.js` 662,743 B / sha256 `01F2B5B6…`) |
| `A+ O` | Isolated Playwright on an official DeepSeek Harness desktop host (`.60`: 0.2.1.0 / DSH `0.2.1-rc.5`; `.61`: 0.2.2.0 / DSH `0.2.2-rc.1`; `.62`: **not run**) |
| `LP` | Test-only all-locale pack (`e2e/fixtures/ja-locale-pack`): host catalog injection + active locale switch |
| `H` | Historical/manual evidence in an earlier release note or test-results snapshot; not a current default automation |
| `—` | Not tested |

The default English A+ is `e2e/isolated.spec.mjs`; the language-pack A+ is
`e2e/locale-pack.spec.mjs`, and `e2e/all-locales.spec.mjs` switches through
every packaged dictionary and checks the header + new-group dialog + profile
popover/preview copy and bounds.

## Historical `.62` isolated evidence (2026-11-11)

Artifact: `dsh-session-grove-0.4.0-beta.62.tgz`, **829,055 bytes**, sha256
`47DFB392…11B34` (user-supplied abbreviated digest). Host: community DSH
Desktop Stable 2.0.18 / DSH `0.2.1-rc.2`, isolated instance with temporary
`DSH_HOME`.

- `npm run test:isolated` — **PASS** (exit 0). Suite covers onboarding/search/
  archive filter/drag/dialog/status/head insertion/collapse/264px/dark/host
  rail/external SSE/workspace refresh/rapid revision/multi-window SSE/CAS/
  reconnect/profiles/limits/session actions/clipboard/settings/localized title/
  diagnostics/switch/destructive confirm. Preview geometry: dialog 560×560px,
  narrow sidebar **252px**, body scroll **3659>466px**, row gaps [0,0,0].
- `npm run test:ui-browser` — **PASS** (exit 0) on a **fresh** isolated host:
  `bundleEntries:1`, `executedBytes:2538003`, `sourceBytes:2538003`,
  `executedRatio:1`.
- `npm run test:locale-pack` — **PASS** (exit 0): the third-party `ja` locale
  pack activates Japanese onboarding/dialog copy.
- `npm run test:all-locales` — **PASS 23/23** (exit 0): 19 languages + aliases
  (`en zh zh-Hant zh-TW zh-HK zh-CN ja ko de fr es pt pt-BR it nl pl tr vi th id
  ru hi ar`), settings/config included; VISUAL ru/hi/ar root 252px, header 4px,
  scroll 124/57/96.

**Fresh-host requirement (non-blocking environment constraint):** the first
`test:ui-browser` attempt reused the host immediately after `test:isolated`,
where the profile count had reached the limit of 20 and the Save-as button was
disabled. That is leftover host state, not a code failure; the fresh-host re-run
PASSed and is the recorded evidence. `test:ui-browser` must run on a fresh
isolated host.

**Official A+ O:** not run for `.62`. The latest official evidence is the
2026-11-10 `.61` run (official DeepSeek Harness 0.2.2.0 / DSH `0.2.2-rc.1`),
recorded below as historical; no official `.62` PASS is claimed.

## Historical isolated evidence (through `.61`)

This subsection records runs that predate `.62`; it is not `.62` evidence.

The `.60` profile rows below come from two isolated runs plus user acceptance.
The 2026-11-09 community isolated-host run on the profile candidate bundle
passed `test:isolated` (save-as, preview, undo, rename/archive, dual-window
active/`profile-changed` 409, scoped collapse, limit 20), `test:ui-browser`,
`test:locale-pack` and `test:all-locales` 23/23. The 2026-11-10 official A+ O
run used the official DeepSeek Harness desktop 0.2.1.0 / DSH `0.2.1-rc.5`
isolated host and the `.60` tarball (SHA256
`a27356f899d5b64f5c6134de0480428c4721d7403473f107c56a36b7225c5bc4`):
`test:isolated` passed (exit 0, port <ephemeral>, test home
`<temp>\<isolated-home>`; onboarding/search/drag/dialog/status/
264px/dark/host rail/SSE/CAS/reconnect plus the profile flows) and
`test:ui-browser` passed (exit 0, `executedRatio` 1, `executedBytes` 3091616,
fresh official host, port <ephemeral>, test home
`<temp>\<isolated-home>`). The first ui-browser attempt reused the
A+ home and was blocked by the limit-20 profile state (save-as disabled); it was
re-run on a fresh host, and that fresh-host PASS is the recorded evidence. Both
isolated web processes were stopped; the test homes were left in place.

The `.61` release tree has its own isolated evidence from 2026-11-10 on
a locally installed **community** DSH Desktop host, with the tarball
`dsh-session-grove-0.4.0-beta.61.tgz` built from the current branch:
`test:isolated` PASS on the full suite (new preview geometry measured: dialog
560×560px, narrow sidebar 252px, row gaps [0,0,0]; the body scroll assertion
holds — `scrollHeight` ≫ `clientHeight`, fixture-dependent order ~3.5–3.7k px >
466px, the absolute scroll height floats with the fixture content);
`test:ui-browser` PASS on a separate fresh host (`bundleEntries` 1,
`executedBytes` 2461374 = `sourceBytes` 2461374, `executedRatio` 1);
`test:locale-pack` PASS (third-party `ja` locale pack activates the Japanese
onboarding/dialog); `test:all-locales` PASS 23/23 (19 languages plus variants,
settings/config rows included). Flake note: the first `test:isolated` attempt
aborted early at `keyboard dialog move did not move right`; re-running the whole
suite on the same build PASSed, so it is recorded as a focus/timing flake, not a
refactor regression. The official A+ O host then ran the same `.61` tarball on
2026-11-10 (official DeepSeek Harness isolated host, FileVersion `0.2.2-rc.1` /
ProductVersion `0.2.2.0`): `test:isolated` PASS on the full suite with preview
geometry measured as dialog 560×560px, **narrow sidebar 256px**, row gaps
[0,0,0]; the body scroll assertion holds (`scrollHeight` ≫ `clientHeight`, same
fixture-dependent order), and the official host insets the plugin root
differently from the community host (256 vs 252px) — exactly what the
narrow-layout band assertion accepts by design; `test:ui-browser` PASS on a
separate fresh official host (`bundleEntries` 1, `executedBytes` 3096507 =
`sourceBytes` 3096507, `executedRatio` 1). Final re-verification on HEAD
`8df323c` (2026-11-10): community and official isolated runs both PASS, both
`test:ui-browser` runs report `executedRatio` 1, `test:locale-pack` PASS and
`test:all-locales` PASS 23/23. The `.60` official A+ O rows remain
historical.

The 2026-11-10 `.61` dev run repeated the all-locales / locale-pack sweep
(`test:locale-pack` PASS, `test:all-locales` PASS 23/23, 331 keys); `.60` itself
was not re-swept. `.62` added 54 keys (385 total) and changed the view-options
popover contract, and the 2026-11-11 community run repeated both
(`test:locale-pack` PASS, `test:all-locales` PASS 23/23 on 385 keys), so the
385-key dictionaries are runtime-covered on the community host. The latest
official A+ O sweep is `.61` (the 2026-11-10 official run covered
`test:isolated` + `test:ui-browser`, not the locale sweeps); the `.61`
locale-sweep evidence above is a community host, and `.62` was not re-run on the
official host. Earlier `.22` and `.30` cells remain historical artifacts.

## Environment matrix

| Area | U | A+ C | A+ O | LP | Native manual |
|---|---|---|---|---|---|
| Group CRUD, move, delete, session assignment | PASS | PASS | PASS | — | PASS (maintainer) |
| Group archive: additive `archived` (missing=false), effective inheritance, hidden/all/only + pathOnly, frozen-subtree invariants, host 409 `archive-frozen`, control `group.archive` (409/422 split) | PASS (907-test suite) | not covered by the `.62` isolated run (group flows live in `e2e/groups.spec.mjs`, not executed) | not run (official latest `.61`) | — | pending (manual) |
| Group archive UI: two tri-state segments, `data-path-only`/`data-contains-archived`/`data-structural-locked`, archived-session rename/archive still available, drag/fork disabled, search/status no leakage, invisible-result toast, 19-language copy | PASS (41 UI runtime cases + source/logic tests) | partial (session tri-state + popover keep-open in `test:isolated`; group-segment script not run) | not run (official latest `.61`) | PASS (23 cases, `.62` 385-key run) | partial (4 UI-patch items, user desktop 2026-11-11) |
| Persistence, CAS, conflict/SSE convergence | PASS | PASS | PASS | — | PASS |
| Control API, session actions, doctor | PASS | PASS | PASS | — | PASS |
| English onboarding/settings/menu/dialog copy | PASS | PASS | PASS | — | — |
| English plural/time labels | PASS | PASS | PASS | — | — |
| Third-party language activation (`ja`) | PASS | — | — | PASS (`.62` locale-pack, 2026-11-11; `.65` release lane 2026-11-13) | — |
| All-locale switch: header + new-group dialog + group menu + settings/config + profile popover/preview (19 languages + zh-TW/zh-HK/zh-CN/pt-BR aliases) | PASS | — | — | PASS (23 cases, `.62` 385 keys; `.65` release lane 23/23 on 397 keys, 2026-11-13) | — |
| Arabic RTL smoke: root `dir`, menu/dialog viewport bounds, settings panel direction | PASS | — | — | PASS (23 cases + ru/hi/ar visual notes, `.62`) | PASS (visual review .39) |
| Multiple profiles: create/save-as, switch + diff preview, same-content direct switch, rename/archive, limit 20, default restore | PASS | PASS (2026-11-11, `.62`; `.59` historical) | PASS (2026-11-10, `.60`; historical) | — | — |
| Profile multi-window: SSE active convergence and `profile-changed` 409 | PASS | PASS (2026-11-11, `.62`; earlier historical) | PASS (2026-11-10, historical) | — | — |
| Profile-scoped collapsed state, epoch reset and switch/undo/reset actions | PASS | PASS (2026-11-11, `.62`; earlier historical) | PASS (2026-11-10, historical) | — | — |
| Profile UI: chevron/popover/preview/save-as/manage (39 UI runtime cases in `.60`; 41 in `.62`) | PASS | PASS (2026-11-11, `.62`; `.59` historical) | PASS (2026-11-10, historical) | PASS (23 cases, `.62` 385-key run) | PASS (user desktop 2026-11-10, historical) |
| Profile preview real geometry (SPEC §8.1: width/height caps, body scroll, wrapping, adjacent-row gaps, narrow sidebar) | — (e2e assertions in `e2e/isolated.spec.mjs`; `.61`/`.62` runtime evidence) | PASS (2026-11-11, community isolated host, `.62` tarball; dialog 560×560px, narrow sidebar 252px, body scroll 3659>466px, row gaps [0,0,0]; `.61` 2026-11-10 values were the same 252px/560×560/gaps) | PASS (2026-11-10, official DeepSeek Harness 0.2.2.0 / `0.2.2-rc.1` isolated host, `.61` tarball; dialog 560×560px, narrow sidebar 256px, body `scrollHeight` ≫ `clientHeight` (fixture-dependent), row gaps [0,0,0]) | — | — |
| Profile i18n: 46 `profiles.*` keys × 19 dictionaries | PASS | — | — | PASS (23 cases, `.62` 385-key run) | — |
| Full non-English UI surfaces | PASS (resources only) | — | — | LP header/dialog/group menu/settings + ja onboarding/dialog only | — |

## Language matrix

The latest all-locales runtime sweep is the **2026-12-15 `.68` Official DeepSeek Harness `0.3.0-rc.2` run (633 UI keys × 19 full locales + 3 regional `meta.detail` pointers, 24/24 PASS)** on fresh home `dsh-sg-e2e-20261215-075355` (port 4497, with `e2e/fixtures/ja-locale-pack`): `test:locale-pack` **PASS** and `test:all-locales` **24/24 PASS** (covering all 19 locales + `zh-TW`/`zh-HK`/`zh-MO`/`zh-CN`/`pt-BR`, verifying all 3 Traditional Chinese regional pointers `meta.detail === "docs/readme/README.zh-Hant.md"`, and asserting localized README H1 + H2 rendering in the real browser plugin detail page across all 24 cases; 8 screenshots, 0 `pageErrors`). The language-pack A+ column below retains the historical **2026-11-11 `.62` community run (385 keys, 23/23)** (also re-run on `.65` release lane 2026-11-13 on 397 keys) for historical reference.

| Locale | Packaged | U parity | Runtime A+ | Language-pack A+ (`.62`, 2026-11-11) | Native/manual | Claim |
|---|---|---|---|---|---|---|
| `en` English | yes | PASS | A+ C (`.62`) + A+ O (`.61`, historical) | PASS (header/dialog/group menu, `.62` 385 keys) | PASS | fully exercised |
| `zh` Simplified Chinese | yes | PASS | H (old `TEST-RESULTS` snapshot) | PASS (header/dialog/group menu, `.62` 385 keys) | H | **not a current default A+ assertion** |
| `ja` Japanese | yes | PASS | — | PASS (onboarding/dialog; `.62` all-locale + locale-pack) | — | follows a third-party pack |
| `ko` Korean | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `de` German | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `fr` French | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `es` Spanish | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `pt` Brazilian Portuguese | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `it` Italian | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `nl` Dutch | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `pl` Polish | yes | PASS (one/few/many/other) | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `tr` Turkish | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `vi` Vietnamese | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `th` Thai | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `id` Indonesian | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `ru` Russian | yes | PASS (one/few/many/other) | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `hi` Hindi | yes | PASS (one/other) | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | resources + locale-pack smoke |
| `ar` Arabic | yes | PASS (zero/one/two/few/many/other) | — | PASS (header/dialog/group menu + RTL root, `.62` 385 keys) | PASS (visual review .39) | RTL foundation + plugin surfaces visually accepted 2026-11-05 |
| `zh-Hant` Traditional Chinese | yes | PASS | — | PASS (header/dialog/group menu, `.62` 385 keys) | — | script-aware resolver; locale-pack smoke |

Important distinction:

```text
U parity PASS = the resource has the right keys, placeholders and plural
categories; it does not prove translation quality or visual fit.
LP PASS = the active locale changes and the header + new-group dialog + group
menu + settings + profile popover/preview render that dictionary; full drag
surfaces are still not part of this smoke.
```

## Locale aliases

All ids are trimmed, lowercased and `_` is treated as `-`. Script/region
candidates are tried before the base language (see `zh-Hant` rows).
`Intl.PluralRules` still receives the original normalized id, so regional
plural rules are used for plural selection.

| Input family | Selected dictionary | Notes |
|---|---|---|
| `en`, `en-US`, `en-GB`, `en_US` | `en` | fallback language |
| `zh`, `zh-CN`, `zh-Hans`, `zh-SG` | `zh` | Simplified Chinese |
| `zh-Hant`, `zh-TW`, `zh-HK`, `zh-MO`, `zh-Hant-TW` | `zh-Hant` | Traditional Chinese; script/region fallback |
| `ja`, `ja-JP`, `ja_JP` | `ja` | |
| `ko`, `ko-KR` | `ko` | |
| `de`, `de-DE`, `de-AT` | `de` | |
| `fr`, `fr-FR`, `fr-CA` | `fr` | |
| `es`, `es-ES`, `es-419`, `es-MX` | `es` | |
| `pt`, `pt-BR`, `pt-PT` | `pt` | packaged resource is Brazilian Portuguese |
| `it`, `it-IT` | `it` | |
| `nl`, `nl-NL` | `nl` | |
| `pl`, `pl-PL` | `pl` | one/few/many/other |
| `tr`, `tr-TR` | `tr` | |
| `ru`, `ru-RU` | `ru` | one/few/many/other |
| `hi`, `hi-IN` | `hi` | one/other |
| `vi`, `vi-VN` | `vi` | |
| `th`, `th-TH` | `th` | |
| `id`, `id-ID` | `id` | |
| unknown, empty, malformed | `en` | no exception/throw |

## Surface matrix

A+ C / LP cells in this table include the 2026-11-11 `.62` community run; A+ O
cells remain historical through `.61` (no official `.62` run).

| Surface | Current evidence | Notes |
| Onboarding card | U + `.62` community A+ C + English A+ O (historical) + ja LP (`.62`) | ja LP checks title/dismiss |
| Settings/config form | U + `.62` community A+ C + all-locale settings smoke (`.62`, 23 cases) | all 23 cases check title/hint/controlApi/skill-repair copy |
| Group menu / session menu | U + `.62` community A+ C (`test:isolated` menu/dialog paths) + English A+ O (historical) + `.62` U for archive lock items | `.62` archive-locked menu items are covered by logic/UI runtime tests and the 23-case LP group-menu copy, not by a dedicated archive A+ |
| Row menu scroll stability (S7) | U (`tests/client/menu-scroll.test.js` + `ui-layout` source assertions) + `.65` community A+ C e2e (`test:isolated`: a probe scroll outside `.dsg-root` keeps the menu, a `.dsg-tree` scroll closes it) + **user desktop manual acceptance 2026-11-13 PASS** (profile `desktop`, plugin `0.4.0-beta.65`, `lib/client.js` 662,743 B / `01F2B5B6…`) | the real conversation-pane scroller is **not** targeted by the e2e probe; the five manual checks (conversation scroll keeps the menu, stability during streaming, tree scroll closes, outside/Escape closes, menu action works) **passed in the user's desktop client on 2026-11-13**, the direct validation of the real right-hand pane. The e2e remains an agent-run probe |
| View options: session + group tri-state segments | U + 41-case UI runtime + `.62` community A+ C (`test:isolated`: session tri-state picks keep the popover open, Escape closes) + updated `e2e/groups.spec.mjs` (group segment, not executed) | two labelled `role=group` segments, 6 rows, keep-open behavior; the group-segment script remains unrun |
| Group archive row/header/drag surfaces | U + UI runtime (`data-archived`/`data-path-only`/`data-contains-archived`/`data-structural-locked`) + `.62` LP (group-menu/archive copy) | group-archive A+ flows live in `e2e/groups.spec.mjs`, which was not executed; dimming/pathOnly/disabled-`+` visual review still pending |
| Profile chevron / popover / switch preview / save-as / manage | U + UI runtime (39 cases in `.60`; 41 cases in `.62`) + community A+ C (2026-11-11, `.62`) + `.61` community A+ C (2026-11-10, historical) + official A+ O (2026-11-10, `.60`) + official A+ O (2026-11-10, `.61`) + LP (23 cases, `.62` 385 keys) | 46 keys × 19 dictionaries; the all-locales run checks chevron, popover and preview bounds; official A+ O ran the profile save-as/preview/undo/rename/archive/limit flows in `test:isolated` (both `.60` and `.61`); the `.61` community/official runs and the 2026-11-11 `.62` community run covered the same profile flows plus the preview real-geometry assertions. The `profiles.preview.archiveChanged` key added in `.62` has U parity only |
| Dialog titles/body | U + `.62` community A+ C + English A+ O (historical) + ja LP (new-group title, `.62`) | |
| Status labels and subagent count | U (including pl one/few/many/other) + `.62` community A+ C (status buttons) | UI uses one key + `{n}` |
| Drag labels | U + `.62` community A+ C (drag auto-expand/group edges) + English A+ O (historical) | |
| Search/empty/flat fallback | U + `.62` community A+ C (search) + English A+ O (historical) | |
| Plural objects | U parity for all 19 locales | translations are not native-reviewed |
| Long strings / narrow sidebar | `.62` community A+ C (264px, English) | ru/hi/ar 264px-min sidebar (252px content) screenshots: no root overflow; at 264/280/300px the header title is hidden as a whole (`data-title-collapsed`, `.64`), the wrapper's `title` and the chevron's `aria-label` stay readable, and the full title returns from 320px |
| RTL | Root `dir`, menu/dialog bounds, settings direction | fine geometry/drag mirroring still not exhaustively audited |

## Not verified

- **`.68` truthful remaining gap (`test:organize-lifecycle`)**: on 2026-12-15, `0.4.0-beta.68` completed user desktop acceptance on both Official DeepSeek Harness `0.3.0-rc.2` and `DSH NEXT 2.0.28-next`, plus agent-run isolated E2E on Official `0.3.0-rc.2` (`test:isolated` 30/0/0, `test:ui-browser`, `test:locale-pack`, `test:all-locales` 24/24 including `zh-MO` & plugin detail `meta.detail` README H1+H2) and `DSH NEXT 2.0.28-next` (`test:ui-browser`). Only the 6-minute synthetic loopback Chromium `test:organize-lifecycle` suite was **not** re-run on `.68` (latest recorded run: **47/47 PASS** on `2e5e870`, 2026-12-14).
- **Historical `.67` note**: `.67` official-host A+ O and user desktop acceptance below reflect the earlier November 17–19 snapshot (prior to `.67`'s 2026-12-14 `DSH NEXT 2.0.27-next` user desktop acceptance and `.68`'s 2026-12-15 dual-host `0.3.0-rc.2` / `2.0.28-next` acceptance).
- **A full `.67` organizer locale sweep is unverified.** The November 19
  community locale-pack PASS and all-locales PASS 23/23 cover ordinary plugin
  surfaces with organize off. The separate synthetic organizer browser test
  samples Arabic RTL, not every organizer locale or a native desktop.
- **`.66` has release-lane real-runtime evidence; no fresh user desktop
  acceptance after Step 14.** The two fresh-home lanes above (`test:isolated`;
  `test:locale-pack` + `test:all-locales`) are agent debug runs at the user's
  explicit request, not user runs. The 2026-11-15 user desktop acceptance
  covers `.66` behavior; the post-acceptance Step 14 delta is dead code,
  comments, docs and the rebuilt artifact only. `test:ui-browser` was **not**
  rerun for `.66`, and no official A+ O run is claimed (the latest official
  evidence remains `.61`).
- **The group-archive-specific A+ script was not executed.** `e2e/groups.spec.mjs`
  (two group tri-state segments, keep-open across group picks, hidden/`only`/
  `pathOnly`, archived-session rename/archive, drag/fork disabled, search/status
  no-leak, focus/toast) is not part of the four commands run on 2026-11-11.
  `test:isolated` covers the session archive tri-state and the general
  archive-filter/drag/status/search paths, so the group-specific A+ flows have
  U + UI runtime + LP coverage only. This is the one `.62` A+ gap; run
  `e2e/groups.spec.mjs` manually on a fresh host to close it.
- **`.62` official A+ O was not run.** Community A+ C (2026-11-11) passed all
  four commands; the latest official evidence remains the 2026-11-10 `.61` run
  (official 0.2.2.0 / DSH `0.2.2-rc.1`). No official `.62` claim is made.
- **`test:ui-browser` requires a fresh isolated host.** The first `.62` attempt
  reused the host right after `test:isolated`, where the profile count had
  reached the limit of 20 and Save-as was disabled; that is leftover host
  state, not a code failure. The fresh-host re-run PASSed (`executedRatio` 1).
  This is a non-blocking environment constraint, not a product defect.
- The 385-key dictionaries have structural parity and the 2026-11-11 community
  all-locale runtime sweep (23/23); no official-host `.62` locale sweep exists.
- Profile flows in `.62` have community A+ C (2026-11-11); official A+ O is
  historical `.60`/`.61`. The official A+ O `.60` run is not a full all-locales
  / locale-pack re-run: `.60` itself was not re-swept and the `.62` official
  host was not exercised.
- The profile two-window active/`profile-changed` path has community A+ C
  (`.62`) and official A+ O (`.60`/`.61`, one context, two pages); a
  cross-desktop or cross-process multi-window run is still not recorded.
- The default-language full A+ path is English; Japanese has a separate
  onboarding/dialog fixture. The `.67` November 19 community locale sweep
  passed 23 language/alias cases for ordinary UI surfaces, not full-surface
  A+ in every locale. The `.62` table above remains historical evidence.
- No native/client visual pass beyond ru/hi/ar narrow-sidebar screenshots; the
  `.62` archived-group dimming and disabled-`+` effective opacity (~.28) still
  need a real-desktop visual check (the 2026-11-11 user desktop acceptance
  covered only the four UI-patch items).
- No translation-quality review beyond structural parity.
- Arabic RTL has root direction, menu/dialog bounds and settings direction,
  but no exhaustive drag/resize geometry or every-icon visual mirror audit; the
  `.62` archive badge/lock word order has not been visually reviewed in RTL.

## Required evidence before claiming a new language

1. `U`: key/placeholders/plural categories/non-empty values pass for every
   resource.
2. Add aliases and a base-language resolution test.
3. Run at least an English A+ regression (no global regression).
4. Add the language to `e2e/all-locales.spec.mjs`; assert header + new-group
   dialog copy, the profile popover/preview copy and bounds, and, for RTL, the
   plugin root `dir`. Full settings/menu copy
   still needs its own fixture.
5. For RTL languages, add `dir` propagation, core logical/physical overrides,
   and a visual regression before claiming full support.
