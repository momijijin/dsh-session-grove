# dsh-session-grove — Freie Gruppen

[English](../../README.md) · [简体中文](../../README.zh.md) · **Deutsch**

`dsh-session-grove` ergänzt die Seitenleiste von DSH Desktop um eine flexible Gruppierungsebene. Sitzungen aus verschiedenen Arbeitsbereichen lassen sich derselben Gruppe zuordnen, **ohne** ihre offizielle Arbeitsbereichszugehörigkeit, Sitzungsprotokolle oder `workspace.json` zu verändern — das Plugin pflegt dafür eine eigene, getrennte Zuordnung.

## Installation

Installieren Sie `dsh-session-grove` über den **DSH-Plugin-Marktplatz (dshmarket)** oder direkt per CLI:

```bash
dsh plugin add dsh-session-grove
```

Starten Sie DSH Desktop neu, sobald der Host dazu auffordert. Beim Wechsel vom früheren Paketnamen `dsh-session-groups` erfolgt keine automatische Datenmigration; Hinweise zur manuellen Übernahme finden Sie in der [Migrationsanleitung](../MIGRATION-0.4.md).

## Kernfunktionen

- **Frei verschachtelbare Gruppen & Drag-and-Drop**: Wechseln Sie jederzeit zwischen der offiziellen Arbeitsbereichsansicht und „Freie Gruppen“. Unterstützt bis zu 8 Verschachtelungsebenen, Umsortieren und Verschieben per Drag-and-Drop (einschließlich Rückverschiebung auf die oberste Ebene), Icons, Farbpaletten/Wunschfarben, Einklappen sowie stufenlose Breitenanpassung der Seitenleiste.
- **Arbeitsbereichsübergreifende Sitzungen**: Ordnen Sie Sitzungen aus beliebigen Arbeitsbereichen gemeinsam zu, legen Sie neue Sitzungen direkt in einer Gruppe an, benennen oder archivieren Sie sie, erstellen Sie Forks oder kopieren Sie die Session-ID. Inklusive Suche über Titel, Arbeitsbereiche und Gruppenpfade sowie Statuszählern in der Kopfzeile.
- **Archiv-Sperre gegen versehentliche Änderungen**: Unabhängige Archivzustände für Sitzungen und Gruppen; das Archivieren einer Gruppe friert deren gesamten Teilbaum strukturell schreibgeschützt ein, während alle enthaltenen Sitzungen weiterhin geöffnet werden können.
- **Mehrere Profile mit Differenzvorschau**: Verwalten Sie benannte Gruppenkonfigurationen, prüfen Sie vor dem Wechsel eine schreibgeschützte Differenzvorschau, machen Sie Wechsel rückgängig oder archivieren Sie ungenutzte Profile.
- **KI-Smart-Organize (optional, standardmäßig deaktiviert)**: Läuft ausschließlich über das Host-Interface `ctx.llm`. Bietet einen kaskadierenden Auswahlbaum mit Virtualisierung für große Bestände, Schnell- und Tiefenmodus mit konfigurierbarer Parallelität (`1..8`), fixierte Schätzungsbestätigung, bearbeitbare virtualisierte Vorschau mit On-Demand-Zielauswahl und sicherem zweistufigem Zusammenführen, abgesichertes Anwenden sowie striktes Rückgängigmachen.
- **19 integrierte Sprachen & lokalisierte Detailseiten**: Alle 19 UI-Sprachen sind synchron eingebettet und folgen der Host-Sprache live; zusätzlich stehen 19 muttersprachliche README-Detailseiten bereit.

## Kompatibilität & Datenschutz

- **Unterstützter DSH-Bereich**: `>=0.2.0-rc.2 <0.4.0` — vollständig kompatibel mit dem offiziellen **DeepSeek Harness `0.3.0-rc.1`** und **`DSH NEXT 2.0.27-next`** sowie verifizierten `0.2.x`-Hosts.
- **Daten & Sicherungen**: Gruppendaten liegen unter `<dshHome>/storages/` mit `.bak`-Sicherungen und atomarer Wiederherstellung. Offizielle Arbeitsbereichs- und Sitzungsdateien bleiben unberührt; bei einer Deinstallation bleiben die Gruppendaten erhalten.
- **Konfiguration & KI-Steuerung**: Alle Opt-in-Schalter (`diagnostics`, `debugProbe`, `controlApi`, `controlSessions`, `controlDestructive`, `organize`) sowie das Tool `session_grove_control` sind standardmäßig deaktiviert; destruktive Aktionen erfordern eine ausdrückliche Bestätigung.

## Dokumentation

- [Bebilderte Anleitung (Chinesisch)](https://momijijin.github.io/dsh-session-grove-docs-site/)
- [Dokumentationsindex](../INDEX.md) · [Kompatibilitätsmatrix](../COMPATIBILITY.md) · [Internationalisierung (i18n)](../I18N.md) · [Architektur](../ARCHITECTURE.md) · [Migrationsanleitung](../MIGRATION-0.4.md)
- Lizenz: MIT
