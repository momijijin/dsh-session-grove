# dsh-session-grove

[English](README.md) · [简体中文](README.zh.md) · [繁體中文](docs/readme/README.zh-Hant.md) · [日本語](docs/readme/README.ja.md) · [한국어](docs/readme/README.ko.md) · [Deutsch](docs/readme/README.de.md) · [Français](docs/readme/README.fr.md) · [Español](docs/readme/README.es.md) · [Português](docs/readme/README.pt.md) · [Italiano](docs/readme/README.it.md) · [Nederlands](docs/readme/README.nl.md) · [Polski](docs/readme/README.pl.md) · [Русский](docs/readme/README.ru.md) · [Türkçe](docs/readme/README.tr.md) · [Tiếng Việt](docs/readme/README.vi.md) · [ไทย](docs/readme/README.th.md) · [Bahasa Indonesia](docs/readme/README.id.md) · [हिन्दी](docs/readme/README.hi.md) · [العربية](docs/readme/README.ar.md)

A free-form grouping layer over the DSH Desktop workspace/session sidebar. Sessions from different workspaces can be assigned to the same group **without changing** their official workspace membership, logs or `workspace.json`; the plugin stores a separate group assignment.

- grouping changes only this plugin's record and where a session appears in the Free Groups view;
- official workspace membership, the workspace registry and session logs are never changed;
- session titles and archive state change only through explicit user actions or the opt-in `controlSessions` API;
- `workspace.json` is never written.

## Overview & Compatibility

**Illustrated guides (Chinese): <https://momijijin.github.io/dsh-session-grove-docs-site/>**

The site covers installation and the 60-second start, groups, session assignment, profiles, search, header status, settings/AI control, data and backups, FAQ and per-version update notes. The same entry is linked from the first-run hint/card and from the plugin settings page.

- Current version: **0.4.0-beta.68** (2026-12-15 release-prep batch; latest local release boundary **v0.4.0-beta.67**, 2026-12-14; latest remote published release **v0.4.0-beta.66**, 2026-11-16)
- DSH compatibility range: `>=0.2.0-rc.2 <0.4.0` (`peerDependencies["@deepseek-ai/dsh-home-paths"]`: `>=0.2.1-rc.2 <0.4.0`); supports **Official DeepSeek Harness `0.3.0-rc.2`** and **`DSH NEXT 2.0.28-next`** (`0.3.0-rc.2`, via the `dsh-0.3` adapter), plus verified `0.2.x` hosts (community DSH Desktop Stable 2.0.18 / `0.2.1-rc.2`, DSH Desktop 0.14.0 / `0.2.2-rc.1`, official DeepSeek Harness desktop 0.2.2.0 / `0.2.2-rc.1`) — see [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)
- Not supported: community DSH Desktop Beta and unverified future breaking channels outside `>=0.2.0-rc.2 <0.4.0`
- CI runs the Node-level gate on Ubuntu, Windows and macOS; the real DSH UI has been verified on Windows only
- **19 built-in locales** (633 UI keys) synchronously bundled into minified single-file `lib/client.js` (zero `require.async`), following the host language live with no plugin-level language switch, plus 19 localized plugin READMEs wired via DSH `meta.detail` (with `zh-TW`/`zh-HK`/`zh-MO` regional pointers to Traditional Chinese) — see [docs/I18N.md](docs/I18N.md)
- License: MIT

## Install

1. Install `dsh-session-grove` from the **DSH Plugin Marketplace (dshmarket)** or via CLI:
   ```bash
   dsh plugin add dsh-session-grove
   ```
   Restart DSH Desktop when the host asks.
2. Manage updates through the DSH Plugin Marketplace / plugin manager; the plugin does not self-update.
3. Upgrading from the legacy `dsh-session-groups` package identity does not migrate data automatically — see [docs/MIGRATION-0.4.md](docs/MIGRATION-0.4.md).

Local tarball installs are maintainer/debug paths only; see [docs/RELEASE.md](docs/RELEASE.md).

## Quick start

1. Open **Free Groups** from the grid icon in the workspace header. The first launch shows a one-time hint linking the documentation.
2. Create a group.
3. Drag sessions from any workspace into it; drag group headers to reorder or nest them (up to 8 levels).
4. Drag a session out of a group to return it to Ungrouped.

## Core features

- **Free-form nested groups & drag-and-drop**: switch between the official workspace view and Free Groups; create, rename, pick icons and palette/custom colors, reorder or reparent by drag (up to 8 levels, or move back to root), collapse, delete with a destination picker, and drag-resize the sidebar.
- **Cross-workspace sessions**: assign sessions across workspaces, create new sessions inside a group, open/rename/archive, fork into the same group, and Copy Session ID; search across titles, workspaces and group paths; track running/waiting/unread header counters.
- **Archive freeze**: independent session and group archive tri-states; archiving a group freezes its recursive subtree as structurally read-only while keeping its sessions openable.
- **Named Profiles**: maintain multiple group presets, inspect a read-only difference preview before switching, undo a switch, and archive unused profiles.
- **Optional Smart Organize** (default off, host `ctx.llm` only): cascading tri-state candidate tree across ungrouped and active custom groups (virtualized for large catalogs), Quick/Deep modes with configurable multi-way concurrency (`1..8`), pinned inline estimate confirmation, live in-flight & sub-stage progress, editable virtualized preview with on-demand target picker, safe two-step group merge and keep-in-place separation, single guarded Apply and strict Undo.
- **Optional AI control**: expose the host-native `session_grove_control` tool (all gates off by default).
- **19 built-in locales & localized detail pages**: live host-language sync (including RTL support for Arabic) and native READMEs across all 19 languages.

## Configuration

The **Plugins → dsh-session-grove** page starts with a documentation card and six opt-in switches: `diagnostics`, `debugProbe`, `controlApi`, `controlSessions`, `controlDestructive`, `organize` (all off by default). Every switch includes an info tooltip explaining its behavior and security impact; destructive control requires explicit confirmation. Full details: [Settings & AI control](https://momijijin.github.io/dsh-session-grove-docs-site/2026/11/12/设置与%20AI%20控制/).

## Data & Backup

Group records live under `<dshHome>/storages/` (`dsh-session-grove.json`, the profile registry and one directory per named profile), with `.bak` copy-first atomic recovery and quarantine files. Official workspace/session data is never written. Uninstalling restores the shipped view while preserving group data for a later reinstall. Full details: [Data, backup and recovery](https://momijijin.github.io/dsh-session-grove-docs-site/2026/11/12/数据、备份与恢复/) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Known limitations

- header counters include only explicitly grouped or explicitly ungrouped sessions;
- view, collapsed and dialog state are per window; cross-window conflicts return 409 and adopt/refresh confirmed server state rather than live-merging edits;
- the active profile is global to the DSH instance;
- AI control can read and write a selected profile but cannot activate one;
- search returns at most 20 matches;
- Smart Organize virtualizes large candidate trees and preview lists (>80 items); sidebar collapsed subtrees are still built by `buildRenderTree`.

## Documentation & Development

- Documentation index: [docs/INDEX.md](docs/INDEX.md)
- Compatibility matrix: [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)
- Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Internationalization: [docs/I18N.md](docs/I18N.md)
- Migration from `0.3` / `dsh-session-groups`: [docs/MIGRATION-0.4.md](docs/MIGRATION-0.4.md)
- Test matrix & release notes: [docs/TEST-MATRIX.md](docs/TEST-MATRIX.md), [docs/release-notes/](docs/release-notes/), [GitHub Releases](https://github.com/momijijin/dsh-session-grove/releases)

```powershell
npm run check:style
npm test
npm run build
npm run check:lib
npm run check:ui
npm run check:coverage
npm run check:release
```

## License

MIT. See [LICENSE](LICENSE).
