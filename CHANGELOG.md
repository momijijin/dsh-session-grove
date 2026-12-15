# Changelog

## 0.4.0-beta.68 (host onion hardening, bundled 19-locale i18n, Phase 2 hardening & 19-locale READMEs, 2026-12-15)

- **Release status**: release-ready batch on `feature/fix-68-host-i18n-refactor` (latest local release boundary: `v0.4.0-beta.67`, 2026-12-14; latest remote published release: `v0.4.0-beta.66`, 2026-11-16 on GitHub Release + npm `latest`).
- **Official DeepSeek Harness `0.3.0-rc.2` / `DSH NEXT 2.0.28-next` compatibility & onion adapter hardening**: aligned `peerDependencies["@deepseek-ai/dsh-home-paths"]` to `">=0.2.1-rc.2 <0.4.0"` in `package.json` and `package-lock.json` (zero compatibility warnings on `dsh plugin --profile desktop add` against both `@deepseek-ai/dsh-desktop 0.3.0-rc.2` and `dsh-desktop-next 2.0.28-next`); removed the extraneous `connection !== undefined` check from `dsh-0.3` `matchesFence` and synchronized `dsh-capabilities.js` `requestFenceAvailable`; purified `dsh-0.3.js` projection/state reads (removing 0.2 `snapshot`/`stateOf` fallbacks) and shared `readColdStatWith`; enforced same-generation `fence`/`routeAuth` selection in `dsh-selector.js` with neutral fail-closed diagnostics; exported `serviceOf` and `HOST_DOCTOR_SERVICES` from `src/adapters/dsh-capabilities.js` and extracted shared `src/host/session-control.js` for `session-routes.js` and `tool.js`.
- **Runtime robustness, storage safety & cohesion restoration (H1–H2)**: hardened `file-lock.js` (≤250ms 0-byte lock grace window + Windows `EPERM`/`EACCES` retry); implemented copy-first `.bak` recovery with `skipBackup: true` (`store.js`, `profile-registry.js`) and lock-free `store.load()` fast path inside `enqueue()`; added `POST /commit` active-profile fence, shared 2 MiB serialized log capping (`/debug`, `/diagnostics`, `/perf`), `bootToken`-encoded 0-byte claim filename & startup-only corrupt recovery quarantine (`organize-run-recovery.js`, `organize-run-coordinator.js`, standalone `inspectOrganizeRecoveryHealth`), 256-entry `run.attempts` cap, $O(N)$ stack-based `extractFirstJsonObject`, and prototype-key guards (`model.js`, `organize-plan.js`, `control.js`); aligned `organize-lock.js` degraded mode, `optimistic.js` 409 doc adoption + SSE relative URL / initial-open dedup (`change-stream.js`, `plugin.js`), `client-locale-port.js` unload `onDetach`, bounded `plugin-workspace-chrome.js` width retries, and `workspace-toggle.js` late-mounted `ResizeObserver` + RTL positioning; eliminated the 82-key `sharedCtx` and circular getters between `organize-run.js` (2,747L), `organize-draft-sync.js` (229L), and `organize-apply-guard.js` (190L), deduplicated `useLocaleRevision` and `src/shared/doc-utils.js` (`cloneDoc`/`normalizeColorHex`), and surfaced bounded warnings on critical subscriber `catch` blocks.
- **Performance overhaul, minified single-file 19-locale bundle & Smart Organize virtualization (H3–H4)**: cached `localeCandidates`, `dictionaryFor`, `Intl.PluralRules`, and `Intl.DateTimeFormat`; eliminated $O(N^2)$/$O(G^3)$ scans in `buildRenderTree`, `buildSearchIndex` (+ lazy `SearchBox`), `findArchiveViolation`, and `pendingDisplayItems`; wrapped `GroupNode` in `React.memo`, skipped closed-idle `organize-run.js` `publish()`, and parallelized host `coldStatOf` (`concurrency = 16`); enabled `minify: true` + CSS compaction in `scripts/build-client.mjs` (retaining all 19 dictionaries synchronously with zero `require.async` and `// PLUGIN_VERSION` stamp), cutting `lib/client.js` from 2,015,470 B to **1,502,405 B** (**-25.46%**); virtualized Smart Organize candidate trees and preview item lists (`> 80` rows via `src/core/virtual-list.js`) and replaced per-row $N \times G$ `<option>` rendering with an on-demand target picker.
- **UX ergonomics, sidebar overlay, narrow viewport & RTL polish (H4–H5)**: pinned Smart Organize `estimating`/`ConfirmingBody` in `.dsg-organize-dock` above the footer; made preview Merge safe (excluding self + explicit confirm button), retained dimmed unchecked group cards with accurate `summary.newGroups`, cleaned up `unchanged` rows, added filter counts/empty notices and narrow `@container` preview layout, added filtered candidate deselect/empty-search/refresh labels, human `entryState()` copy, and header active-run status dot; moved sidebar hover actions to `position: absolute; inset-inline-end: 6px` overlays, hid `.dsg-workspace-badge` at rest, capped `data-depth >= 4` indent, hardened narrow header wrap, restored `move-group` root destination, added `rename-session` placeholder/`dialog.nameRequired` + `input.select()`, `Toast` `data-kind`, `GroupListPicker` `paddingInlineStart`/keyboard/double-click, Hex `Enter`, `SearchBox` modal `Escape` guard & `Enter` first-match, `SkillRepairCard` button order/RTL Tooltip/`saveFailed`, RTL `.dsg-profile-preview-arrow` mirroring, and missing `.dsg-search-hidden*`/`.dsg-profile-item-icon`/`.dsg-organize-reason` CSS.
- **19-locale READMEs, DSH `meta.detail`, test-debt cleanup & E2E upgrades (H6–H7 + `f260d4a`)**: added 17 native localized READMEs under `docs/readme/README.<lang>.md` (packaged via `package.json.files`) alongside updated root `README.md` & `README.zh.md`; wired `meta.{title, description, detail}` in all 19 `locale/*.json` (**633 UI keys × 19**, `meta` stripped at client runtime via `stripMeta`) plus 3 Traditional Chinese regional pointers (`locale/zh-{TW,HK,MO}.json` → `docs/readme/README.zh-Hant.md`) validated by `tests/docs/consistency.test.js`; removed all 35 JS source `readFileSync` source-regex locks from `tests/client/ui-layout.test.js` (1,822L → 460L, 10 CSS/contract tests) with rendered assertions migrated to `tests/ui/ui-runtime.spec.mjs` (**111/111**); losslessly split `tests/client/organize-dialog.test.js` (8,060L, 336 tests) into `organize-test-helpers.js` + 5 domain suites (**336/336 PASS**); added `tests/core/performance-regression.test.js` ($N = 1,500$); upgraded E2E/QA scripts (`f260d4a`) to align Tier D `280px`/`300px` narrow-header assertions, expand `all-locales` to 24 cases (`zh-MO` + real-browser plugin detail `meta.detail` localized README H1+H2 assertion), adapt `locale-pack` overlay dismissal for Official `0.3.0-rc.2` Japanese modal (`続ける`), and auto-detect `DSH NEXT` in `scripts/qa/start-isolated-web.ps1 -HostRoot`.
- **Verification (2026-12-15)**:
  - **Local automated gates**: `check:style` (**328 files**), `check:core` (**231/231**), `npm test` / `check:coverage` (**2270/2270**, **94.87% lines / 90.14% branches / 90.09% functions**), `check:ui` (**111/111**), `build` & `check:lib` (`6a88d8dc9699`, minified single-file `lib/client.js` **1,502,405 B** UTF-8 / SHA-256 `BBC72E918FC9E244DA228020AD77B240565295DA449E1A3E65BED208F5C8AF16`, zero `require.async`, 0 `lib/client.locale-*.js`), `node --check lib/client.js`, `check:release` (**27/27** paths), `tests/docs/consistency.test.js` (22 locale files + 19 READMEs), `check-bundled-audit.mjs` (`react-dom`, threshold `high`), `npm pack --dry-run` (**299 files**, **1.4 MB** / **5.2 MB** unpacked), and `git diff --check` all PASS.
  - **User real desktop acceptance (2026-12-15, PASS)**: persistent tarball `dsh-session-grove-0.4.0-beta.68.tgz` (`1,415,800` B / 299 files, SHA-256 `9A8C417FFE435EC523057E1DE2C776A18D0A55A29EB55670615461E326840518`, packed from `c4c4991`; packaged `lib/client.js` byte-identical to HEAD) installed into shared `desktop` profile and accepted by the user on both **Official DeepSeek Harness `0.3.0-rc.2`** (`@deepseek-ai/dsh-desktop 0.3.0-rc.2`, Node `24.22.3`, pnpm `11.28.5`) and **`DSH NEXT 2.0.28-next`** (`dsh-desktop-next 2.0.28-next`, `@deepseek-ai/dsh 0.3.0-rc.2`).
  - **Isolated Playwright E2E & all-locales gates (2026-12-15, agent run at user's explicit request, same `.68` tarball `9A8C417F…` + `f260d4a`)**: Official `0.3.0-rc.2` Lane A (`port 4496`) `test:isolated` (fresh home `dsh-sg-e2e-20261215-073719`, narrow matrix **30/0/0**, 71 screenshots, preview geometry `560×560` / narrow sidebar `248px` / body scroll `3659>466px` / `[0,0,0]`, `ORGANIZE_GEOMETRY` PASS) and `test:ui-browser` (fresh home `dsh-sg-e2e-20261215-074031`, `executedBytes=sourceBytes=5174589`, `pageErrors=[]`) PASS; Official `0.3.0-rc.2` Lane B (`port 4497`, `-LocalePack e2e/fixtures/ja-locale-pack`, fresh home `dsh-sg-e2e-20261215-075355`) `test:locale-pack` PASS and `test:all-locales` **24/24 PASS** (all 19 locales + `zh-TW`/`zh-HK`/`zh-MO`/`zh-CN`/`pt-BR` + 3 regional `meta.detail` pointers + real-browser plugin detail README H1+H2, 8 screenshots, 0 `pageErrors`); `DSH NEXT 2.0.28-next` Lane C (`port 4498`, fresh home `dsh-sg-e2e-20261215-074950`) `test:ui-browser` PASS (`executedBytes=sourceBytes=5175096`, `pageErrors=[]`). `test:organize-lifecycle` (47/47) was not re-run on `.68` and remains the historical `2e5e870` record.

## 0.4.0-beta.67 (auto-organize + DSH 0.3 adapter, 2026-12-14)

- **Release status**: `v0.4.0-beta.67` (2026-12-14, smart-organize + `dsh-0.3` adapter release, following `v0.4.0-beta.66` on 2026-11-16 and `v0.4.0-beta.65` on 2026-11-13).
- **DSH 0.3 adapter & dual-generation support (`engines.dsh: >=0.2.0-rc.2 <0.4.0`)**: added `src/adapters/dsh-0.3.js` alongside `src/adapters/dsh-0.2.js` under the onion adapter architecture so `dsh-0.2` hosts remain untouched while `DSH NEXT 2.0.27-next` (`@deepseek-ai/dsh 0.3.0-rc.1`) is supported natively.
- **Model-output-aware sizing & generic hierarchy preservation**: added `src/core/organize-limits.js` to bound per-batch candidates and scale timeouts from the selected model's output metadata; `promptGroups` now carries generic topology hints (`depth`, `childCount`, `sessionCount`) and Deep summaries extract an objective `stage` to keep existing parent/child hierarchies intact instead of spawning duplicate sibling groups.
- **Configurable multi-way concurrency (`1..8`, default `3`)**: added parallel worker scheduling across Quick batches, Deep summaries, Deep cluster batches, and estimates, exposed on Page 1 alongside max sessions per request.
- **Grouped-session reorganize & cascading tri-state workbench**: added `includeGrouped` candidate selection with `src/core/organize-tree.js` cascading tri-state checkboxes (archived subtrees remain frozen), optional `sourceGroupId` for keep-in-place no-ops preserving source group containers, zero-jump inline estimate confirmation, a wide `920×700` dual-pane workbench, explicit Stop & Reconfigure actions, source-group badges, and a collapsed keep-in-place preview section.
- **UI polish, live `inFlight` progress & full 19-locale alignment (`623 keys`)**: fixed select-chevron vertical flex stretch and narrow-container overlap, added live `inFlight` progress tracking with Quick/Deep sub-stage micro-pipeline and tail-wait guidance, and aligned all 19 `locale/*.json` dictionaries and 17 lazy locale chunks (`lib/client.locale-*.js`) to 623 keys.
- **Release-prep verification (`1445a86`, 2026-12-14)**: `2249/2249` unit/contract tests (`95.67%` lines / `90.17%` branches / `91.79%` functions), `96/96` UI runtime checks, `check:style`, `check:lib`, `check:release`, and `check-bundled-audit.mjs` PASS; plus user desktop acceptance on `DSH NEXT 2.0.27-next` (`0.3.0-rc.1`) covering live 103/187-session concurrent Deep organize, Apply, grouped cascading workbench, and non-`zh`/`en` locale switching.
- **Smart organize** opens with a dedicated first-use disclosure. Search by title or workspace to select sessions, review the estimate, then explicitly confirm either Quick or Deep mode. Progress shows sessions and batches with distinct units.
- **Drafts and Apply** keep structured proposals and confirmed edits in local host storage. Later closes the dialog after saving. Reopening and host restart recover completed previews without calling the model again. If a discard response is lost, the dialog offers a manual retry once the host confirms the same preview version. Users can restore skipped choices and see the session and reason for each Apply omission.
- **Apply and Undo** use a single guarded host CAS and a run-specific receipt. A browser that can verify its original snapshot can offer strict Undo. Starting another estimate preserves the previous Undo while its revision remains current. Apply results that cannot be verified remain read-only.
- **Host LLM boundary and send scope**: model calls go only through the host `ctx.llm` (`prepareCall` → `stream`); the plugin reads no provider key and opens no HTTP connection of its own. Quick mode sends the group tree, candidate `id`/`title`/`cwd`/`updatedAt` and the logic; deep mode additionally sends the first human message (live: folded, **≤600 characters**; cold: the stored **≤50-character** preview) plus short start/end turn summaries. Full session logs are never read or sent. The client never receives the first message or summary text — only `sessionId/title/updatedAt/current/running/target/confidence`.
- **Additive contract**: `GroupDoc` stays `DOC_VERSION` 1; `/load` and `/commit` keep their existing request/response shapes; the host persists structured drafts and minimal application receipts. Requests, conversation excerpts and model summaries stay in memory. The edit lock is browser-local and Undo uses a snapshot held by the current page. `docs/CONTRACTS.md` is untouched (frozen).
- **DSH 0.2.2 compatibility (static)**: the `dsh-0.2` adapter records `tested: 0.2.2-rc.1` and capability detection now covers the 0.2.2 services used by organize (`llm`, `sessionQuery`, `sessionProjectionCache`, `sessionProjections`, `agents`, `workspaceRegistry.archivedSessionIds`, `sessions.get`) plus the client `slots.inject` requirement; the 0.2.2 `ctx.slots` service is provided by `@deepseek-ai/dsh-client-ui-renderer`, so the client manifest lists it alongside the pure `dsh-client-ui-slots` core. This is the static audit; the dated community Desktop 0.14.0 isolated runs below and in the test matrix are separate evidence, not official-host A+ O or user desktop acceptance.
- **Background execution** uses a confirmed background-v2 admission ticket. The ticket lasts 15 minutes. A completed preview stays available until application succeeds or the user confirms discard. An unfinished model run reports interruption after host restart. The retired paid plan route returns a refresh response. Organizer status and explicit stops remain available when the setting is off.
- **Per-request model budget**: the selected host model and effort remain fixed; its native metadata and host token meter govern estimates, actual dispatch and retry. A native default is not a hard limit and heuristic estimates are not billed usage. Skinny contexts split full requests or shorten the current summary payload, without dropping candidates or rewriting conversation history.
- **Live menu refresh**: the profile popover subscribes to the organize controller, so enabling organize in settings and opening the menu refreshes the disabled row in place; switching to workspace and back is no longer required. This is a client state-subscription fix, not a host compatibility claim. If the settings save finishes before the host applies its patched config, the open menu performs two bounded re-probes rather than a background poll.
- **Grouping-logic picker**: the empty preset now reads “Auto (no preset)” instead of repeating the field label, and the select uses an inset chevron with end padding so the arrow no longer sits on the border.
- **Failure detail**: the failed organize page shows the stable error code (and reason when present) below the generic sentence; the same detail is emitted as an `organize.error` diagnostics trace and a structured console warning.
- **Payload bound**: `updatedAtById` now carries only eligible sessions and is capped at 48 KiB, so a large catalog no longer trips the host's 64 KiB organize body limit (`payload-too-large`); omitted timestamps use the host's deterministic fallback. A 3,000-session regression test covers the request-size helper.
- **Staged organize UI**: short status polls show host scan/model/validation/preview progress, counts, connection state and reported usage separately from the estimate. The editable preview remains separate from the read-only output tab, and the concurrent window can observe without holding the edit lock.
- **Failure stage and elapsed time.** The stage bar marks the failure, and the detail line and log retain the stable code and host reason when available. Run elapsed time starts at host acceptance, continues across reload, and stops at the host's reported failure time. Estimate elapsed time uses the browser's estimate start. Organizer polling pauses when the window loses focus and resumes when it regains focus.
- **Durable organize run log & graceful teardown flush**: each LLM phase and capability request appends one bounded metadata line to `storages/dsh-session-grove.organize.ndjson` (run id, phase, attempt, finish, elapsed ms, usage, retry/repair decisions, structural parse shape on `format`, and R3 `403 organize-disabled` capability checks); prompt text, session titles and reply text are never written. The file is capped at 2 MiB and is separate from opt-in drag diagnostics. During graceful plugin/host unload, `organize-routes.js` calls `drainOrganizeLog` (bounded 2 s timeout, fail-safe) after `lifecycle.dispose()` settles so queued writes — including `dispose` `io` records — flush cleanly while preserving `lifecycle.dispose()`'s resolved value or rejection.
- **Bundled `react-dom` audit gate**: `lib/client.js` bundles only `react-dom` (`19.2.8` `createPortal` production entry, ~6.5 KB; MIT notice in `THIRD-PARTY-NOTICES.txt`) while keeping `react` external/host-provided and keeping `react-dom` in `devDependencies`. Added `scripts/qa/check-bundled-audit.mjs` (wired into CI on `ubuntu-24.04` and into the release workflow) to audit bundled client packages (`react-dom`, threshold `high`, fail-closed) without failing on unrelated dev-only tools, and documented the React 19 peer coupling in `docs/ARCHITECTURE.md` and `docs/COMPATIBILITY.md`.
- **Format recovery**: before spending a repair call, a reply wrapped in prose is reduced to its first balanced JSON object and parsed directly; the picker chevron is a centered SVG in a wrapper instead of a background gradient, so its position is stable across font sizes and RTL.
- **Truncation fix**: the quick/cluster output cap is raised from 2048 to 8192 tokens. A `max-tokens` finish now surfaces as `truncated` instead of the misleading parse copy, and the run log records the attempt's finish, usage and truncation flag. The observed 31.2 s / 6144-output-token failure was two capped completions, not malformed prose.
- **Quick batching**: quick plans above 16 candidates now use batches of at most 16, with at most two concurrent LLM calls, then a deterministic merge of groups/assignments. The estimate reports the batch count and the run log records `phase: quick-batch` plus each batch's candidate count. No candidate is silently dropped.
- **Cancel and target clarity**: the cancel confirmation now has a real title, body, "keep organizing" and "cancel organize" actions instead of two identical cancel buttons. Existing-group target options use full hierarchical paths (`Parent / Child`), and unique names/paths returned by the model resolve to the existing group id instead of becoming spurious `invalid-target` rows.
- **Deep mode is the default**: new runs start in deep mode; each candidate's first message, head and tail excerpts are summarized one at a time (concurrency 1), then the summaries are clustered. Quick mode remains available for title-only runs.
- **Per-run model selection**: smart organize lists the host's routable models and model-specific reasoning efforts before estimation. The selected route is rechecked before generation and applies only to this organize run, never to the chat or global defaults. Explicit selections are never silently replaced or lowered.
- **Profile count wording**: the profile menu now reads “custom groups” and “grouped sessions” instead of the ambiguous “groups · sessions” pair; all 19 dictionaries carry the clarified wording.
- **Profile menu width**: the switcher popover now scales from 220 to 400px (viewport-capped), so four-digit group and session counts fit on one line in Chinese and English instead of ellipsizing.
- **Stabilization verification (2026-12-14, code HEAD `2e5e870`)**: code-evidence tarball **1,339,824 bytes**, **282 files**, SHA-256 `40DDE3D45FBFE57911962756BD3248F4F3C75D28635077EE51596C2810A73D08` (docs synced after packaging). Local gates PASS: `check:style` (292 files), `npm test` **2181/2181**, `check:ui` **96/96**, `check:coverage` **94.56% lines / 89.61% branches / 91.40% functions** (`src/host/routes.js` restored to `91.36 / 85.91 / 100.00` and `src/host/organize-run-host.js` `90.82 / 78.05 / 93.75` by isolating query-string dynamic-reload tests in child processes), `check:lib` (`835c3ffef355`, `lib/client.js` 1,056,815 B), `check:release` (26/26 paths), `check-bundled-audit.mjs` (`react-dom`, threshold `high`), `npm pack --dry-run` (282 files). Loopback Chromium `test:organize-lifecycle` **47/47 PASS** (509.3 s total, long case **322.991 s**, 47 serial summaries + 3 cluster batches `[16, 16, 15]`, 50 synthetic calls / 600 synthetic tokens, **0 real provider calls**). Official DeepSeek Harness 0.2.2.0 (agent runs in disposable homes, not user desktop acceptance): `test:isolated` **PASS** (narrow matrix **30/30**, organizer `320×180` → `288×153` at `(24, 19)`, `stubbedGET: true`, `organizerPosts: 0`) and `test:ui-browser` **PASS** (`executedRatio: 1`, 3,597,560 B). Community Desktop was not installed on this machine during this run, and on official 0.2.2.0 `test:locale-pack` / `test:all-locales` were blocked by the initial welcome overlay (`_mask_14mp3_18` / `"Get started"`); `lib/client*.js` (`835c3ffef355`) and `locale/*.json` (**596 keys × 19**) are unchanged from the 2026-11-28 `05:31` build that passed community 23/23 locale switches, and a fresh locale runtime sweep remains required before any release tag. See [TEST-MATRIX.md](docs/TEST-MATRIX.md#organizer-teardown-audit--coverage-stabilization-evidence-2026-12-14).
- **T6 lifecycle evidence (2026-11-19)**: the isolated Chromium harness measured 317.472 s wall-clock for the synthetic 47+1 run, then exercised lost ACK and identical replay, restart interruption, late usage after cancel, split small-window input, Arabic RTL and manual Apply/Undo. No live model or desktop acceptance. Same-pack installed-host A+ and locale results, including the initial stale-assertion failure, are separated in [TEST-MATRIX.md](docs/TEST-MATRIX.md#background-organize-lifecycle-t6--2026-11-19).
- **Historical tests and gates (final Step 5 gate sequence, including the style/test/release rerun after the docs writeback, 2026-11-17)**: `npm test` **1419/1419 PASS** (0 fail, 0 skip); coverage **95.74% lines / 87.03% branches / 92.54% functions** (the batch's coverage-gate logs read 95.73–95.74 / 87.03–87.05 / 92.54; 92/80/85 thresholds); `check:ui` **53/53 PASS** across **32** client modules; **493 keys × 19 dictionaries**; `DOC_VERSION` stays 1; `check:style` PASS (265 files); `check:lib` PASS; `npm run build` reproduces the on-disk `lib/client.js` byte-for-byte; `node --check lib/client.js` PASS; `check:release` PASS (four version sources, this section's release note, `.67` bundle stamp, 25/25 packaged paths); `npm pack --dry-run` 268 files. The route tests cover the five paths and assert the absence of `/organize/signal`.
- **e2e (agent debug runs at the user's explicit authorization, 2026-11-17 — not user runs)**: code-evidence package `dsh-session-grove-0.4.0-beta.67.tgz`, **1,089,345 bytes**, sha256 `AF73ABCD4315384755B5E1771F9CA21C8C4A14CBB754B70BA4C798042D39DF22`, 268 files, packed to `%TEMP%\dsg-org-67\`; its `lib/client.js` (824,426 B, sha256 `F86A6623809373D25C6CE680F91F6E44E8A32CCC2A5EC4DD68B7341A7E5BD2AF`) matches the tree. `test:isolated` **PASS** (exit 0) on fresh home `<temp>\dsh-sg-e2e-20261117-121037`, port 4420: narrow matrix **30 pass / 0 skip / 0 failure**, **71 screenshots**, preview geometry 560×560 / 252 / 3659>466 / [0,0,0]. `test:ui-browser` **PASS** (exit 0) on a second fresh home `<temp>\dsh-sg-e2e-20261117-121917`, port 4421: `executedBytes 2,732,313 = sourceBytes`, `pageErrors []`, no screenshots. Neither command needed a retry; logs are under `%TEMP%\dsg-org-67\`.
- **Community Desktop 0.14.0 / DSH 0.2.2-rc.1 isolated A+ (agent debug runs, 2026-11-17; not official A+ O or user desktop acceptance)**: code-evidence package `dsh-session-grove-0.4.0-beta.67.tgz` (**1,095,110 bytes**, sha256 `41B825513689E4B1F38B0107E61FBF9DCDE06B643BF58F368B316D2E2ABEAA2C`, 268 files; packaged `lib/client.js` **827,325 bytes**, sha256 `C433ED00120DD5C78DCD7CB336B3C7E4F877187F50ECB5B39F4FDF2ADBC85D10`). The fresh host was `dsh-desktop 0.14.0` / `@deepseek-ai/dsh 0.2.2-rc.1` / Cordis 4.1.0, started through the new `app.asar` CLI fallback; `test:isolated` **PASS** on fresh home `<temp>\dsh-sg-e2e-20261117-154142` (port 4431): narrow matrix **30 pass / 0 skip / 0 failure**, **71 screenshots**, preview geometry 560×560 / narrow sidebar 256 / body scroll 3659>466 / row gaps [0,0,0]; `test:ui-browser` **PASS** on fresh home `<temp>\dsh-sg-e2e-20261117-154430` (port 4432): bundle ratio 1 (3,378,425 bytes), `pageErrors []`. The 0.14.0 host inset is **8px** (community 2.0.18 is 12px); the e2e measures it and accepts the 300px Tier D title in the documented 42–50px hysteresis band. Both isolated web processes were stopped; expected `403 organize-disabled` probe responses are not page errors.

## 0.4.0-beta.66 (sidebar performance batch, 2026-11-13)

- **Current codebase version**: this is the `.66` sidebar performance batch; `.65` (2026-11-13) was the last published release when this section was written, and `.66` itself was published on 2026-11-16 (GitHub Release plus npm `latest`).
- **Observation layer shipped off**: the client probe and the host `/dsh-session-grove/perf` route stay in the code, but `PERF_MEASURE_BUILD = false` in `src/shared/constants.js`, so the release build records nothing. Capturing is a local **two-end** opt-in: client `localStorage['dsh-session-grove.perf'] = '1'` (or `globalThis.__DSG_PERF__ = true`) and reload **and** the plugin's `perf` configuration key (otherwise the route answers 403 and the client keeps the records queued). `localStorage['dsh-session-grove.perf'] = '0'` still force-disables capture and wins over both opt-ins.
- **Probe contents**: gesture rows (width resize, scroll, session/group drag, dialog move/resize), 15 s window rows and final rows; long-animation-frame attribution (four LoAF samples plus up to 20 raw entries per record, at most three scripts each, `sourceURL` reduced to its base file name) with the `longtask` fallback; rows carry counters, durations, sizes, component names and the version only and are appended to `<storages>/dsh-session-grove.perf.ndjson`. With capture off every call early-returns after one cached boolean check.
- **Sidebar — P2 CSS variable**: the width sheet is static and references `var(--dsg-sidebar-col)`; a drag frame writes only the inline custom property instead of rewriting the sheet (`width:styleWrite` 0, `width:cssVar` = applied frames), and the ungrouped section defers its layout measurement during the gesture.
- **Sidebar — chrome measurement suspended**: the chrome effect no longer reads layout during a width drag; it keeps `data-narrow` live from the preview width (with a `Number.isFinite` guard) and measures once after release, with the pending frame/dirty state reset on cleanup.
- **Sidebar — drag line decoupled**: the width handle moves itself through `transform: translate3d(...)` in the pointer's rAF (no React render per frame), the preview updates only the live width controller, the commit writes the final width unconditionally, and an adaptive backpressure interval (`max(32 ms, 1.5 × EMA)`) paces the host reflow; `width:pointerLagMs` records the pointer-to-frame lag.
- **Dialogs**: the nested scroll body and icon grid/list fill a positioned dialog in height and width (real menus and unpositioned dialogs unchanged); dialog moves and scrollbar updates are coalesced into one commit per frame, with `pointerup` and the mount/thumb path staying synchronous.
- **Drag targets A/A2**: Step 10 first coalesced drop-target commits and cached the group-name map per drag; Step 11-A replaced the frame commit with a 70 ms candidate hold (drop/dragend/dragleave flush synchronously); Step 12-A2 added the speed gate — a 100 ms window below 0.5 px/ms or a pause above 100 ms commits immediately, a slow pending hold is upgraded from the last 40 ms, and a missing pointer falls back to the fixed hold. Drag starts reset the speed window and the dragover dedupe state. **Coalescing semantics**: the Step 10 work has no intended behavior change (coalesced within one frame) — final dialog position/size, scrollbar thumb, drop target and drop result are unchanged.
- **Closeout hardening**: the chrome gate skips a non-finite live width and keeps the post-drag pass owed; the pending frame is cleared after it runs and on cleanup; both drag starts reset `resetSamples()` and the pointer dedupe; `onPlaceholderDrop` documents why it does not flush (it acts on the render-time placeholder); `drag-frame.test.js` adds the 0.55 px/ms 3–9 ms-step sweep, the `resetSamples` cross-drag case and a wiring lock for both drag starts, and `ui-layout.test.js` locks `chrome:stateChange` and the hardened gate. The release build force-disables capture, and the perf tests opt in explicitly (the default-off case fails again if the constant is flipped back to `true`).
- **Tests and verification**: `npm test` **1171/1171 PASS**; `check:coverage` **PASS 95.00–95.01% lines / 86.89–86.92% branches / 91.97% functions** (92/80/85); `check:ui` **45/45 PASS**; `check:release` **PASS**; `check:style`, `check:lib`, `node --check lib/client.js` and `npm run build` **PASS**. `uiModules` stays 28, the 21-key `createHostIntegration` surface is intact, `DOC_VERSION` stays 1, and the 397 keys in 19 dictionaries are untouched. No new real-runtime evidence is claimed for `.66`; `npm pack` produces the local `.66` candidate whose path, size and sha256 are recorded in the batch ledger (not in the packaged docs, which cannot carry their own tarball hash).

## 0.4.0-beta.65 (timing fix and architecture cleanup, 2026-11-13)

Published as `v0.4.0-beta.65` (2026-11-13; GitHub Release assets: `.tgz` + `SHA256SUMS`). The previous published release is `v0.4.0-beta.64` (2026-11-12). No public API, control-protocol, storage-format, locale resource, test id, CSS or ARIA contract changed; the only behavior change is the S7 menu scroll-close bug fix. `DOC_VERSION` stays 1, the 21-key `createHostIntegration` surface is intact, and the 397 keys in 19 dictionaries are untouched.

### Fix

- Dialog keyboard timing: the isolated suite could fail at `keyboard dialog move did not move right` when an arrow key arrived before the dialog geometry had stored a rect, or after a duplicate 10ms seed timer stole the focus the test had just placed. The duplicate timer is removed and the single deferred focus now goes through `shouldFocusDialogTarget` (skip only when focus is already on a dialog descendant).
- Added a measured-rect fallback (`dialogRectFromElement` / `resolveDialogRect`, wired through `currentDialogRect()`) so keyboard move/resize and gesture start work before the geometry effect lands; the fallback is not persisted, and non-finite or non-positive rects are rejected.
- e2e hardening: the dialog waits for `data-positioned="true"` before the keyboard section, and a `focusAndSettle` helper focuses the titlebar/resizer, settles 150ms, retries once, asserts `document.activeElement` and reports the active test id on failure (no silent retry loop).
- Row-menu scroll stability: a group/session menu no longer closes when the conversation pane — or any scroller that is not an ancestor of the menu's source row — scrolls. The scroll-to-close listener moved from `plugin-host` into `MenuPopover`; it caches `menuSourceRow(menu)` once and closes only when `target.contains(row)` (or the row is still missing/detached after one re-query, the target is page-level, or the window resizes). The listener exists only while the menu is open (`{ capture: true, passive: true }`); the unrelated-scroll path reads no layout, performs no `querySelectorAll` and dispatches nothing, and each scroll costs at most one `target.closest('.dsg-menu, .dsg-dialog')` ancestor check plus one `menuSourceRow` re-query when the cached row is missing/detached, so streaming auto-scroll cannot re-render the view. `plugin-host` keeps resize closing only (`closeMenuOnResize`). The real conversation-pane scroller was **not** targeted by e2e; the five manual menu checks passed in the user's desktop client on 2026-11-13 (user desktop acceptance: profile `desktop`, plugin `0.4.0-beta.65`, `lib/client.js` 662,743 B / sha256 `01F2B5B6…`), and that manual PASS is the direct validation of the real right-hand pane.

### Refactor

- `src/client/plugin-host.js` split into the 312-line mount shell at the split commit (309 lines after S7 removed the document scroll listener) and the new 682-line `src/client/plugin-host-commands.js` (command layer, one-way shell → commands dependency, no DSH imports in commands; the 21-key return surface is unchanged).
- `src/client/dialog-host.js` split into the 710-line modal shell and the new 315-line `src/client/dialog-bodies.js` (group/session dialog bodies plus `DIALOG_KEYS` / `DESTINATION_REASON_KEYS`).
- Host deduplication: only the duplicated helper primitives moved into `src/host/atomic-write.js` (69 lines: the retry loop and retryable codes, `pathExists`, best-effort directory fsync, quarantine timestamp, temporary-path builder) and only the cross-process `.lock` acquisition, stale-lock recovery and token-checked release moved into `src/host/file-lock.js` (149 lines; the `store-busy` error code is fixed there and only the busy message is injected by the caller). The temp → fsync → `.bak` → rename → directory-fsync write sequence and the in-process `enqueue` promise tail stay in each of `src/host/store.js` and `src/host/profile-registry.js`; behavior is unchanged.
- Client deduplication: one `sessionContainer` tree lookup in `src/core/tree.js` (imported by `src/client/actions.js` and `src/client/plugin-host-commands.js`), one registry classifier driving both the registry and `src/host/storage-health.js`, and direct `MAX_PROFILES` use instead of the removed `DEFAULT_PROFILE_LIMIT` alias.

### Tests

- Unit/contract **1031/1031 PASS** (938 at `.64`, +93; the S7 delta is +4: `tests/client/menu-scroll.test.js` plus the `ui-layout` source assertions): new `tests/client/plugin-host-commands.test.js` (68 cases), `tests/host/atomic-write.test.js`, `tests/host/file-lock.test.js`, the dialog-geometry fallback cases, the classifier comparison and the import-cycle guard.
- UI runtime **45/45 PASS** (was 44; the new case covers the four `shouldFocusDialogTarget` branches), 19 components across 28 client modules. Coverage **PASS 94.84% lines / 86.92% branches / 91.46% functions** (92/80/85; batch range 94.68–94.85 / 86.79–86.94 / 91.44–91.55, final gate round 94.84/86.92/91.46).
- Architecture guards: import graph 116 source modules / 335 adjacency edges / **0 cycles** (the detector was exercised with a synthetic cycle during development, not committed as a fixture); `createHostCommands` 17 documented keys; `uiModules` 28.

### Verification

- `check:style` **PASS** (228 files); `npm test` **1031/1031 PASS**; `npm run build` **PASS** (`lib/client.js` 662,743 bytes on disk after the S7 rebuild, plus 17 lazy locale chunks 497,865 bytes, version stamp `.65`); `check:lib` **PASS**; `node --check lib/client.js` **PASS**; `check:coverage` **PASS** (94.84/86.92/91.46); `check:ui` **PASS** 45/45; `check:release` **PASS** (four version sources agree, `.65` release note present, bundle stamp, 25/25 packaged paths); `npm pack --dry-run` **PASS** (**246 files**; the S1–S6 evidence package, the S7 code-evidence package and the HEAD docs-current repack are recorded separately below).
- The S1–S6 evidence tarball `dsh-session-grove-0.4.0-beta.65.tgz` is **835,756 bytes**, sha256 `AE0DE4AC115B0E39FD9ADBFDDA89A0BFCB211DAF9D5E116972226331F190B766`, packed to the system temporary directory `%TEMP%\dsh-grove-pack\` (not in the repository) from the `a60f616` tree — the last commit before the fresh-host evidence docs. Its `lib/client.js` was byte-for-byte identical to the then-HEAD and carries the `.65` stamp, but the package predates the S7 menu fix (its `lib/client.js` is 662,098 bytes, not the rebuilt 662,743), so it is **historical S1–S6 evidence** only. The S7 code-evidence tarball is `dsh-session-grove-0.4.0-beta.65.tgz`, **842,325 bytes**, sha256 `F8680868A88B119DBC0158C81CD2D818AE9AF8DABDEFD06972CEFA548001D2F7`, packed to `%TEMP%\dsh-grove-pack-s7\` from the `a24a414` tree (rebuilt `lib/client.js` 662,743 bytes, sha256 `01F2B5B6…`). The repository HEAD docs are current; repacking HEAD yields a separate **docs-current** tarball with only the docs changed, recorded in `AGENTS.md` (not packaged) and the batch ledger.
- **Fresh-host evidence (agent debug run at the user's explicit request, 2026-11-13; S1–S6 lane):** `test:isolated` **PASS** (exit 0) on fresh home `<temp>\dsh-sg-e2e-20261113-024652`; the **narrow matrix** ran **30 pass / 0 skip / 0 failure** (the narrow-matrix count, not the whole suite) with **71 screenshots**; preview dialog 560×560, narrow sidebar 252, body scroll 3659>466, row gaps [0,0,0]; the previously failing dialog-keyboard section passes. The ui-browser lane used the S1–S6 lane's second fresh home `<temp>\dsh-sg-e2e-20261113-025209` (created 02:52; the 02:57 retry reused it — **one clean failure plus one same-home retry**, not a home swap; the S1–S6 lane used two fresh homes, and S7 has a third fresh home, `160323`): `test:ui-browser` **PASS on the second attempt** (exit 0) with `bundleEntries 1`, `executedBytes 2,572,166 = sourceBytes`, `executedRatio 1`, `pageErrors []`. The first attempt's log contains only a 12s `session-groups-view` visibility timeout and **no failure screenshot was retained**; the "Get started" dialog mounting after the script's 3.5s overlay probe and covering the view is an **inference** from that timeout plus `e2e/ui-runtime.spec.mjs:74-82`, not a direct observation, and points to a test-script timing race, not a plugin failure. The retry log has no explicit PASS line; PASS is established by exit 0, the `UI_RUNTIME {...}` line, the absence of a FAIL line, and `ui-runtime-coverage.json` (`pageErrors: []`). Hardening `dismissOverlays` is left to a later batch. This e2e evidence is not user desktop acceptance. After the S7 rebuild, the full `test:isolated` run against the S7 code-evidence tarball (F868…) on fresh home `<temp>\dsh-sg-e2e-20261113-160323` (port 4493) is **PASS** (exit 0, narrow matrix 30 pass / 0 skip / 0 failure, 71 screenshots, new menu case passes; host still community 2.0.18 / DSH `0.2.1-rc.2`); the five manual menu checks **passed in the user's desktop client on 2026-11-13** (user desktop acceptance: profile `desktop`, plugin `0.4.0-beta.65`, `lib/client.js` 662,743 B / sha256 `01F2B5B6…`); the e2e above remains an agent debug run, not a user run. No locale sweep ran on the S1–S6 lane (397 keys / 19 dictionaries unchanged); the separate release lane below did run both locale commands. No official A+ O claim: the latest official evidence stays `.61`.
- **Release host-test lane (2026-11-13, final pack):** the release evidence tarball is `dsh-session-grove-0.4.0-beta.65.tgz`, **849,797 bytes**, sha256 `1AB22F709F708DB70FF3E0564C6FE44C9D39DD09C25EAFF1AF915BEB1DD94D3C`, packed from the `ef33b20` tree (246 files). `test:isolated` **PASS** (exit 0) on fresh home `<temp>\dsh-sg-e2e-20261113-174117` (port 4494): narrow matrix **30 pass / 0 skip / 0 failure**, **71 screenshots** (69 cells + 2 baseline), preview geometry dialog 560×560 / narrow sidebar 252 / body scroll 3659>466 / row gaps [0,0,0]. `test:locale-pack` **PASS** (`PASS: third-party ja locale pack activates Japanese onboarding and dialog copy`) and `test:all-locales` **PASS 23/23** (last line `PASS: all 23 locale switch cases`) on a second fresh home `<temp>\dsh-sg-e2e-20261113-174505` (port 4495) with `e2e/fixtures/ja-locale-pack`. Both hosts were **agent-run** (`agent debug run at the user's explicit request`), not user-run; the five manual menu checks were separately confirmed by the user's desktop acceptance on 2026-11-13 (PASS). Both isolated web processes were stopped. The desktop client itself was not upgraded: the host matrix stays community DSH Desktop 2.0.18 / DSH `0.2.1-rc.2`, and the latest official evidence remains `.61`.

## 0.4.0-beta.64 (floating panels, 2026-11-12)

Published as `v0.4.0-beta.64` (2026-11-12; GitHub Release assets: `.tgz` + `SHA256SUMS`). The previous published release is `0.4.0-beta.63` (2026-11-12).

### Feature

- Added one viewport placement policy for every floating surface: `src/core/popover-position.js` resolves a popover rect from a **border-box** size (feeding a measured panel back in never grows it by its own padding), a logical inline edge mirrored in RTL, flip → clamp as the last resort, and a height cap from the space actually left below or above the anchor; non-finite/empty viewports fall back to the 8px inset instead of producing NaN coordinates.
- Added `src/client/floating-panel.js` (`useFloatingPanel`): two-pass measurement inside one layout effect (design constants, then the real `offsetWidth`/`offsetHeight`), a 1px convergent write that skips the DOM when nothing moved, relayout on `window.resize` plus a `ResizeObserver` on the trigger, and `maxHeightCap` so a content-sized panel is never capped at zero height.
- Migrated the three status popovers, the view-options popover and the configuration popover to `position: fixed` placement through that controller (design widths 248 / 360-cap / 300-cap; `inline-end` for status and view options, `inline-start` for profiles). CSS keeps only the border box and the viewport min/max fallbacks; the physical `left`/`right` anchors and the RTL override are gone.
- Menus: `menuBoxLimits` caps the menu box at `min(360px, 100vw - 16px)` and at the space left below its anchor; `.dsg-menu` is `border-box`, menu item text is wrapped in `.dsg-menu-item-label` (single-line ellipsis) and every row carries `title`. The x/y shift clamp keeps its original implementation and return shape (only the box math is delegated).
- Compact header is measurement-driven: `data-narrow` follows the measured `.dsg-root` width with a 377/385 hysteresis (the first frame estimates it as `appliedWidth - 12`); `data-title-collapsed` measures the always-laid-out `.dsg-header-title` (42/50 hysteresis) and hides the whole label below 42px of usable width instead of ellipsizing it.
- Added the additive `data-placement`, `data-width`, `data-title-collapsed` and `data-fallback="clip"` attributes; all five header triggers (three status buttons, view options, profile chevron) now return focus to the button when their popover closes.
- Added an I2 self-check: once per open the controller hit-tests the four inset panel corners; if a host `transform`/`filter` re-contains the fixed box it folds the panel into the nearest clipping ancestor and records `data-fallback="clip"` (absent on the normal path).
- Drag label: the floating drag label is clamped to the viewport before it is written (8px inset, `translate(12px, 10px)` compensated), caps at `min(280px, 100vw - 44px)` and ellipsizes in one line.
- Accessibility/copy: long labels keep their full copy in `title` (menu rows, running group/item, view option, profile row) and the header title keeps its wrapper `title` while the label is hidden, so truncation never removes information from hover or assistive technology.

### Fix

- `resolvePopoverRect` judged the "below" side by the capped height, so a legitimately short panel (for example a 75px empty state) could be misread as having no room below; the decision now uses the viewport space left below the anchor.
- A missing design height used to reach the resolver as `max-height: 0`, which made every content-sized panel zero-high; `maxHeightCap` now fills the padded viewport in that case.
- The profile popover focused its trigger synchronously on the capture phase, so the browser's default focus handling immediately overwrote it (`activeElement` fell back to `body`); focus return now runs in an effect after close and covers Escape, outside pointerdown and option picks.
- The A12 overflow assertion was unreachable at 1440×900 because all panels fit there; a 1440×480 sub-cell now forces the view-options panel to overflow and scrolls it for real.

### Verification

- Unit/contract **938/938 PASS** (914 at the `.63` tree; +24 across the resolver, the floating-controller pure functions, the menu box limits and the new ui-layout contract assertions). UI runtime **44/44 PASS** (1 module-load + 43 component tests, 19 components across 26 client modules; was 42/25).
- `check:style` **PASS**; `npm run build` **PASS** — `lib/client.js` was rebuilt from source by the build (the last commit is test-only, so the bundle is unchanged), and `check:lib` **PASS** after the last source change.
- `check:coverage` **PASS** — **≈94.3% lines / 86.3% branches / 91.0% functions** (94.29–94.31 / 86.26–86.28 / 90.97 across repeated runs; 0.02pp run-to-run variation) against the 92/80/85 thresholds; `check:release` **PASS** (four version sources agree, the `v0.4.0-beta.64` release note exists, the bundle carries `PLUGIN_VERSION = "0.4.0-beta.64"`, every `package.json.files` path exists); `npm pack --dry-run` — **241 files, 3.2 MB unpacked** (the tested `.64` tarball is 824,070 bytes / 824.1 kB). Shipped bundle: `lib/client.js` **660,226 B** plus 17 locale chunks totalling **497,865 B**.
- Community isolated evidence (2026-11-12, `dsh-session-grove-0.4.0-beta.64.tgz`, **824,070 bytes**, packed from this tree): `test:isolated` **PASS** (exit 0) on a **fresh** test home (`<temp>\<isolated-home>`) with the new narrow matrix — **30 cells, 30 pass, 0 failure, 0 `SKIP(host-rail)`** (Tier A 8 / B 12 / C 4 / D 4, RTL 1, menu 1) and **69 screenshots**; `test:ui-browser` **PASS** (exit 0) on a **second fresh** test home (`<temp>\<isolated-home>`, port <ephemeral>): `bundleEntries:1`, `executedBytes:2570294`, `sourceBytes:2570294`, `executedRatio:1`. Reusing the home right after `test:isolated` hits the 20-profile limit, hence the second fresh host (documented requirement, not a code failure).
- Launcher note: `scripts/qa/start-isolated-web.ps1`'s URL polling timed out again on the first home; that same test home was served by a manually started isolated web process, so the instance and the plugin under test are unchanged. Port 4490 was already held by an unrelated local process, so the manual instance used port <ephemeral>; the second fresh home launched through the script without a workaround.
- No locale resource changed (**397 keys × 19 dictionaries** unchanged). The two manual locale gates were run for this batch anyway on a dedicated fresh isolated instance (`.64` tarball + `e2e/fixtures/ja-locale-pack`, `<temp>\<isolated-home>`, port <ephemeral>): `test:locale-pack` **PASS** (`PASS: third-party ja locale pack activates Japanese onboarding and dialog copy`) and `test:all-locales` **PASS 23/23** (19 languages + aliases; last line `PASS: all 23 locale switch cases`).

## 0.4.0-beta.63 (first-run guide + docs site, 2026-11-12)

Released as `v0.4.0-beta.63` on 2026-11-12. The previous published release is `0.4.0-beta.62` (2026-11-11; GitHub Release assets: `.tgz` + `SHA256SUMS`, two assets).

### First-run funnel

- Added a one-time entry hint on the workspace-header toggle: a dot badge plus a small anchored coach mark (plain DOM, like the toggle itself) that explains the non-destructive layer before the user has opened the groups view. Dismissal persists under the new key `dsh-session-grove.entry.v1`; entering the view through the toggle or the hint's primary action also retires it. The bubble anchors to the plugin's own fixed button (never host DOM), clamps to the viewport and positions in RTL.
- The one-time onboarding card is now action-first: one sentence about the layer, then **new group**, **documentation** and **dismiss**. The long-form reference stays on the documentation site; the package bundles no onboarding prose beyond the localized one-liners.
- The card is the genuine empty state: a truly empty tree renders it in place of the plain empty state; with data present it stays a compact note at the top. Archive-filter empty states keep their own copy and actions.

### Documentation site entries

- All three in-app entries link `https://momijijin.github.io/dsh-session-grove-docs-site/`: the entry-hint bubble gains a "documentation" link, the onboarding card's guide link points at the site, and the bundle-level settings page starts with a documentation card (`DocsCard`, a plain anchor, no host primitives) above the five switches.
- The new `DOCS_SITE_URL` constant replaces the per-locale README base; the runtime `locale` getter is no longer needed for docs selection.
- README.md / README.zh.md were reduced to a landing page (what the plugin is, install, quick start, feature summary, data/configuration summary, limitations, development, links); the long-form usage material now lives on the documentation site, and `docs/INDEX.md` splits "user documentation" (site) from "maintainer documentation" (repo). Release notes and small commit-level records stay in the repo for GitHub readers.
- The QQ-group QR asset was removed from this repository (the asset lives in the documentation-site repo instead); `package.json.files`, both READMEs and the package no longer reference it.

### In-place hints

- View options: one muted line under the two archive tri-states explains that filters only change what is shown and that archiving a group locks its structure without archiving its sessions.
- Status popovers: one line notes that running / waiting / unread are exclusive and exclude background jobs.
- Session menu: the fork row carries a `title` describing the fork point and child placement; a locked row keeps its disabled reason instead.
- Group menu: the archive row carries a `title` describing the structure lock and that sessions stay open; locked rows keep their own reason.

### i18n and data

- 385 → 397 keys in all 19 dictionaries: 12 new keys (`entry.title/body/primary/dismiss`, `onboarding.docs`, `archive.hint`, `group.archiveHint`, `status.hint`, `session.forkHint`, `docs.title/body/open`), a shorter `onboarding.title`/`onboarding.body`, and `onboarding.docs` repointed at the documentation site. Structural parity remains enforced by `npm test`.
- No document schema change: `DOC_VERSION` stays 1, no new fields, no migration. The only new persisted value is the browser-local entry-hint key.

### Verification

- Unit/contract **914/914 PASS**; UI runtime **42/42 PASS** (1 module-load + 41 component tests, 19 components across 25 client modules); `check:style` **PASS**; build **PASS** (`lib/client.js` 642,180 bytes on disk — the build log's 634,341 is its character count — plus 17 lazy locale chunks 497,865 bytes, version stamp `0.4.0-beta.63`); `check:lib` **PASS**; `node --check lib/client.js` **PASS**; coverage **PASS 95.20% lines / 86.02% branches / 91.31% functions** (gates 92/80/85); `check:release` **PASS** (packaged paths 25/25); `npm pack --dry-run` **PASS** (**238 files**, package **797.7 kB**, unpacked **3.1 MB**).
- Community isolated evidence (2026-11-12, community DSH Desktop Stable 2.0.18 / DSH `0.2.1-rc.2`): `test:isolated` **PASS** (exit 0; port <ephemeral>, new test home, `.63` tarball; entry-hint / onboarding docs-site assertions plus the full existing regression); `test:locale-pack` **PASS** (third-party `ja` pack; fixture expectation updated to the shortened `フリーグループ` onboarding title); `test:all-locales` **PASS 23/23** (19 languages + aliases, 397 keys, including settings/config). `test:ui-browser` (fresh host) was **not** run for `.63`.
- User desktop acceptance **PASS** on 2026-11-12 (real desktop host, `.63` local install); the checklist is recorded in [docs/TEST-RESULTS.md](docs/TEST-RESULTS.md).

## 0.4.0-beta.62 (group archive, 2026-11-11)

Unreleased `dev` batch. The latest published release is `0.4.0-beta.61` (2026-11-10; GitHub Release assets: `.tgz` + `SHA256SUMS`, two assets).

### Feature

- Added an additive `Group.archived` flag (`DOC_VERSION` stays 1, no migration): only `archived === true` counts, missing reads as `false`, `validateDoc` rejects non-boolean values with `group-archived-type:<id>`, and the host persists an explicit boolean. A group is effectively archived when it or any ancestor is archived; `archivedBy` reports the nearest archived ancestor and is never persisted.
- Added a second, independent archive tri-state for groups (`hidden | all | only`, stored under `dsh-session-grove.archive.groups.v1`). The session tri-state is unchanged. `only` renders effective-archived groups (`full`) plus header-only `pathOnly` ancestors that lead to them; `pathOnly` rows expose no own sessions and the ungrouped section is hidden. `hidden` prunes archived subtrees while keeping live ancestors; `all` renders everything.
- An archived group's recursive subtree is structurally frozen: title/icon/color/colorHex, parent, sibling order, `sessionIds` order and direct child order cannot change, and archived groups or groups containing archived descendants cannot be moved/deleted. The archive switch itself is always legal and never cascades. Sessions inside an archived container can still be opened (when not archived themselves), renamed, toggled archived and have their ID copied, but cannot be dragged, reordered, moved to another group or forked.
- The freeze invariant is a strict before-state check shared by the mutators, the control batch and the host: an archived-before group may only change its own `archived` flag, so `unarchive + edit` needs two commits while `archive + edit` is allowed. Comparisons are normalized (`color`/`colorHex`/icon/`archived === true`) so host normalization cannot cause false positives.
- Host commit guard: `store.commit` inherits a missing inbound `archived` by group id from the current document (old clients cannot silently unarchive a group), validates, then applies the before-state invariant. A violation returns `kind: 'archive-frozen'` without writing or bumping the revision; HTTP maps it to 409 `{ ok:false, code:'archive-frozen', reason:<op code>, groupId, field }`. `save()` on a new profile and backup restore remain explicit exceptions.
- Control protocol: new independent `group.archive { groupId, archived }` operation (`group.update` still only changes icon/color/colorHex); `state.groups[]` now exposes `archived`, `effectiveArchived` and `archivedBy` (not the view-only `pathOnly`). Archive-state conflicts return 409 while schema/type/unknown-field errors stay 422; batches apply in order and are re-checked against the original document (`operationIndex: -1` on a terminal violation); a same-value `group.archive` is `no-change`.
- UI: the view-options popover now has two labelled tri-state segments (sessions and groups), keeps the popover open across picks, and mirrors both values on the header button (`data-filter` / `data-group-filter`). Added `data-archived` (effective), `data-path-only`, `data-contains-archived` and session-row `data-structural-locked`; archived groups dim once at the outermost level (nested groups/session rows reset opacity, `pathOnly` stays undimmed). Archive dialogs/toasts, invisible-result actions, disabled menu items with reasons, empty states, search hidden-match actions, focus fallback and `archive-frozen` optimistic-error mapping are wired.
- If the group filter hides a legal result (new root group, pathOnly child, move, archive/unarchive), the operation is still allowed and returns an explicit toast/action to switch to all groups instead of silently changing the filter.
- UI polish: the archive-group confirmation dialog gained a default-off "Don't ask again" checkbox (storage key `dsh-session-grove.archive.confirm-skip.v1`). Checking it and completing the archive skips only the confirmation for later group archives; the strict commit, guards, success toast and focus handling are unchanged. Cancel/failure never persists the choice, and "Restore default display" (reset layout) resets it. The reset-layout row now uses a compact circular reset glyph (candidate B) instead of the refresh/X-like icon, and the group archived lock / contains-archived badges use 16px glyphs aligned with the row action eye icon.
- No session archive cascade: archiving a group never calls `archiveSession`, never rewrites session archive state, never stops running sessions and never deletes files.
- i18n: 54 new keys in all 19 dictionaries (331 → 385), including the second tri-state, archive dialogs/menus/drag reasons/toasts/empty states, the archive confirm opt-out and two plural `search.hidden*` keys. `archive.label` remains packaged but is no longer referenced (retained to keep the 385-key parity count).
- CSS: `.62` dim token reused for archived groups with a single-composite rule, `pathOnly`/structural-lock styling, two-segment popover sections and archive badge/lock affordances.

### Assets

- Replaced the QQ group QR asset: `assets/qrcode-qq-group.jpg` is a real 480×855 JPEG (40,272 bytes, sha256 `A08F494F63D869389C1B70C31EEEBBF4426CC413E4587CCC4F6CF0083B8D003A`), replacing `assets/qrcode_1794236242994.jpg` (a 1284×2286 PNG misnamed `.jpg`, 611,364 bytes). Actual net reduction: **571,092 bytes** (−93.4%).
- `package.json` `files` and both READMEs now reference `assets/qrcode-qq-group.jpg`; the old file was deleted through the recycle bin under the user's authorization (worktree `D assets/qrcode_1794236242994.jpg`), so the old path is no longer packaged and no manifest, README or code references it.
- The asset swap itself changes no code, API or storage format.

### Verification

- Unit/contract: **907/907 PASS** (0 failed, 0 skipped; `.61` dev tree was 726, `.60` release 699).
- UI runtime: **41/41 PASS** (1 module-load + 40 component tests, 18 components across 24 client modules; `.61` had 39).
- Locale: **385 keys × 19 dictionaries** (13 CLDR plural objects); structural parity plus the 385-key runtime sweeps below.
- `npm run check:style` PASS; `npm run build` PASS (`lib/client.js` 627,655 bytes on disk — the build log's 620,092 is its character count — plus 17 lazy locale chunks 483,462 bytes); `npm run check:lib` PASS; `node --check lib/client.js` PASS; `npm run check:coverage` PASS (**94.58% lines / 86.66% branches / 91.36% functions**, gates 92/80/85; same-batch runs varied within 94.53–94.58 / 86.58–86.66 / 91.22–91.36); `npm run check:release` PASS; `npm pack --dry-run` PASS (**237 files**, package **829.1 kB**, unpacked **3.1 MB**; the merged batch is larger than the QR-only 704,553 estimate because it adds feature source, the ADR and this note).
- User desktop acceptance 2026-11-11 PASS on a local desktop host: group-archive confirmation checkbox, "Restore default display" including clearing the persisted skip choice, the compact circular reset glyph and the 16px archived/contains-archived badges. Scoped to these four UI-patch items; it is not an A+ run and does not cover the group-archive visual check.
- Community A+ C 2026-11-11 PASS on the `.62` tarball (**829,055 bytes**, sha256 `47DFB392…11B34`) on an isolated community host (community DSH Desktop Stable 2.0.18 / DSH `0.2.1-rc.2`): `test:isolated` PASS (exit 0; preview geometry dialog 560×560px, narrow sidebar 252px, body scroll 3659>466px, row gaps [0,0,0]), `test:ui-browser` PASS on a fresh host (`bundleEntries` 1, `executedBytes` 2538003 = `sourceBytes` 2538003, `executedRatio` 1), `test:locale-pack` PASS (third-party `ja` pack) and `test:all-locales` PASS 23/23 (19 languages + aliases, 385 keys; VISUAL ru/hi/ar root 252px, header 4px, scroll 124/57/96). `test:ui-browser` requires a **fresh** isolated host: the first attempt reused the host right after `test:isolated`, hit the 20-profile limit and disabled Save-as (environment state, not a code failure); the fresh-host re-run is the recorded evidence.
- Official A+ O was **not re-run for `.62`**: the latest official evidence remains `.61` (official 0.2.2.0 / DSH `0.2.2-rc.1`, 2026-11-10). The four commands above are community-host evidence, and `e2e/groups.spec.mjs` (group tri-state) was not executed; no official `.62` or group-archive A+ claim is made.

## 0.4.0-beta.61 (refactor, 2026-11-10)

### Module split

- Client plugin split into a composition root plus controllers: `plugin.js` keeps adapter creation, bridge/SSE wiring and mount ordering; document reads/commits moved to `plugin-document.js`, the profile domain to `plugin-profiles.js`, and slot/host actions/dialog orchestration/mount wiring to `plugin-host.js` (state follows the writing controller; dependency direction `document ← profiles ← host`).
- `components-profiles.js` split into `profile-switcher.js` (chevron/popover/recovery), `profile-preview.js` (diff body/footer) and `profile-switch.js` (preview/activate/undo/recover flow), with preview-preference storage in `profile-storage.js`; the module graph is acyclic.
- The profile half of `dialog-host.js` moved to `dialog-profile.js` (four form bodies, client-first name validation, footer actions, write submission); `DialogHost` props and the group/session dialog bodies are unchanged.
- Host contract split: `route-contract.js` became `host/http/wire.js` (primitives + body parsing, now including the shared `readJsonBody`), `host/http/respond.js` (frozen response shapes) and `host/profile-policy.js` (profile-scoped plan hash, control-target resolution, doctor storage report, preview token, display-name policy); the legacy single-store adapter moved to `host/legacy-profile-manager.js` and the `routes.js` re-export bridge was removed.
- `client/state.js` is a barrel over `state/persistence.js` (storage keys/read-write/normalization) and `state/external-change.js` (SSE revision/active routing); `createStore` and the existing importer paths are unchanged.

### Deduplication

- Added `shared/profile-limits.js` (`MAX_PROFILES` 20 / `MAX_PROFILE_NAME` 40 single definition, re-exported by `host/constants.js`; client fallbacks now import it) and `shared/profile-name.js` (shared display-name validation and duplicate check for the registry and the profile policy). `PROFILE_NAME_MAX` stays an exported alias. HTTP request-body primitives and validators are centralized in `host/http/wire.js`: the profile routes use the shared `readJsonBody` (moved out of `profile-routes.js`), while `/commit`, `/diagnostics` and the control routes keep their own bounded readers with unchanged error codes and copy.
- CSS split (SPEC §7.4 conditional item) closed without splitting: the six proposed domains are not contiguous in `css.js`, the SPEC-listed order would break byte equality, and a truly single-responsibility split would need about 11 fragments. The stylesheet is unchanged (sha256 `c47bd3be…`, 68368 bytes).
- No public API, storage-format, locale or UX changes; 331 locale keys unchanged; no dependency changes. The only visible behavior touch is the incidental failed-unarchive toast fix below.

### Incidental fix (non-regression)

- `createActions` is now created after mount with the mounted translator (it used to be created at `createPlugin()` module-load time when `t` was the identity). A failed session unarchive toast now shows the translated `toast.unarchiveFailed` copy instead of the raw i18n key; the rename failure path is unchanged (its visible toast already came from the dialog handler). This corrects an existing wrong message; it is not a feature and no API/UX contract changed.

### CI hardening

- Pinned GitHub Actions to immutable commit SHAs in both `.github/workflows/ci.yml` and `.github/workflows/release.yml`: `actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5.1.0`, `actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5.0.0`.
- Added a production dependency audit gate (`npm audit --omit=dev --audit-level=high`): an `ubuntu-24.04`-only CI step right after install, and the first command of the release `Verify release` block; runtime dependencies only, install keeps `--no-audit --no-fund`.
- Local audit: `found 0 vulnerabilities` (all severities; a first attempt hit a transient `registry.npmjs.org` TLS disconnect and the retry passed). This hardening changes no runtime/API/storage behavior.

### Docs & repo hygiene

- Removed maintainer-machine absolute paths from the public docs: `docs/TEST-RESULTS.md` run instructions now use `cd <repo-path>` and `docs/archive/README.md` archive pointers use `%USERPROFILE%\Projects\...`.
- `.gitignore` also ignores `SHA256SUMS` / `*.sha256` and documents that local packaging must write into a temp directory (a root tarball is historical leftover and never tracked); both READMEs' development checklists now use `npm pack --pack-destination "$env:TEMP\dsh-grove-pack"` and note that official artifacts come from the tag-triggered release workflow.
- Refreshed stale README dev-tree numbers: 699 → 726 unit/contract tests, 21 → 24 client modules, coverage about 94% lines / 85% branches / 90% functions (the historical `.60` paragraphs keep 699).

### Tests

- Unit/contract tests: 699 → 726 (+12 store serialization/degraded-write, +6 control idempotency/degraded/status-matrix, +9 profile-registry corruption/degradation); UI runtime 39/39 (module smoke now 24 client modules).
- Added five real-geometry preview assertions to `e2e/isolated.spec.mjs` (dialog width/height caps, body scroll, wrapping without horizontal overflow, adjacent-row gap consistency, narrow-sidebar viewport containment) with documented falsification steps.
- Real isolated-host evidence on 2026-11-10 (locally installed community DSH Desktop host; tarball `dsh-session-grove-0.4.0-beta.61.tgz` built from this branch — later published as `v0.4.0-beta.61`): `test:isolated` PASS on the full suite, with the new geometry measured as dialog 560×560px, narrow sidebar 252px, body scroll 3492>466px, row gaps [0,0,0]; `test:ui-browser` PASS on a separate fresh host (`bundleEntries` 1, `executedBytes` 2461374, `executedRatio` 1); `test:locale-pack` PASS (third-party `ja` locale pack); `test:all-locales` PASS 23/23. The official A+ O host also PASSed the same `.61` tarball on 2026-11-10 (official DeepSeek Harness 0.2.2.0 / `0.2.2-rc.1` isolated host): `test:isolated` full-suite PASS with preview geometry measured as dialog 560×560px, narrow sidebar 256px, body scroll 3659>466px, row gaps [0,0,0] (the official vs community host inset differs: 256 vs 252px, which the narrow-layout band assertion accepts by design); `test:ui-browser` PASS on a separate fresh official host (`bundleEntries` 1, `executedBytes` 3096507, `executedRatio` 1). The first `test:isolated` attempt aborted early at `keyboard dialog move did not move right`; the same build re-ran the full suite PASS, recorded as a focus/timing flake rather than a refactor regression.
- Coverage: branch 85.99% `store.js`, 88.20% `control-routes.js`, 89.11% `profile-registry.js`; full suite 93.94% lines / 85.42% branches / 90.34% functions.

## 0.4.0-beta.60 (multiple profiles, 2026-11-10)

### Multiple group profiles

- Added named group configurations: a header chevron opens a profile popover with the active profile, per-profile counts, save-as and manage entries.
- Switching profiles first shows a read-only difference preview (groups added/removed/renamed/moved/reordered; sessions moved/newly grouped/ungrouped/stale); identical configurations switch directly without a dialog.
- Added save-as, rename, archive and manage dialogs, a 20-unarchived-profile limit and a 5-second undo action on the switch toast.
- The active profile is global: every window follows the same profile through SSE `active` events, and committing to a profile that is no longer active returns 409 `profile-changed`.
- Added profile-scoped collapsed state and an epoch-based reset of the document, revision, optimistic queue and view interactions on every switch.
- Storage: `dsh-session-grove.profiles.json` registry plus one directory per named profile (`storages/profiles/<id>/`), each with its own `.bak`/`.lock`/quarantine family. The default record stays at `storages/dsh-session-grove.json`, `DOC_VERSION` stays 1, and no data is migrated.
- Archiving writes only `archivedAt`; the document, backups and sessions are kept. Restoring an archived profile from the UI is not implemented yet.
- AI control: `profileId` is optional for `state`/`resolve` (defaults to active) and required for `plan`/`apply` when several profiles exist; `planHash` is bound to the profile; HTTP idempotency keys are scoped as `${profileId}:${idempotencyKey}`; there is no activate/switch action; `doctor` reports the registry and per-profile health.
- i18n: added 45 `profiles.*` keys to all 19 dictionaries (331 keys total).
- Tests: 699 unit/contract tests, 39 UI runtime cases, and new profile flows in the manual isolated/all-locales/ui-runtime e2e specs. Community A+ profile evidence passed on 2026-11-09 against `.59` on an isolated host (`test:isolated`, `test:ui-browser`, `test:locale-pack`, `test:all-locales` 23/23); official A+ O profile evidence passed on 2026-11-10 against the `.60` tarball on the official isolated host (official DeepSeek Harness desktop 0.2.1.0 / DSH 0.2.1-rc.5; `test:isolated` plus a fresh-host `test:ui-browser` run at executedRatio 1; all-locales/LP were not re-run on `.60`, so `.59` 23/23 remains the latest); user desktop acceptance 2026-11-10.

### Profile switch preview layout

- Two-level hierarchy (group title plus indented `from → to` lines), `+`/`−`/`~` group markers and section/block/list dividers; the preview body scrolls internally (min 320 / max 560, width 560) so long diffs no longer break the dialog.

### Release

- Released 2026-11-10 as GitHub Release `v0.4.0-beta.60` with two assets (`dsh-session-grove-0.4.0-beta.60.tgz` + `SHA256SUMS`) and listed in dshmarket. The `.59` release evidence (529/529 unit/contract tests + 15 UI runtime cases) stays historical and is not mixed into this entry.

## 0.4.0-beta.59 (new-session follow)

- A blank created from a group head stays in that group across repeated workspace switches before the first prompt; the host's reused blank is moved immediately and the abandoned placeholder is removed.
- Follow intent clears on first prompt, manual group move, target-group deletion or persistence failure; same-workspace navigation does not steal blanks.
- The first switch uses a layout-triggered optimistic move to avoid showing the old group for a frame.
- Tests: 529 unit/contract + 15 UI runtime cases.

## 0.4.0-beta.58 (new-session cleanup)

- Removed the non-released new-session dialog and workspace-picker compatibility work.
- Group plus/context menu now creates/reuses a session in the inferred workspace; the host owns workspace switching and creation.
- Removed 6 dead locale keys (286 total); cleaned tests/docs.

## 0.4.0-beta.57 (workspace creation diagnostics)

- Surface the real host error in the new-workspace dialog/console.
- 530 tests.

## 0.4.0-beta.56 (install visibility fix)

- Fixed desktop profile bundle registration so the plugin is visible after install.
- Workspace creation errors now surface their real host detail.
- 530 tests; 292 locale keys.

## 0.4.0-beta.55 (new-session workspace creation)

- Added "New workspace…" to the new-session dialog (only when host picker/create APIs exist).
- B flow: pick folder -> create workspace -> return to dialog with it selected -> user confirms.
- Fixed host `workspaces.create()` RemoteResult unwrapping for new-session workspace creation.
- Added 4 locale keys across all 19 dictionaries; 530 tests.

## 0.4.0-beta.54 (audit closeout)

- Added zero-dependency style and lib freshness gates in CI/release.
- Rebuilt pnpm lock from current dependencies.
- Re-ran community A+ on .53 (2026-11-06 PASS); official remains .42.
- Bumped version and aligned docs.

## 0.4.0-beta.53 (real-browser UI runtime spec)

- Added a manual real-browser UI runtime spec using the isolated host; it drives the main UI and records Chromium JS coverage for the bundled dsh-session-grove client.
- Added `npm run test:ui-browser`; intentionally not CI because CI has no isolated DSH host. No A+ claim changed.
- Tests: 529 unit/contract + 15 component runtime cases + 1 browser runtime spec.

## 0.4.0-beta.52 (U2 closeout)

- Added session MenuPopover and rename-group DialogHost runtime cases; U2 now covers 15 UI runtime cases (1 module-load + 14 component tests, 11 components).
- No new production bug in this slice; existing 3 missing-import bugs remain covered.
- Tests: 529 unit/contract + 15 UI runtime cases.

## 0.4.0-beta.51 (header/row-status runtime slice)

- Rendered Header with running/blocked/unread counts and new-group/toggle wiring; added current/running SessionRow state assertions.
- UI runtime now has 13 cases (1 module-load + 12 component tests, covering 11 components).
- Tests: 529 unit/contract + 13 UI runtime cases.

## 0.4.0-beta.50 (menu/dialog/flat runtime slice)

- Rendered non-null MenuPopover, DialogHost and FlatFallback; UI runtime now has 11 cases.
- Fixed FlatFallback crash caused by a missing SessionStatusCell import (same missing-import class as Banner/SessionRow).
- Tests: 529 unit/contract + 11 UI runtime cases.

## 0.4.0-beta.49 (UI row/group runtime slice)

- Rendered SessionRow and GroupNode under the test React peer; UI runtime now has 8 cases.
- Fixed SessionRow archived-click crash caused by a missing toast import (same class of bug as Banner dispatch).
- Tests: 529 unit/contract + 8 UI runtime cases.

## 0.4.0-beta.48 (UI component runtime slice)

- Rendered OnboardingCard, Banner, Rail, Toast and VirtualSpacer under the test React peer; 5 UI runtime cases total.
- Fixed a real Banner bug: dismiss called an undefined dispatch and would throw on click; it now uses the command bridge.
- Tests: 529 unit/contract + 5 UI runtime cases; no browser/A+ claim.

## 0.4.0-beta.47 (UI runtime smoke gate)

- Added a test-only React peer loader and `check:ui`: 19 client/UI modules are actually imported and their main component exports checked without a browser or production dependency.
- CI/release workflow now run `npm run check:ui`; line coverage remains scoped to the existing logic gate, UI render coverage is the next step.
- Tests: 529 unit/contract; UI smoke is a separate 1-case gate.

## 0.4.0-beta.46 (release gate hardening)

- Release workflow now runs `check:coverage` + `check:release`, uploads a SHA256SUMS file, and only marks tags with a prerelease suffix as prerelease.
- Added a zero-dependency release preflight for version/tag/release-note/bundle/packaged-path consistency, with 9 tests.
- A+/all-locales remain documented manual evidence; the workflow does not fake them.
- Tests: 529/529; no runtime/UI behavior change.

## 0.4.0-beta.45 (dead-export cleanup + guard)

- Removed 27 production-unused exports across shared model, core tree/filter/virtual-list/drag/control, client components/diagnostics/icons/state and the DSH selector: 16 planned + 1 cascading session helper + 9 guard-discovered + `groupColorValue` exposed after the guard started ignoring comments; valuable assertions now run through production paths.
- Added `tests/core/export-usage.test.js`, a static guard over `src/**` export declarations; it also exposed and removed nine additional fully-dead exports plus `groupColorValue` after comment-blind counting was fixed.
- Removed the `removeSession` row from the frozen shared-model contract list; version `.45`; rebuild `lib/client.js` + 17 locale chunks; tests 513, coverage 92.3/82.9/89.1.

## 0.4.0-beta.44 (security gate + docs truth)

- Fixed controlSessions authorization on session rename/archive (404 before token/body checks) and added gate-order/no-mutation tests.
- Aligned README/CHANGELOG/RELEASE/TEST-MATRIX/I18N/ARCHITECTURE/COMPATIBILITY with current facts: 514 tests, A+ .42, RTL .39, locale 19x288.
- Added docs consistency coverage for version, locale parity, release note and TEST-MATRIX status.

## 0.4.0-beta.43 (A+ .42 evidence refresh)

- Recorded community and official A+ PASS on `0.4.0-beta.42`, plus community all-locales 23/23 on `.40` and official all-locales 23/23 on `.42`; no runtime change.

## 0.4.0-beta.42 (settings-slot/handler runtime coverage)

- Settings-slot injection plus expanded menu/dialog handler tests; tests 510/510, coverage 92.44/82.38/88.73.

## 0.4.0-beta.41 (workspace-chrome runtime tests)

- Added an injectable toggle installer and four workspace-chrome runtime tests; tests 504/504, coverage 91.97/82.41/87.05.

## 0.4.0-beta.40 (plugin composition-root split)

- Extracted `plugin-settings.js` and `plugin-workspace-chrome.js`; `plugin.js` ~791 → ~742 lines, no behavior change; 500/500 tests.

## 0.4.0-beta.39 (Arabic RTL visual acceptance)

- Official isolated-profile RTL review accepted 2026-11-05 (header/list, dialog, menu, 264px sidebar, settings); reproducible screenshots via `scripts/qa/rtl-review.mjs`.

## 0.4.0-beta.38 (coverage truth correction)

- README/RELEASE coverage corrected to the measured 93.10/82.31/87.48 after lazy locale chunks; 500/500 tests.

## 0.4.0-beta.37 (A+ evidence refresh after lazy locales)

- Recorded community/official English A+ on `0.4.0-beta.36` and official all-locales 23/23; no runtime or bundle change.

## 0.4.0-beta.36 (lazy locale chunks)

- Main bundle keeps only English and Simplified Chinese; the other 17 dictionaries ship as `lib/client.locale-<language>.js` chunks loaded via `require.async` (~707 KB → ~421 KB raw main bundle).

## 0.4.0-beta.35 (UI handler tests + command runtime)

- Added handler-level menu/dialog/move tests and extracted `command-runtime.js` dispatch/toast; tests 500/500, coverage 93.30/82.38/87.98.

## 0.4.0-beta.34 (cohesion cleanup after split series)

- Renamed `groups-view-data` → `groups-view-state`, moved the handler proxy back to the event layer, and split menu/dialog handlers into narrower modules; 494/494 tests.

## 0.4.0-beta.33 (menu/dialog handler split)

- Extracted menu, dialog, context-menu and optimistic move-step handlers into `groups-view-menu-handlers.js`; `components.js` ~1,061 → ~847 lines; 494/494 tests.

## 0.4.0-beta.32 (search reveal controller split)

- Moved search reveal/highlight DOM handling, retry frames and scroll positioning into `groups-view-search.js`; no behavior change; 494/494 tests.

## 0.4.0-beta.31 (official-host A+ support)

- `start-isolated-web.ps1 -HostRoot` can launch the A+ spec from an official DeepSeek Harness install; community and official A+ both PASS on `0.4.0-beta.30`.

## 0.4.0-beta.30 (groups data + locale runtime split)

- Extracted `useGroupsViewData` and `plugin-locale.js`; all-locale 23/23 and community A+ PASS; 494/494 tests.

## 0.4.0-beta.29 (QA evidence cleanup)

- Moved ~1.76 MB of tracked QA evidence images/JSON out of Git to the local archive; QA scripts and output paths unchanged; 494/494 tests.

## 0.4.0-beta.28 (groups-view-width split)

- Extracted sidebar-width persistence, viewport clamping and resize/DOM lifecycle into `groups-view-width.js`; community A+ PASS; 494/494 tests.

## 0.4.0-beta.27 (final documentation truth corrections)

- Fixed the remaining 493 → 494 test-count references; recorded community A+ on `.26` while official A+ stayed historical.

## 0.4.0-beta.26 (dead shims/exports removal)

- Removed 8 client re-export shims and 10 unused exports; build ~705 KB raw; 494/494 tests.

## 0.4.0-beta.25 (import hygiene + charset cleanup)

- Removed 779 unused import bindings, added an import-hygiene guard and enabled `charset: "utf8"`; 494/494 tests, coverage 93.65/82.35/89.10.

## 0.4.0-beta.24 (architecture guards + locale-safe time)

- Dependency guards now scan static/side-effect/dynamic imports and `require()`; absolute time moved to `i18n/date-format.js`; 493/493 tests.

## 0.4.0-beta.23 (documentation truth pass)

- Corrected dictionary/test/minimum-sidebar counts and A+ historical labels, and added the missing `.20`–`.22` CHANGELOG entries; docs only.

## 0.4.0-beta.22 (RTL menus/dialogs/settings)

- Settings panel now receives the plugin `dir`; Arabic checks add group-menu/dialog viewport bounds and the settings direction; 493/493 tests.

## 0.4.0-beta.21 (settings config all-locale smoke)

- `test:all-locales` now asserts `config.title`, `config.hint`, `config.controlApi` and `skill.repairTitle` for all 23 cases; 493/493 tests.

## 0.4.0-beta.20 (expanded all-locale + narrow visuals)

- All-locale smoke now checks group-menu labels and the Arabic root `dir`; session rows repaint on `localeRevision`; ru/hi/ar 252px screenshots; 493/493 tests.

## 0.4.0-beta.19 (i18n double-count + release gate)

- Split delete-group copy into independently pluralized session/subgroup lines plus a static instruction; added `group.subgroupCount` to all 19 dictionaries (288 keys).
- Release gate now requires `test:locale-pack` + `test:all-locales`; tests: 493/493.

## 0.4.0-beta.18 (ar + RTL foundation)

- Added Arabic (`locale/ar.json`, 287 keys, CLDR zero/one/two/few/many/other) and manifest metadata.
- Added locale direction detection and root `dir` propagation; Arabic gets core list/header/dialog RTL overrides.
- All-locale injection now covers 19 languages plus aliases (23 cases), including Arabic RTL direction. Full RTL visual audit remains deferred.
- Tests: 493/493. No tag or Release.

## 0.4.0-beta.17 (test: all-locale injection)

- Extended the test-only locale pack to add every packaged language plus zh-TW/zh-HK/zh-MO/zh-CN/zh-SG/pt-BR aliases and expose a locale switch hook.
- Added `e2e/all-locales.spec.mjs`: 22 switch cases assert header + new-group dialog copy for all 18 packaged dictionaries and aliases.
- Updated TEST-MATRIX with LP header/dialog coverage; no plugin runtime behavior changed.

## 0.4.0-beta.16 (local i18n zh-Hant)

- Added Traditional Chinese (`locale/zh-Hant.json`, 287 keys) with manifest metadata.
- Added script/region-aware locale candidates: zh-TW/zh-HK/zh-MO select zh-Hant, while zh-CN/zh-Hans keep Simplified zh.
- Tests: 491/491. No tag or Release.

## 0.4.0-beta.15 (local i18n ru/hi)

- Added complete Russian (one/few/many/other) and Hindi (one/other) dictionaries (287 keys each) plus manifest metadata.
- Registered them through the split i18n resources/registry; runtime status remains unit-only in TEST-MATRIX.
- Tests: 490/490. No tag or Release.

## 0.4.0-beta.14 (local i18n layering)

- Split `src/client/locale.js` into `i18n/resources.js`, `locale-id.js`, `message-format.js` and `translator.js`; the old file is now a thin re-export facade.
- Added architecture tests that keep locale JSON imports, plural selection and translation internals out of UI components and `src/core`.
- Behavior is unchanged; tests: 490/490. No tag or Release.

## 0.4.0-beta.13 (local i18n vi/th/id)

- Added complete Vietnamese, Thai and Indonesian dictionaries (287 keys each), preserving one/other plural objects for invariant numeral languages.
- Fifteen packaged languages now share the registry and English fallback.
- Documented the authoritative 287 top-level key count (295 leaves with meta).
- Tests: 486/486. No tag or Release.

## 0.4.0-beta.12 (local i18n subagent status plural)

- Replaced the flat `status.subagentsRunning.one/other` keys with one plural object `status.subagentsRunning`.
- Polish now uses one/few/many/other for the subagent status; other languages keep one/other.
- `subagentStatus()` emits one stable label key and passes `{n}` through the plural selector.
- Tests: 486/486. No tag or Release.

## 0.4.0-beta.11 (local i18n pl/tr)

- Added complete Polish and Turkish dictionaries (288 keys each), including plural objects; Polish exercises one/few/many/other categories and Turkish keeps one/other invariant forms.
- Twelve packaged languages now share the registry and English fallback.
- Tests: 486/486. No tag or Release.

## 0.4.0-beta.10 (local i18n build fix)

- Rebuilt `lib/client.js` after the final Italian review copy; the published bundle now matches `locale/it.json` exactly. No runtime behavior change.
- Tests: 485/485. No tag or Release.

## 0.4.0-beta.9 (local i18n it/nl)

- Added complete Italian and Dutch dictionaries (288 keys each), including plural objects for session/time counts, plus manifest titles/descriptions.
- Ten packaged languages now share the same registry and English fallback.
- Tests: 485/485. No tag or Release.

## 0.4.0-beta.8 (local i18n time plurals)

- Migrated `time.minutes/hours/days/years` to one/other templates in all eight then-packaged locales.
- Improved French `an/ans`, Spanish `año/años` and Portuguese `dia/dias`, `ano/anos`; `dialog.deleteMoveBody` remains the only known multi-count gap.
- Tests: 485/485. No tag or Release.

## 0.4.0-beta.7 (local i18n locale-pack fixture)

- Added a test-only Japanese language-pack bundle and a dedicated isolated Playwright check: `addLanguage({id:ja})` + `setLocale(ja)` must switch plugin onboarding/dialog copy to Japanese.
- Extended the isolated harness with an optional `-LocalePack` installation path.
- Tests remain 484/484 unit/contract; the new locale-pack A+ is an additional runtime gate. No tag or Release.

## 0.4.0-beta.6 (local i18n plural foundation)

- `formatMessage` now accepts per-category plural objects and selects them with `Intl.PluralRules`.
- Migrated `group.sessionCount` and `sessions.expand` to one/other templates in all eight packaged languages; missing counts fall back to `other`.
- Tests: 484/484. No tag or Release.

## 0.4.0-beta.5 (local i18n first language batch)

- Added complete Korean, German, French, Spanish and Brazilian Portuguese locale dictionaries (288 keys each), plus manifest titles/descriptions.
- All eight packaged languages are registered with the host; regional ids resolve by base language and unsupported languages still fall back to English.
- Tests: 482/482, including per-language key/placeholder/non-empty parity and base-variant selection. No tag or Release.

## 0.4.0-beta.4 (local i18n first language)

- Added the complete Japanese locale (`locale/ja.json`, 288 keys) with host locale registration and Japanese plugin manifest title/description.
- `ja`, `ja-JP` and other variants resolve to the Japanese dictionary; unsupported languages still fall back to English.
- Tests: 481/481, including all-dictionary key/placeholder/non-empty parity and Japanese selection. No tag or Release.

## 0.4.0-beta.3 (local i18n foundation)

- Locale ids are normalized to their base language (`ja-JP` → `ja`, `zh-Hant` → `zh`).
- Dictionaries are selected through a registry; unsupported languages now fall back to English instead of Chinese.
- Every bundled dictionary is registered with the host locale service; the host/language-pack catalog remains authoritative and no `addLanguage` call is added.
- Tests: 480/480, including base-language and unknown-locale fallback coverage. No new language resources yet; no tag or Release.

## 0.4.0-beta.2 (local i18n hotfix)

- Locale fallback: if the native official shell does not expose the community locale translator, resolve from the host snapshot, then `<html lang>`, then navigator language instead of defaulting to Chinese.
- Fixes Chinese onboarding, settings copy, right-click menus and dialogs on an English client.
- Tests: 479/479, including English-surface assertions; coverage 93.67/82.42/88.94. No tag or Release.

## 0.4.0-beta.1 (local identity-reset candidate)

- Identity reset: package, plugin/bundle ids, host routes, storage/token/diagnostics/debug files and client localStorage namespaces now use `dsh-session-grove`; the display title remains Free Groups / 自由分组.
- Control names: native tool is now `session_grove_control`; managed skill/CLI is now `session-grove-control`.
- No automatic data migration: old `dsh-session-groups` files and localStorage keys are deliberately ignored and left untouched because the old package name is shared with unrelated community plugins. Manual migration is documented in `docs/MIGRATION-0.4.md`.
- Verification: 476/476 tests, community and official A+ PASS, coverage 93.71/82.36/88.91. No tag or Release yet.

## 0.3.0-beta.79 (local batch, no release tag)

- Control validation: unknown icon -> `invalid-icon`, unknown palette color -> `invalid-color`, malformed `colorHex` -> `invalid-color` consistently for create and update, and `color` + `colorHex` together -> `invalid-operation`.
- The shared model normalizers remain for legacy persisted documents; control input is no longer silently rewritten.
- Verification: 472/472 tests, coverage 93.71/82.39/88.91; no runtime UI behavior change, no tag or Release.

## 0.3.0-beta.78 (local batch, no release tag)

- Control catalog: expose a read-only catalog of icon ids/categories/style, palette ids/hex/label keys, colorHex input grammar/canonical form, operation names and limits through `session_groups_control` and GET /control/catalog.
- Data source: move icon category data into shared `src/shared/control-catalog.js`; the client picker and control API now consume one vocabulary.
- Verification: 468/468 tests, coverage 93.69/82.27/88.89; no runtime behavior change, no tag or Release.

## 0.3.0-beta.77 (local batch, no release tag)

- Packaging: move `@deepseek-ai/schemastery` from `dependencies` to `peerDependencies` (and keep it as a devDependency for tests), matching the market recommendation that official `@deepseek-ai/*` packages be host-provided instead of bundled. No runtime behavior change; no tag or Release.
- Verification: 462/462 unit/contract tests; community rc.2 A+ PASS; official rc.5 A+ PASS.

## 0.3.0-beta.76 (2026-11-04)

- Compatibility: support the official DeepSeek Harness desktop 0.2.1.0 / DSH `0.2.1-rc.5`; prefer `sessions.create` for a new group session, with the rc.2 `startSession`/snapshot-diff/`connectWorkspace` fallback preserved.
- Session menu: add Move up/Move down aligned with the group menu.
- Metadata: Free Groups title, package icon, CI action updates and Ubuntu 24.04 pinning carried from the .74/.75 batches.
- Verification: 462/462 unit/contract tests; community rc.2 A+ PASS; official rc.5 A+ PASS; maintainer desktop-window acceptance PASS.

## 0.3.0-beta.75 (local batch, no release tag)

- Session menu: add Move up/Move down aligned with the group menu, using stored group/ungrouped order with edge-disabled states.
- Verification: 461 unit/contract tests and the community isolated A+ pass. No tag or Release.

## 0.3.0-beta.74 (local batch, no release tag)

- UI metadata: normalize the English display title to “Free Groups” and the onboarding title to “Welcome to Free Groups”.
- Icon: declare `assets/icon-180.png` as the package-root icon and include it in the npm tarball, so DSH plugin manager can render it instead of the host default. The market YAML still points at the GitHub raw asset.
- Verification: 459 unit/contract tests and isolated A+ (including a real package-icon DOM assertion) pass. No tag or Release.

## 0.3.0-beta.73 (2026-11-04)

- Performance: rotate only the spinner wrapper so the static SVG arc stays compositor-friendly; narrow the session subscription to main rows plus the retained current subagent; cache the ungrouped list offset on mount/resize instead of reading layout during every scroll frame.
- Verification: 459 unit/contract tests and isolated A+ pass. Stable beta selected for release.

## 0.3.0-beta.72 (local batch, no release tag)

- Maintainability: split `components.js` (3051→1366 lines) into primitives, rows, ungrouped, resize-handle, search-box and header modules; split `routes.js` (1040→520 lines) into route-contract and control-routes modules.
- Behavior-neutral: DOM, testids, styles, routes, storage and wire contracts are unchanged. 456 tests and isolated A+ pass. No tag or Release.

## 0.3.0-beta.71 (local batch, no release tag)

- Accessibility: dialogs now expose an accessible title, focus the first useful control, restore opener focus, trap Tab/Shift+Tab and close on Escape. The titlebar and bottom-right resizer support keyboard movement/resizing; the group menu supports ArrowUp/ArrowDown/Home/End roving focus.
- Verification: 456 unit/contract tests plus the isolated A+ keyboard path pass. No tag or Release.

## 0.3.0-beta.70 (local batch, no release tag)

- Group context menu: add “New session” as the first action, above “New subgroup”; it reuses the group row’s first `+` action and the existing workspace-choice dialog.
- Locales: add `group.newSession` for English and Chinese while keeping the explanatory `group.addSession` tooltip.
- Tests: add a source contract for menu order/wiring and an isolated A+ assertion that the first menu item opens the new-session dialog.

## 0.3.0-beta.69 (local batch, no release tag)

- Copy: split the shared move dialog title into `dialog.moveGroup` and `dialog.moveSession`; describe grouping as a plugin-owned layer that leaves official workspace membership and logs unchanged.
- AI docs: add copy-paste prompts for batch project/group creation and rename-then-assign.
- CI: track `package-lock.json`, use `npm ci`, and add Windows/macOS/Linux Node 24 checks with coverage on Ubuntu only.
- Data: validate the backup record read-only (`backupStatus`/`backupRevision`/`backupError`).
- Settings: make `controlSessions` depend on `controlApi` and visually nest it under the API switch.
- Market: add a 180×180 icon and validated storefront YAML. No release tag; Release stays deferred until a stable beta is chosen.

## 0.3.0-beta.68 (2026-11-03)

- Fix the AI/HTTP external-revision refresh so the ready tree is not replaced with a loading placeholder.
- Make the settings info icon transparent.
- Add English README default, Chinese `README.zh.md`, platform verification matrix, isolated A+ evidence, and tag-only release workflow. 446 tests; A+ pass; release published.

## 0.3.0-beta.65 (local candidate, not tagged)

- Fix sidebar flash when an external revision (native tool / HTTP control) moves a session: a background refresh no longer dispatches `load-start` while a ready tree exists. The current tree stays mounted until the new document arrives; a background failure keeps the tree and reports a banner instead of replacing it with the error state.
- Add `shouldShowLoading` regression coverage. 446 tests pass locally; local user/A+ verification pending. No tag or push yet.

## 0.3.0-beta.64 (2026-11-03)

- Documentation: English README is the public default and Chinese lives in `README.zh.md`. Local tarball/CLI instructions moved out of the user install path; dshmarket is the intended user entry.
- Documentation: add an explicit platform verification matrix. Runtime is platform-neutral JavaScript with no PowerShell dependency; Windows has local UI verification, Linux has Node/CI verification, macOS is not verified. The Ubuntu CI is not presented as cross-platform UI certification.
- CI: add a single Ubuntu Node 24 check for install, syntax, 442 tests, coverage gate, client build and `npm pack --dry-run`; it never publishes, tags or bumps versions.
- Test: make the DSH_HOME path assertion platform-neutral so the suite can run on Linux.
- No runtime feature or data-format changes.

## 0.3.0-beta.63 (2026-11-03)

- Doctor CLI now acts as a compatibility gate: a 200 report with `host.compatibility.supported === false` exits non-zero while preserving the JSON report for post-upgrade scripts. A+ now also exercises two-window concurrent CAS (one 200, one 409, convergence). 442 tests; A+ passes.

## 0.3.0-beta.62 (2026-11-03)

- Recover a valid `.bak` automatically when the live record is corrupt/invalid: quarantine the bad file, restore the previous revision atomically, and surface `recovered-backup` (localized). If no valid backup exists, keep the existing empty-document fallback. 441 tests; 93.49% lines / 81.99% branches / 88.40% functions; A+ and lifecycle pass.

## 0.3.0-beta.61 (2026-11-03)

- Doctor now includes a read-only storage health report (`ok`/`missing`/`corrupt`/`unsupported-version`/`invalid`/`unreadable`, revision, `.bak`, quarantine count) without triggering the store’s quarantine or writing a new record. 439 tests; 93.61% lines / 82.05% branches / 88.36% functions; A+ and lifecycle pass.

## 0.3.0-beta.60 (2026-11-03)

- Expose doctor through `GET /dsh-session-groups/control/doctor` and `scripts/session-groups-control.mjs doctor`; it is fenced but available while controlApi is off. The CLI exchanges the DSH web launch-token cookie before sending the plugin bearer token. Doctor now reports live capabilities plus startup capabilities. Tighten coverage accounting to `src/**` only (tests/scripts excluded). 437 tests; 93.73% lines / 82.23% branches / 88.25% functions; A+ and lifecycle pass.

## 0.3.0-beta.59 (2026-11-03)

- Add a read-only `session_groups_control` action `doctor`: live host capability/compatibility, adapter/range, control gates, storage paths, service presence and mounted routes. It is available even when controlApi is off so a broken upgrade can be diagnosed before enabling writes. 434 tests; A+ pass.

## 0.3.0-beta.58 (2026-11-03)

- Final meaningful coverage round: control HTTP request matrix now covers unsupported media, oversized bodies, invalid JSON/body shapes, invalid revisions, missing/stale plan hashes, idempotency-key reuse and unsupported/IO document states. 432 tests; coverage 93.69% lines / 81.19% branches / 87.52% functions.

## 0.3.0-beta.57 (2026-11-03)

- Coverage hardening: add boundary tests for control result validation, session routes, native tool session actions, optimistic failures/dispose, state storage/no-op/subscriber boundaries, perf instrumentation, and sidebar width DOM ownership. 429 tests; coverage 93.38% lines / 80.65% branches / 87.52% functions. Add a 92/80/85 coverage gate.

## 0.3.0-beta.56 (2026-11-03)

- Split session-control HTTP routes into host/session-routes.js with an exact block-preserving extraction. Route ordering, status matrix, control gates and test paths are unchanged.

## 0.3.0-beta.55 (2026-11-03)

- Continue the component split: extract DialogHost into dialog-host.js; keep dialog DOM, geometry and test ids unchanged. Update source-contract tests to include the new module.

## 0.3.0-beta.54 (2026-11-03)

- Continue the component split: extract ScrollArea and GroupListPicker from components.js; update source layout tests. Behavior and DOM/test ids are unchanged.

## 0.3.0-beta.53 (2026-11-03)

- Fix Fork access truthiness and host-derived ungrouped placement discovered by a real isolated model turn; record real Fork and native-tool E2E evidence. Split Toast/MenuPopover into session-menu.js.

## 0.3.0-beta.52 (2026-11-03)

- Begin the large-file split: extract Toast and MenuPopover from components.js into session-menu.js with unchanged DOM/test ids and behavior. Update source-level layout tests to read the extracted module.

## 0.3.0-beta.51 (2026-11-03)

- Fix forked-child placement for host-derived ungrouped sources: leave the child outside the group document so buildRenderTree orders it first by recency, rather than assigning it to doc.ungrouped where it would render after derived sessions.

## 0.3.0-beta.50 (2026-11-03)

- Fix the Fork menu access check: `remoteAccess.source` is truthy for allowed access, not necessarily the boolean `true`. Use Boolean coercion so the menu matches the official useSessionAccess semantics.

## 0.3.0-beta.49 (2026-11-03)

- Extract fork placement into a pure core policy and test group-head, ungrouped-head, deterministic and non-mutating cases. Host-side real nonblank fork remains dependent on a deterministic fixture.

## 0.3.0-beta.48 (2026-11-03)

- Add a forced EventSource disconnect/reconnect A+ check: the second page blocks the events route, an external commit lands while SSE is down, the route is restored, and onopen reloads the title.

## 0.3.0-beta.47 (2026-11-03)

- Extract the EventSource revision stream into an injectable adapter and add reconnect/cleanup tests. No transport behavior change; reconnect onopen still forces a refresh.

## 0.3.0-beta.46 (2026-11-03)

- Add an explicit versioned DSH adapter selector: dsh-0.2 adapter, exact-version selection, optional host version resolution, and a 0.2/0.3 test matrix. No version conditional is added to client/host business flow.

## 0.3.0-beta.45 (2026-11-03)

- Add a two-page SSE convergence regression: an external commit must refresh both windows in the same browser context. Update the A+ coverage and release notes.

## 0.3.0-beta.44 (2026-11-03)

- Add explicit DSH capability preflight and document the compatibility truth: package range + runtime capability detection, not per-version compiled switches. Required host/client capabilities are logged; optional services degrade.

## 0.3.0-beta.43 (2026-11-03)

- Synchronize README, architecture, release and test-result docs with the current beta: first-layer settings, live config, Fork/Copy/archive actions, 378 tests, coverage baseline and the legacy groups.spec status.

## 0.3.0-beta.42 (2026-11-03)

- Add `npm run check:coverage` using Node's built-in test coverage; current report is 89.28% lines, 76.82% branches and 83.28% functions (378 tests).

## 0.3.0-beta.41 (2026-11-03)

- Add real-browser coverage for Copy Session ID (clipboard + toast) and destructive-setting cancellation; preserve upstream archive/rename access semantics.

## 0.3.0-beta.40 (2026-11-03)

- Harden destructive settings and skill repair: controlDestructive requires an inline explicit confirmation, and the repair route refuses to overwrite a user-owned SKILL.md (409 skill-user-owned).

## 0.3.0-beta.39 (2026-11-03)

- Make diagnostics and debugProbe settings live: host route flags are read per request, the debug route is always registered but gated, and the client starts/stops diagnostics after a settings change.

## 0.3.0-beta.38 (2026-11-03)

- Make Fork session behavior visible and complete: access/blank gating, child insertion at the source group head, and explicit success/placement/failure feedback.

## 0.3.0-beta.37 (2026-11-03)

- Publish locale meta.title/meta.description so the plugin-manager row and package page use localized display text.

## 0.3.0-beta.36 (2026-11-03)

- Export locale JSON so the Plugins page resolves the localized plugin title/description from locale dictionaries.

## 0.3.0-beta.35 (2026-11-03)

- Finalize the session-menu alignment (fork/copy ID, archive hover, no pin), complete locale coverage and localized metadata, and move standard-control settings with detailed option tooltips to the package detail page.

## 0.3.0-beta.34 (2026-11-03)

- Move plugin settings to the package-level bundle slot, replace bespoke controls with DSH Switch/Button/Tooltip, and add detailed per-option security/usage tooltips.

## 0.3.0-beta.33 (2026-11-03)

- Clarify reset-display copy, replace the search X with a neutral collapse chevron, and close the refresh convergence races: latest-revision tracking, deferred refresh during loads/optimistic writes, and forced reload on workspace return.

## 0.3.0-beta.32 (2026-11-02)

- Add the Host SSE revision stream: native-tool and HTTP commits publish the new revision; browser clients refetch and reconcile. Switching back to the groups workspace now always reloads the Host snapshot.

## 0.3.0-beta.31 (2026-11-02)

- Fix the native tool parameter schema: DSH tools support only a JSON-Schema subset without minimum; validate the schema against dsh-tools before packaging.

## 0.3.0-beta.30 (2026-11-02)

- Add the native session_groups_control Host tool and make it the AI path; HTTP/CLI remains browser-only because the Host browser-session fence rejects plugin bearer tokens.

## 0.3.0-beta.29 (2026-11-02)

- Lock the restored settings-page switches and live controlApi gate with contract tests; all five fields must be volatile and default off.

## 0.3.0-beta.28 (2026-11-02)

- Follow the univer plugin pattern: keep all config fields volatile, mount control routes persistently, gate them on live config refs, and always create the per-run token so toggling controlApi works without restarting DSH.

## 0.3.0-beta.27 (2026-11-02)

- Mark the five plugin Config fields volatile so the host config form is served, restoring the settings switches alongside the skill repair card.

## 0.3.0-beta.26 (2026-11-02)

- Restore the five config switches on the Plugins row page and keep the skill repair card below them; bind switches through the host config form.

## 0.3.0-beta.25 (2026-11-02)

- Load the plugin-manager client package so the Plugins-page skill repair slot can register; auto-install the managed skill on controlApi enable.

## 0.3.0-beta.24 (2026-11-02)

- Auto-install the managed control skill into <DSH_HOME>/skills when controlApi is enabled; add a fenced repair route and Plugins-page repair/verify button with managed-file safety.

## 0.3.0-beta.23 (2026-11-02)

- Fix host sidebar collapse: detect data-sidebar-collapsed, release the managed width override, suppress retries while in rail mode, and assert the rail is <=64px in A+.

## 0.3.0-beta.22 (2026-11-02)

- Add opt-in session inspect/rename/archive control endpoints with live-session and expected-state preconditions, CLI commands, and skill sequence guidance.

## 0.3.0-beta.21 (2026-11-02)

- Harden the plan/apply contract: group.create plan changes no longer expose a random id that apply would regenerate; callers read state after apply.

## 0.3.0-beta.20 (2026-11-02)

- Add strict root-to-leaf path resolution for AI control, reject control characters in group names, return 404/409/422 for missing/ambiguous/malformed paths, and keep writes ID-only.

## 0.3.0-beta.19 (2026-11-02)

- Harden control inputs: strict operation schemas, unknown-field rejection, typed index/parent/id checks, top-level field rejection, idempotencyKey type validation; no silent coercion or partial writes.

## 0.3.0-beta.18 (2026-11-02)

- Added a per-run local bearer token for the control API, a state/plan/apply CLI, and the bundled session-groups-control skill.

## 0.3.0-beta.17 (2026-11-02)

- Wired the opt-in AI control host adapter: state/plan/apply routes, revision CAS, planHash, idempotency keys, destructive second switch and audit logging.

## 0.3.0-beta.16 (2026-11-02)

- Moved menu anchor/clamp math and group-color CSS policy into src/core; viewport is injected so core has no globalThis dependency.

## 0.3.0-beta.15 (2026-11-02)

- Moved no-op group-position detection and group-header edge-zone geometry into src/core/group-drag.js; direct core tests now cover both.

## 0.3.0-beta.14 (2026-11-02)

- Split pure dialog rectangle math into src/core/dialog-geometry.js; the client keeps localStorage persistence and re-exports the math.
- Added direct core geometry boundary tests (334 total).

## 0.3.0-beta.13 (2026-11-02)

- Moved group drop resolution and dialog selection policy into src/core; client paths remain compatibility re-exports.

## 0.3.0-beta.12 (2026-11-02)

- Moved search index/reveal and virtual-list windowing into src/core; client modules remain compatibility re-exports.

## 0.3.0-beta.11 (2026-11-02)

- Moved visibility/archive/title policy into src/core/filter.js; src/client/filter.js is a compatibility re-export.

## 0.3.0-beta.10 (2026-11-02)

- Moved tree/status aggregation into src/core/tree.js; src/client/tree.js is a compatibility re-export.
- Tightened the core boundary scanner to ignore comments.

## 0.3.0-beta.9 (2026-11-02)

- Moved drag-and-drop policy into src/core/drag.js; the client path remains a one-line compatibility re-export.

## 0.3.0-beta.8 (2026-11-02)

- Extracted a pure core layer (session-row policy, layout arithmetic) with boundary tests, and moved the DSH runtime bridge into src/adapters.

## 0.3.0-beta.7 (2026-11-02)

- Raised light-theme contrast for the groups header and zero-count status buttons; added A+ contrast gates.

## 0.3.0-beta.6 (2026-11-02)

- Locale JSON files are now the packaged source of truth; the client bundle imports them instead of duplicating a 500-line JS dictionary.
- Locale host resolution, subscription and active-locale handling remain covered by the isolated A+ smoke.

## 0.3.0-beta.5 (2026-11-02)

- Fixed the React #300 crash when collapsing the host sidebar: stable handler hooks now run before the rail/error early returns.
- Fixed the undefined targetSessionId drag-over reference and localized drag labels.
- Fixed host locale resolution by reading snapshot.active, using the host translator, and subscribing to locale changes.

## 0.3.0-beta.4 (2026-11-02)

- Fixed 264px sidebar horizontal overflow by compacting the header status/action spacing at the existing data-narrow breakpoint.
- A+ smoke now includes the 264px overflow gate and passes with three status buttons.


## 0.3.0-beta.3 (2026-11-02)

- Dialog move-to-group now inserts sessions and groups at the target parent head instead of the tail; this keeps moved items visible above the session watermark.
- Added model and wiring regressions for the head insertion behavior.
- Added the A+ isolated web + Playwright smoke path; it refuses the real DSH home/port.
- Test suite: 325/325.

## 0.3.0-beta.2 (2026-11-02)

Hardening beta.

- Localized the remaining drag floating labels; English UI no longer shows Chinese “放入『…』/移出分组”.
- Added `npm run check:all` for all-file syntax checking plus the test suite.
- Added `scripts/qa/clean-profile.ps1`, which refuses the real `~/.dsh` and never deletes files.
- Updated docs and test counts (323 tests).

## 0.3.0-beta.1 (2026-11-02)

First public beta cut.

- Removed the background-job status button and its `ctx.jobs` watchers; the header is back to Running, Waiting for you and Unread only.
- Made the three status dropdowns use the opaque layer-1 surface used by the search field, so underlying rows no longer show through.
- Isolated the dialog layout probe behind the plugin-manager `debugProbe` switch and only mounted its route when enabled; it is off by default.
- Added a one-time first-run card explaining that groups only change display placement.
- Added an empty-state card with a direct “create first group” action.
- Added About/version scope text and Reset layout in view options; reset restores width, expansion and dialog geometry without touching group data.
- Added package author/keywords metadata, LICENSE and this changelog.
- Refreshed README, release notes and test summary.

## 0.2.55

- Added and then rolled back the experimental background-job status button and per-session `ctx.jobs` watchers.

## 0.2.54

- Stabilized ungrouped drag targets: invalid/self rows no longer bubble to the section top; body gaps resolve against visible row midpoints; body drops commit the resolved target.

## 0.2.53

- Fixed the React maximum-update-depth crash caused by scroll-probe dependencies.

## 0.2.52

- Decoupled the 5px thumb from the sidebar quiet-bar tokens so it no longer turns transparent after scrolling.

## 0.2.50

- Added the draggable 5px scrollbar to all dialog scroll surfaces.

## 0.2.49

- Fixed the menu stacking context that painted over dialog scrollbar overlays.

## 0.2.30

- Restored the compact pre-drag dialog geometry and sizing.














































