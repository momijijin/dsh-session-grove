# dsh-session-grove — Wolne grupy

[English](../../README.md) · [简体中文](../../README.zh.md) · **Polski**

`dsh-session-grove` dodaje swobodną warstwę grupowania do paska bocznego DSH Desktop. Pozwala przypisywać sesje z różnych obszarów roboczych do tej samej grupy **bez zmieniania** ich oficjalnej przynależności do obszaru roboczego, dzienników ani pliku `workspace.json` — wtyczka przechowuje własne powiązania osobno.

## Instalacja

Zainstaluj `dsh-session-grove` z **rynku wtyczek DSH (dshmarket)** lub za pomocą CLI:

```bash
dsh plugin add dsh-session-grove
```

Uruchom ponownie DSH Desktop, gdy host o to poprosi. Aktualizacja ze starszego identyfikatora pakietu `dsh-session-groups` nie przenosi danych automatycznie — zobacz [przewodnik migracji](../MIGRATION-0.4.md).

## Najważniejsze funkcje

- **Swobodne zagnieżdżanie grup i przeciąganie**: przełączaj się między oficjalnym widokiem obszarów roboczych a Wolnymi grupami; obsługuje do 8 poziomów zagnieżdżenia, zmianę kolejności i przenoszenie metodą przeciągnij i upuść (w tym powrót na poziom główny), ikony, kolory z palety i własne, zwijanie gałęzi oraz zmianę szerokości paska bocznego.
- **Zarządzanie sesjami między obszarami roboczymi**: łącz sesje z dowolnych obszarów roboczych, twórz nowe sesje wewnątrz grupy, zmieniaj nazwy, archiwizuj, twórz forki i kopiuj Session ID; wyszukuj według tytułu, obszaru roboczego i ścieżki grupy wraz z licznikami stanu w nagłówku.
- **Zamrażanie przez archiwizację**: niezależne stany archiwizacji dla sesji i grup; zarchiwizowanie grupy blokuje strukturę całego poddrzewa w trybie tylko do odczytu, zachowując możliwość otwierania sesji.
- **Wiele profili z podglądem różnic**: utrzymuj różne nazwane układy grup, sprawdzaj przed przełączeniem podgląd różnic tylko do odczytu, cofaj zmiany i archiwizuj nieużywane profile.
- **Inteligentne porządkowanie AI (opcjonalne, domyślnie wyłączone)**: korzysta wyłącznie z `ctx.llm` hosta; kaskadowe drzewo kandydatów z wirtualizacją dla dużych list, tryby Szybki i Głęboki z regulowaną współbieżnością (`1..8`), przypięte potwierdzenie szacunku, edytowalny zwirtualizowany podgląd z wyborem celu na żądanie i bezpiecznym dwuetapowym scalaniem, chronione zastosowanie oraz ścisłe cofanie.
- **19 wbudowanych języków i zlokalizowane opisy**: wszystkie 19 słowników interfejsu jest wbudowanych synchronicznie i na bieżąco podąża za językiem hosta, a strona szczegółów wyświetla natywny plik README.

## Kompatybilność i dane

- **Obsługiwany zakres DSH**: `>=0.2.0-rc.2 <0.4.0`, obejmujący oficjalny **DeepSeek Harness `0.3.0-rc.1`** i **`DSH NEXT 2.0.27-next`** oraz zweryfikowane hosty `0.2.x`.
- **Dane i kopie zapasowe**: rekordy grup są zapisywane w `<dshHome>/storages/` z kopiami `.bak` i atomowym odzyskiwaniem. Oficjalne dane obszarów roboczych i dzienniki sesji nigdy nie są modyfikowane; odinstalowanie zachowuje dane grup.
- **Konfiguracja i sterowanie AI**: wszystkie przełączniki opcjonalne (`diagnostics`, `debugProbe`, `controlApi`, `controlSessions`, `controlDestructive`, `organize`) oraz narzędzie `session_grove_control` są domyślnie wyłączone; operacje destrukcyjne wymagają wyraźnego potwierdzenia.

## Dokumentacja

- [Ilustrowane poradniki (po chińsku)](https://momijijin.github.io/dsh-session-grove-docs-site/)
- [Indeks dokumentacji](../INDEX.md) · [Macierz kompatybilności](../COMPATIBILITY.md) · [Internacjonalizacja (i18n)](../I18N.md) · [Architektura](../ARCHITECTURE.md) · [Przewodnik migracji](../MIGRATION-0.4.md)
- Licencja: MIT
