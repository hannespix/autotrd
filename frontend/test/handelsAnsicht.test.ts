/** Trade-Fenster und Positionstabelle: was dort steht, muss auch passieren (02.01.2027). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { kaufLage, kaufVorschau, knopfZustand, schlussVorschau } from '../src/handelsAnsicht.js';

const lies = (f: string): string => readFileSync(join(import.meta.dirname, '..', 'src', f), 'utf8');
const dashboard = lies('dashboard.ts');
const css = lies('theme.css');

describe('schlussVorschau — der Server schließt immer die ganze Position', () => {
  it('Long: ganze Menge, Gebühr abgezogen, Ergebnis gegen den Einstand', () => {
    const v = schlussVorschau({ symbol: 'AAPL', qty: 5, avgEntry: 280, side: undefined }, 271.3);
    expect(v.menge).toBe(5);
    expect(v.gebuehr).toBeCloseTo(0.678, 3); // 0,05 %, nicht 0,15 %
    expect(v.betrag).toBeCloseTo(1355.82, 2);
    expect(v.ergebnis).toBeCloseTo(-44.18, 2);
  });
  it('Short: Eindecken kostet, Gewinn am fallenden Kurs', () => {
    const v = schlussVorschau({ symbol: 'TSLA', qty: 2, avgEntry: 450, side: 'short' }, 440);
    expect(v.betrag).toBeCloseTo(880.44, 2);
    expect(v.ergebnis).toBeCloseTo(19.56, 2);
  });
});

describe('kaufVorschau — Sätze je Klasse', () => {
  it('Aktie 0,05 %, Krypto 0,25 % plus Preis-Puffer im schlechtesten Fall', () => {
    expect(kaufVorschau('AAPL', 10, 100)).toMatchObject({ gebuehr: 0.5, gesamt: 1000.5, hoechstens: 1000.5 });
    const k = kaufVorschau('ETH-USD', 10, 1528.63);
    expect(k.gebuehr).toBeCloseTo(38.22, 2);
    expect(k.hoechstens).toBeCloseTo(15401.14, 1);
  });
});

describe('knopfZustand — was nichts bewirken kann, ist aus', () => {
  it('ohne Position kein Verkaufen, außer Leerverkauf ist erlaubt', () => {
    expect(knopfZustand(undefined, null, false).verkaufenAn).toBe(false);
    expect(knopfZustand(undefined, null, true).verkaufenAn).toBe(true);
    expect(knopfZustand({}, null, false).verkaufenAn).toBe(true);
  });
  it('offener Short: Kaufen heißt Schließen und geht auch ohne Guthaben', () => {
    expect(knopfZustand({ side: 'short' }, 'guthaben', false)).toEqual({ kaufen: 'eindecken', kaufenAn: true, verkaufenAn: false, grund: null });
  });
  it('Guthaben, Größe und Automatik sperren den Kauf mit Grund; ein Verkauf bleibt möglich', () => {
    expect(knopfZustand({}, 'guthaben', false)).toEqual({ kaufen: 'kaufen', kaufenAn: false, verkaufenAn: true, grund: 'guthaben' });
    expect(knopfZustand({ core: true }, null, false)).toMatchObject({ kaufenAn: false, verkaufenAn: true, grund: 'automatik' });
    expect(knopfZustand({ quelle: 'umkehr' }, null, false).grund).toBe('automatik');
    expect(knopfZustand({ quelle: 'hand' }, null, false).kaufenAn).toBe(true);
  });
  it('kaufLage: Bestand und Kontowert zum aktuellen Kurs', () => {
    const pos = [{ symbol: 'AAPL', qty: 5, avgEntry: 100, openedAt: '' }];
    expect(kaufLage('AAPL', 120, 1000, pos)).toEqual({ bargeld: 1000, wert: 1600, bestandWert: 600 });
    expect(kaufLage('MSFT', 400, 1000, pos)).toEqual({ bargeld: 1000, wert: 1500, bestandWert: 0 });
  });
});

describe('angeschlossen', () => {
  it('Zahlen in der Schreibweise der Sprache — aber nie in Zeichen-Koordinaten (Komma trennt dort die Achsen)', () => {
    expect(dashboard).toContain("const zahlOrt = (): string => (sprachWahl() === 'en' ? 'en-US' : 'de-DE');");
    expect(dashboard).not.toMatch(/fest\([^)]*\b(?:tip|base|c|pa|pb)\.[xy]\b/);
    expect(dashboard).not.toMatch(/\.value = (?:fest|fmtNum|money)\(/); // Eingabefelder brauchen den Punkt
  });
  it('die Handelsanalyse lädt beim Öffnen den gewählten Zeitraum nach, statt nur das Geladene zu beschriften', () => {
    const klick = dashboard.slice(dashboard.indexOf("auf.addEventListener('click'"), dashboard.indexOf("$('anModal').classList.add('show');"));
    expect(klick).toContain('void waehleZeitraum(st.anZeitraum);');
  });
  it('der Verkaufen-Knopf der Positionstabelle fragt nach, Meldungen stehen an der Position', () => {
    expect(dashboard).toContain('positionExit(p, live);');
    expect(dashboard).toMatch(/posAktion\.art === 'frage'\) \{\s+void positionSchliessen\(/);
    // genau EIN Weg schließt — über die Rückfrage
    expect(dashboard.match(/void positionSchliessen\(/g)).toHaveLength(1);
    expect(dashboard).toContain("art: 'fehler', text: serverText(e)");
  });
  it('der Symbol-Steckbrief verdeckt die Rückfrage nicht', () => {
    expect(dashboard).toContain("if (ziel?.closest('[data-exit]')) return null;");
  });
  it('das Trade-Fenster sucht die Position nicht über den Chart-Schalter', () => {
    const i = dashboard.indexOf('function mtRecompute(');
    expect(dashboard.slice(i, i + 3000)).not.toContain('posFuerSymbol(');
  });
  it('.smv lässt Rot und Grün durch; die Depotzeile erscheint nur in der Menü-Ansicht', () => {
    expect(css).toContain('.smv.c-gn { color: var(--gn); } .smv.c-rd { color: var(--rd); }');
    expect(css).toContain('.depot-zeile { display: none; }');
    expect(dashboard).toContain("$('depotZeile').addEventListener('click'");
  });
});
