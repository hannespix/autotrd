# Experimente

Register aller Änderungen an der Handelslogik, die erst gemessen werden.
Kriterien stehen vor den Daten fest und werden nachträglich nicht geändert.
Fehlschläge bleiben stehen.

## Regeln

- Jede Änderung an der Handelslogik läuft zuerst im Schatten. Echte Fehler
  dürfen ohne Schatten behoben werden, wenn ein Test sie vor dem Fix belegt.
- Vor dem Start stehen hier: Hypothese, Messgröße nach Kosten, Mindestmenge,
  Enddatum, Erfolgs- und Abbruchkriterium.
- Höchstens ein neues Experiment gleichzeitig je Messgröße.
- Live nur, wenn alles zutrifft: mindestens 200 ausgewertete Signale über
  mindestens 14 Tage, Daten aus der Zeit nach Festlegung der Regel, nach allen
  Kosten besser als der Stand davor, Vorteil bleibt ohne den besten Tag und
  ohne das beste Symbol, und ein getrennter Kritiker konnte es nicht
  widerlegen. „Nicht handeln" ist ein zulässiges Ergebnis.

## Laufende Messungen (Bestand, aus Code und MILESTONES übernommen)

| Messung | Kriterien (Quelle) | Stand 26.12.2026 | Entscheidung |
|---|---|---|---|
| Sockel ohne Prozent-Marken (Gegenrechnung) | ≥20 Symbol-Wochen aus ≥8 Kalenderwochen, höchstens 10 % ohne Kurse, beide Rechnungen einig (`shared/src/sockelKontrafakt.ts`) | 11 Symbol-Wochen, 3 Kalenderwochen, `zu_wenig` | warten |
| MK2: Positionsgröße auf Equity-Basis | ≥14 Tage, ≥20 Einstiege, Mehr-Investitionsgrad >10 pp, Kollisionen <10 %, Netto nicht schlechter, Owner-Freigabe (MILESTONES, MK) | letzter Scan: 0 Einstiege; die Summe über die Tage ist im öffentlichen Stand nicht ablesbar | warten |
| MK3: Grenzfall-Schattenbuch | n≥40, ≥14 Tage, ≥2 Regime, Profitfaktor nach Kosten ≥1,2, feeShare ≤0,5 (MILESTONES, MK) | nicht gestartet | warten |
| KI-Gewicht | ≥40 wirksame Fälle (`shared/src/kiBewertung.ts`) | 0 wirksame von 636 Fällen | warten |

## Neue Experimente

Am 24.12.2026 wurde keines gestartet. Die Umkehr-Strategie (RSI-2) steht in den
veröffentlichten Zahlen in allen Klassen mit genug Trades im Minus (Kante je
Dollar: US-Aktien −0,86 % bei n=57, Sektor-ETFs −1,35 % bei n=46, Regionen-ETFs
−2,81 % bei n=17, Themen-ETFs −1,12 % bei n=15, Krypto −3,63 % bei n=17). Die
Trades sind keine unabhängigen Fälle, weil mehrere Konten dasselbe Signal
handeln. Zudem war die Ausführung fehlerhaft, siehe unten. Ein Experiment auf
dieser Messung wäre nicht deutbar.

26.12.2026: wieder keines. Seit dem letzten Eintrag gab es nur den
verkürzten Handelstag am 24.12.; an der Lage der Umkehr-Messung ändert das
nichts.

01.01.2027: wieder keines. Die Sockel-Gegenrechnung steht unverändert bei 11
Symbol-Wochen aus 3 Kalenderwochen, das KI-Gewicht bei 0 wirksamen von 651
Fällen; MK2 ist weiter nicht ablesbar, MK3 nicht gestartet. Alle vier: warten.

## Entscheidungen des Owners ohne Schattenphase

**02.01.2027 — Sockel auf S&P-500-Fonds, Konfluenz nur noch Messung, Umkehr
höchstens 40 %.** Kein Experiment, sondern eine Entscheidung nach der
Gesamtprüfung: Die Regel „erst Schatten, dann live" galt hier bewusst nicht,
weil nicht eine neue Kante behauptet, sondern eine unbelegte beendet wird.

- Anlass: US-Aktien im Sockel −2,10 % je eingesetztem Dollar (n=380), das
  Schattenbuch seit 31.10.2026 −15,6 % (11 Trades) gegen −4,0 % beim S&P 500.
  Über 120.000 Konfluenz-Signale lagen vor Kosten bei null.
- Erwartung: Marktrendite auf 60 % des Kontos, keine Kante. Größter Rückgang
  des Index seit 2001: 55 %. Der Trendfilter (24 %) wurde nicht gewählt.
- Vergleich: Das Momentum-Schattenbuch läuft unverändert weiter
  (`meta/momentumBook`). Entschieden wird am **04.01.2028** nach 12 Monaten.
- Zurück zur Rangliste nur, wenn sie bis dahin nach Kosten mindestens
  5 Prozentpunkte vor SPY liegt, der Vorsprung ohne den besten Titel bleibt
  und ein getrennter Kritiker ihn nicht widerlegt.
- Umkehr: Urteil erst ab 200 Signalen an mindestens 60 Handelstagen ab dem
  04.01.2027, je Signaltag geclustert, gegen SPY über dieselben Haltetage.
  Abbruch (nur noch Schatten), wenn die Obergrenze des 80-%-Intervalls
  darunter unter 0 liegt.
- Achtung bei Auswertungen: `quelle: sockel` enthält bis 02.01.2027 die
  Rangliste, danach den Fonds. Nicht zusammenrechnen.
- Die Konfluenz handelt auf keinem Konto mehr, auch nicht die KI-Proben und
  die Gate-Zähler, die an echten Einstiegen hingen. Sie speisen sich ab jetzt
  allein aus dem Schattenbuch.
- Die 40 % sind die Bemessungsgrundlage je Kauf, kein harter Deckel über alle
  Umkehr-Positionen zusammen; bei fallenden Kursen kann der Anteil abweichen.

## Fehlerbehebungen, die Messungen berühren

| Datum | Fehler | Folge für die Messung |
|---|---|---|
| 24.12.2026 | Der Umkehr-Morgenlauf ersetzte einen gültigen Abendplan durch einen älteren, wenn Yahoo die gestrige Kerze nicht lieferte. | Am 23.12. fielen 5 geplante Käufe aus. Für diesen Tag fehlen Trades in der Umkehr-Statistik. |
| 24.12.2026 | Füllte eine schließende Order nach dem ersten Teilfill weiter, buchte `fillSync` den Rest nicht. | Am 22.12. blieben dadurch bei zwei Werten zu viele Stücke im Buch stehen. Verkaufserlös und Ergebnis dieser Stücke fehlen in der Sockel-Statistik. |
| 25.12.2026 | `routeOrder` gab den Rest einer teilgefüllten Verkaufsorder als storniert aus, während der Storno noch lief (#594). | Ursache des Fehlbestands vom 22.12.; ab dem 25.12. wird die Endmenge gebucht. |
| 26.12.2026 | Derselbe Fehler in der Schutz-Stop-Pflege des Scans: Ein teilgefüllter Stop wurde mit der Menge vor dem Storno gebucht, auch wenn danach noch Stücke füllten. | Beim Lesen des Codes gefunden, kein Fall aus dem Betrieb bekannt. Messungen bleiben unverändert. |
| 02.01.2027 | Verkäufe im Momentum- und Sockel-Lauf ohne Kurs wurden auf Konten ohne Broker zum Einstand gebucht (#599). | Der Verlust dieser Trades fehlt in der Sockel-Statistik; wie viele es waren, ist nicht feststellbar. |
| 01.01.2027 | Der Terminkalender führte sechs von 16 FOMC-Terminen falsch und setzte den US-Arbeitsmarktbericht immer auf den ersten Freitag (am 01.01. statt am 08.01.2027). | Keine für den Handel: Der Kalender wird nur angezeigt und in `meta/health` geschrieben. Wer ihn später auswertet, darf `bevorstehend` erst ab diesem Datum verwenden. |
