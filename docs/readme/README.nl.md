# dsh-session-grove — Vrije groepen

[English](../../README.md) · [简体中文](../../README.zh.md) · **Nederlands**

`dsh-session-grove` voegt een flexibel groeperingsniveau toe aan de zijbalk van DSH Desktop. Je kunt sessies uit verschillende werkruimtes in dezelfde groep plaatsen **zonder** hun officiële werkruimtetoewijzing, logboeken of `workspace.json` te wijzigen — de plug-in slaat de groepsindeling afzonderlijk op.

## Installatie

Installeer `dsh-session-grove` via de **DSH-plug-inmarktplaats (dshmarket)** of via de CLI:

```bash
dsh plugin add dsh-session-grove
```

Herstart DSH Desktop zodra de host daarom vraagt. Bij een overstap vanaf het oudere pakket `dsh-session-groups` worden gegevens niet automatisch gemigreerd; zie de [migratiegids](../MIGRATION-0.4.md).

## Belangrijkste functies

- **Vrij geneste groepen en slepen-en-neerzetten**: schakel moeiteloos tussen de officiële werkruimteweergave en Vrije groepen; ondersteunt tot 8 niveaus diep nesten, herschikken en verplaatsen via slepen (ook terug naar het hoofdniveau), pictogrammen, kleurenpalet/eigen kleuren, inklappen en het aanpassen van de zijbalkbreedte.
- **Werkruimte-overstijgend sessiebeheer**: bundel sessies uit verschillende werkruimtes, maak nieuwe sessies direct in een groep aan, hernoem, archiveer, maak een fork of kopieer de Session ID; zoek op titel, werkruimte en groepspad met statustellers in de kopbalk.
- **Archiefvergrendeling**: afzonderlijke archiefstatussen voor sessies en groepen; het archiveren van een groep bevriest de volledige substructuur als alleen-lezen, terwijl de sessies gewoon te openen blijven.
- **Meerdere profielen met verschilvoorbeeld**: beheer meerdere benoemde groepsindelingen, bekijk een alleen-lezen verschilvoorbeeld vóór het wisselen, maak een wissel ongedaan en archiveer ongebruikte profielen.
- **AI Slim ordenen (optioneel, standaard uit)**: werkt uitsluitend via `ctx.llm` van de host; trapsgewijze kandidatenboom met virtualisatie voor grote aantallen, Snel- en Diep-modus met instelbare gelijktijdigheid (`1..8`), vastgezette schattingsbevestiging, bewerkbaar gevirtualiseerd voorbeeld met doelkiezer op aanvraag en veilige samenvoeging in twee stappen, beveiligde toepassing en strikt ongedaan maken.
- **19 ingebouwde talen & gelokaliseerde detailpagina's**: alle 19 UI-talen zijn synchroon gebundeld en volgen de hosttaal direct, inclusief 19 vertaalde README's.

## Compatibiliteit en gegevens

- **Ondersteund DSH-bereik**: `>=0.2.0-rc.2 <0.4.0`, geschikt voor officiële **DeepSeek Harness `0.3.0-rc.1`** en **`DSH NEXT 2.0.27-next`**, plus geverifieerde `0.2.x`-hosts.
- **Gegevens en back-ups**: groepsbestanden staan in `<dshHome>/storages/` met `.bak`-back-ups en atomisch herstel. Officiële werkruimte- en sessiebestanden worden nooit gewijzigd; bij verwijderen blijven je groepsgegevens bewaard.
- **Instellingen en AI-bediening**: alle opt-in schakelaars (`diagnostics`, `debugProbe`, `controlApi`, `controlSessions`, `controlDestructive`, `organize`) en de tool `session_grove_control` staan standaard uit; destructieve acties vereisen expliciete bevestiging.

## Documentatie

- [Geïllustreerde gidsen (Chinees)](https://momijijin.github.io/dsh-session-grove-docs-site/)
- [Documentatie-index](../INDEX.md) · [Compatibiliteitsmatrix](../COMPATIBILITY.md) · [Internationalisatie (i18n)](../I18N.md) · [Architectuur](../ARCHITECTURE.md) · [Migratiegids](../MIGRATION-0.4.md)
- Licentie: MIT
