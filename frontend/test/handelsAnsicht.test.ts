/** Trade-Fenster und Positionstabelle: was dort steht, muss auch passieren (02.01.2027). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { kaufVorschau, knopfZustand, maxStueck, schlussVorschau } from '../src/handelsAnsicht.js';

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

describe('kaufVorschau und maxStueck — Sätze je Klasse', () => {
  it('Aktie 0,05 %, Krypto 0,25 % plus Preis-Puffer im schlechtesten Fall', () => {
    expect(kaufVorschau('AAPL', 10, 100)).toMatchObject({ gebuehr: 0.5, gesamt: 1000.5, hoechstens: 1000.5 });
    const k = kaufVorschau('ETH-USD', 10, 1528.63);
    expect(k.gebuehr).toBeCloseTo(38.22, 2);
    expect(k.hoechstens).toBeCloseTo(15401.14, 1);
  });
  it('„Max" schlägt nie Unbezahlbares vor', () => {
    expect(maxStueck('BTC-USD', 702, 88_412)).toBe(0);
    const n = maxStueck('DOGE-USD', 1000, 0.1184);
    expect(kaufVorschau('DOGE-USD', n, 0.1184).hoechstens).toBeLessThanOrEqual(1000);
    expect(kaufVorschau('DOGE-USD', n + 1, 0.1184).hoechstens).toBeGreaterThan(1000);
    expect(maxStueck('AAPL', -50, 100)).toBe(0);
  });
});

describe('knopfZustand — was nichts bewirken kann, ist aus', () => {
  const kauf = kaufVorschau('AAPL', 1, 100);
  it('ohne Position kein Verkaufen, außer Leerverkauf ist erlaubt', () => {
    expect(knopfZustand(undefined, kauf, 1000, false).verkaufenAn).toBe(false);
    expect(knopfZustand(undefined, kauf, 1000, true).verkaufenAn).toBe(true);
    expect(knopfZustand({ side: undefined }, kauf, 1000, false).verkaufenAn).toBe(true);
  });
  it('offener Short: Kaufen heißt Schließen und geht auch ohne Guthaben', () => {
    expect(knopfZustand({ side: 'short' }, kauf, 0, false)).toEqual({ kaufen: 'eindecken', kaufenAn: true, verkaufenAn: false, grund: null });
  });
  it('zu wenig Guthaben sperrt den Kauf und nennt den Grund; ein Verkauf bleibt möglich', () => {
    expect(knopfZustand({ side: undefined }, kauf, 50, false)).toEqual({ kaufen: 'kaufen', kaufenAn: false, verkaufenAn: true, grund: 'guthaben' });
  });
});

describe('angeschlossen', () => {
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
