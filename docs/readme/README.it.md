# dsh-session-grove — Gruppi liberi

[English](../../README.md) · [简体中文](../../README.zh.md) · **Italiano**

`dsh-session-grove` aggiunge un livello di raggruppamento libero alla barra laterale di DSH Desktop. Consente di riunire nello stesso gruppo sessioni appartenenti a spazi di lavoro diversi **senza modificare** la loro appartenenza ufficiale, i log o `workspace.json`: il plugin conserva le proprie associazioni separatamente.

## Installazione

Installa `dsh-session-grove` dal **marketplace dei plugin DSH (dshmarket)** oppure tramite CLI:

```bash
dsh plugin add dsh-session-grove
```

Riavvia DSH Desktop quando richiesto dall'host. Il passaggio dal precedente identificativo `dsh-session-groups` non migra automaticamente i dati: consulta la [guida alla migrazione](../MIGRATION-0.4.md).

## Funzionalità principali

- **Gruppi annidati liberi e drag-and-drop**: passa facilmente dalla vista ufficiale degli spazi di lavoro a Gruppi liberi; supporta fino a 8 livelli di annidamento, riordino e spostamento tramite trascinamento (incluso il ritorno al livello radice), icone e colori personalizzati, compressione dei rami e ridimensionamento della barra laterale.
- **Gestione sessioni tra più spazi di lavoro**: assegna sessioni di spazi diversi allo stesso gruppo, crea nuove sessioni direttamente in un gruppo, rinomina, archivia, esegui fork e copia il Session ID; cerca per titolo, spazio di lavoro o percorso di gruppo con contatori di stato nell'intestazione.
- **Blocco tramite archiviazione**: stati di archiviazione indipendenti per sessioni e gruppi; archiviare un gruppo rende strutturalmente in sola lettura l'intero sottoalbero mantenendo le sessioni accessibili.
- **Profili multipli con anteprima differenze**: gestisci più configurazioni di gruppi con nome, esamina un'anteprima in sola lettura prima di cambiare profilo, annulla il cambio e archivia i profili non più usati.
- **Organizzazione intelligente con IA (opzionale, disattivata di default)**: usa esclusivamente `ctx.llm` dell'host; albero candidati a cascata virtualizzato per elenchi estesi, modalità Rapida e Approfondita con concorrenza configurabile (`1..8`), barra di conferma stima fissata in basso, anteprima modificabile virtualizzata con selettore destinazione su richiesta e unione sicura in due passaggi, applicazione protetta e annullamento rigoroso.
- **19 lingue integrate e pagine di dettaglio localizzate**: tutti i 19 dizionari UI sono inclusi in modo sincrono e seguono in tempo reale la lingua dell'host, affiancati da 19 README nativi.

## Compatibilità e dati

- **Intervallo DSH supportato**: `>=0.2.0-rc.2 <0.4.0`, compatibile con **DeepSeek Harness ufficiale `0.3.0-rc.2`** e **`DSH NEXT 2.0.28-next`**, oltre agli host `0.2.x` verificati.
- **Dati e backup**: i dati dei gruppi risiedono in `<dshHome>/storages/` con backup `.bak` e ripristino atomico. I dati ufficiali degli spazi di lavoro e i log delle sessioni non vengono mai scritti; la disinstallazione mantiene intatti i dati dei gruppi.
- **Configurazione e controllo IA**: tutti gli interruttori opzionali (`diagnostics`, `debugProbe`, `controlApi`, `controlSessions`, `controlDestructive`, `organize`) e lo strumento `session_grove_control` sono spenti per impostazione predefinita; le operazioni distruttive richiedono conferma esplicita.

## Documentazione

- [Guide illustrate (in cinese)](https://momijijin.github.io/dsh-session-grove-docs-site/)
- [Indice documentazione](../INDEX.md) · [Matrice di compatibilità](../COMPATIBILITY.md) · [Internazionalizzazione (i18n)](../I18N.md) · [Architettura](../ARCHITECTURE.md) · [Guida alla migrazione](../MIGRATION-0.4.md)
- Licenza: MIT
