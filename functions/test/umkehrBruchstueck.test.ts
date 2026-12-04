/**
 * Umkehr-Käufe als Bruchstück, wenn der Platz kleiner ist als ein Stück
 * (Task 46, 04.12.).
 *
 * Befund: Am Abend des 03.12. kamen drei Signale (MSFT, AAPL, WMT), vier
 * Käufe waren in zwei Konten geplant, am Morgen kaufte keins davon — „zu
 * teuer": Das aktive Kapital nach Sockel ist klein, ein Platz (1/10) liegt
 * unter dem Kurs, und `umkehrStueck` rundete auf null. Schon am 23.11.
 * dasselbe. Folge: Signale blieben ungehandelt, und die Strategie, die
 * gerade gemessen wird, verlor ihre Stichproben.
 *
 * Gepinnt wird: Bruchstück NUR unter einem Stück und nur, wo es erlaubt ist;
 * ab einem Stück bleibt es bei ganzen Stücken (Stops brauchen ganze Stücke);
 * ein Ausstieg aus einem Bruchstück scheitert nie an Metadaten.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { verbindungMock, assetMock, unlesbarMock } = vi.hoisted(() => ({ verbindungMock: vi.fn(), assetMock: vi.fn(), unlesbarMock: vi.fn(() => false) }));

vi.mock('firebase-admin/firestore', () => ({ getFirestore: () => ({}), FieldValue: {}, FieldPath: class {}, Timestamp: { now: () => 0 } }));
vi.mock('../src/core/orderRouting.js', async (orig) => ({
  ...((await orig()) as object),
  brokerVerbindung: verbindungMock,
  assetStand: assetMock,
  verbindungUnlesbar: unlesbarMock,
}));

const {
  UMKEHR_BRUCHSTUECK_MIN_ANTEIL,
  UMKEHR_BRUCHSTUECK_MIN_WERT,
  kaufAuftraegeMitGrund,
  teilbareSymbole,
  umkehrSchutzPruefbar,
  umkehrStueck,
} = await import('../src/scheduled/umkehrLauf.js');
const { schliesstBruchstueck } = await import('../src/core/broker.js');

const lies = (...teile: string[]): string => readFileSync(join(import.meta.dirname, '..', 'src', ...teile), 'utf8');
const k = (symbol: string) => ({ symbol, rsi: 5, schluss: 100 }) as never;
const preise: Record<string, number> = { MSFT: 480, AAPL: 280, WMT: 96, XLF: 50, BTC: 90_000 };
const px = (s: string): number | null => preise[s] ?? null;

describe('umkehrStueck mit Bruchstück', () => {
  it('Platz kleiner als ein Stück, teilbar → Bruchstück auf 4 Stellen (abgerundet)', () => {
    expect(umkehrStueck(60, 480, 'stocks_us', true)).toBe(0.125);
    expect(umkehrStueck(100, 280, 'stocks_us', true)).toBe(0.3571);
    // nie mehr als der Zielbetrag: 0,3571 × 280 = 99,99 ≤ 100
    expect(0.3571 * 280).toBeLessThanOrEqual(100);
  });

  it('nicht teilbar (oder ohne Angabe) → wie bisher null', () => {
    expect(umkehrStueck(60, 480, 'stocks_us')).toBe(0);
    expect(umkehrStueck(60, 480, 'stocks_us', false)).toBe(0);
  });

  it('wo ein ganzes Stück passt, ändert `teilbar` NICHTS — auch der Mindestwert gilt nur für Bruchstücke', () => {
    expect(umkehrStueck(130, 50, 'etf_sectors')).toBe(2);
    expect(umkehrStueck(130, 50, 'etf_sectors', false)).toBe(2);
    // 2 Stück à 2 $ = 4 $ liegt unter dem Bruchstück-Mindestwert, bleibt aber ein erlaubter Kauf ganzer Stücke
    expect(umkehrStueck(5, 2, 'etf_sectors')).toBe(2);
    expect(umkehrStueck(5, 2, 'etf_sectors', true)).toBe(2);
  });

  it('ab einem ganzen Stück bleibt es bei GANZEN Stücken — auch wenn teilbar', () => {
    expect(umkehrStueck(130, 50, 'etf_sectors', true)).toBe(2); // 2,6 → 2, nicht 2,6
    expect(umkehrStueck(480, 480, 'stocks_us', true)).toBe(1);
    expect(umkehrStueck(479.99, 480, 'stocks_us', true)).toBeLessThan(1); // knapp darunter: Bruchstück
    expect(umkehrStueck(479.99, 480, 'stocks_us', true)).toBeGreaterThan(0.99);
  });

  it('Staub wird nicht gekauft: unter dem Mindestwert → null', () => {
    expect(UMKEHR_BRUCHSTUECK_MIN_WERT).toBe(10);
    expect(umkehrStueck(UMKEHR_BRUCHSTUECK_MIN_WERT - 0.01, 480, 'stocks_us', true)).toBe(0);
    expect(umkehrStueck(UMKEHR_BRUCHSTUECK_MIN_WERT, 480, 'stocks_us', true)).toBeGreaterThan(0);
  });

  it('Krypto und kaputte Eingaben unverändert', () => {
    expect(umkehrStueck(900, 90_000, 'crypto', false)).toBe(0.01);
    expect(umkehrStueck(0, 480, 'stocks_us', true)).toBe(0);
    expect(umkehrStueck(60, 0, 'stocks_us', true)).toBe(0);
    expect(umkehrStueck(Number.NaN, 480, 'stocks_us', true)).toBe(0);
    expect(umkehrStueck(60, Number.NaN, 'stocks_us', true)).toBe(0);
  });
});

describe('kaufAuftraegeMitGrund mit teilbar (der 04.12.)', () => {
  const geplant = [k('MSFT'), k('AAPL'), k('WMT')];

  it('ohne `teilbar` unverändert: alle drei zu teuer', () => {
    const r = kaufAuftraegeMitGrund(geplant, px, 1_000, 60, 10);
    expect(r.auftraege).toEqual([]);
    expect(r.zuTeuer).toBe(3);
  });

  it('mit `teilbar` kauft der Lauf drei Bruchstücke statt nichts', () => {
    const r = kaufAuftraegeMitGrund(geplant, px, 1_000, 60, 10, { teilbar: () => true });
    expect(r.zuTeuer).toBe(0);
    expect(r.auftraege.map((a) => [a.symbol, a.qty])).toEqual([['MSFT', 0.125], ['AAPL', 0.2142], ['WMT', 0.625]]);
    for (const a of r.auftraege) expect(a.qty * a.preis).toBeLessThanOrEqual(60);
  });

  it('nur das erlaubte Symbol wird Bruchstück, die anderen bleiben „zu teuer"', () => {
    const r = kaufAuftraegeMitGrund(geplant, px, 1_000, 60, 10, { teilbar: (s) => s === 'WMT' });
    expect(r.auftraege.map((a) => a.symbol)).toEqual(['WMT']);
    expect(r.zuTeuer).toBe(2);
  });

  it('das Bargeld wird auch von Bruchstücken verbraucht und bleibt der Deckel', () => {
    // 40 $ Bargeld, Zielwert 60: Erstes Bruchstück nimmt ~39,2 (98 % von 40), danach ist nichts mehr da.
    const r = kaufAuftraegeMitGrund(geplant, px, 40, 60, 10, { teilbar: () => true });
    expect(r.auftraege).toHaveLength(1);
    expect(r.auftraege[0]!.qty * r.auftraege[0]!.preis).toBeLessThanOrEqual(40 * 0.98 + 1e-9);
    expect(r.keinBargeld + r.zuTeuer).toBe(2);
  });

  it('Runde 1, N2: kein Staub-Platz — ein Bruchstück unter einem Viertel des Zielbetrags wird nicht gekauft', () => {
    expect(UMKEHR_BRUCHSTUECK_MIN_ANTEIL).toBe(0.25);
    // Ziel 60, Bargeld 12 → Bruchstück wäre 11,76 $ (≥ 10 $ Mindestwert, aber < 15 $ = 25 % des Ziels)
    const r = kaufAuftraegeMitGrund([k('MSFT')], px, 12, 60, 10, { teilbar: () => true });
    expect(r.auftraege).toEqual([]);
    expect(r.keinBargeld).toBe(1);
    // genau an der Grenze (15 $) wird gekauft
    const ok = kaufAuftraegeMitGrund([k('MSFT')], px, 15.5, 60, 10, { teilbar: () => true });
    expect(ok.auftraege).toHaveLength(1);
    // ganze Stücke sind vom Staub-Filter unberührt (2 Stück à 2 $ bei Ziel 100)
    expect(kaufAuftraegeMitGrund([k('XLF')], () => 2, 1000, 5, 10, { teilbar: () => true }).auftraege).toEqual([{ symbol: 'XLF', qty: 2, preis: 2 }]);
  });

  it('Plätze und Klumpen gelten weiter: ein Bruchstück belegt einen Platz', () => {
    const r = kaufAuftraegeMitGrund(geplant, px, 1_000, 60, 2, { teilbar: () => true });
    expect(r.auftraege).toHaveLength(2);
    expect(r.keinPlatz).toBe(1);
  });
});

describe('teilbareSymbole', () => {
  beforeEach(() => {
    verbindungMock.mockReset();
    assetMock.mockReset();
    unlesbarMock.mockReset();
    unlesbarMock.mockReturnValue(false);
  });
  const bekannt = (fractionable: boolean, tradable = true) => ({ art: 'bekannt', asset: { symbol: 'X', tradable, fractionable } });

  it('Konto ohne Broker (reines Papier): Bruchstücke sind frei — außer Krypto', async () => {
    verbindungMock.mockResolvedValue(null);
    const s = await teilbareSymbole('u1', ['MSFT', 'AAPL', 'BTC-USD']);
    expect([...s].sort()).toEqual(['AAPL', 'MSFT']);
    expect(assetMock).not.toHaveBeenCalled();
  });

  it('Konto mit Broker: nur, was Alpaca als teilbar UND handelbar meldet', async () => {
    verbindungMock.mockResolvedValue({ mode: 'paper', schluessel: {} });
    assetMock.mockImplementation(async (_v: unknown, sym: string) =>
      sym === 'MSFT' ? bekannt(true) : sym === 'AAPL' ? bekannt(false) : sym === 'WMT' ? bekannt(true, false) : { art: 'unklar' });
    const s = await teilbareSymbole('u1', ['MSFT', 'AAPL', 'WMT', 'XYZ']);
    expect([...s]).toEqual(['MSFT']);
  });

  it('Metadaten nicht erreichbar → kein Bruchstück (eine Prüfung erzwingt nie eine Order)', async () => {
    verbindungMock.mockResolvedValue({ mode: 'paper', schluessel: {} });
    assetMock.mockRejectedValue(new Error('netz'));
    expect((await teilbareSymbole('u1', ['MSFT'])).size).toBe(0);
  });

  it('Verbindung nicht ermittelbar (Fehler) → kein Bruchstück, KEIN „Papier-Konto"-Schluss', async () => {
    verbindungMock.mockRejectedValue(new Error('firestore'));
    expect((await teilbareSymbole('u1', ['MSFT'])).size).toBe(0);
    expect(assetMock).not.toHaveBeenCalled();
  });

  it('Runde 1, M1: `brokerVerbindung` WIRFT nie — bei Lesefehler liefert es null und setzt den Merker → kein „reines Papier"', async () => {
    verbindungMock.mockResolvedValue(null);
    unlesbarMock.mockReturnValue(true);
    expect((await teilbareSymbole('u1', ['MSFT', 'AAPL'])).size).toBe(0);
    expect(unlesbarMock).toHaveBeenCalledWith('u1');
    // dieselbe null-Antwort OHNE Merker ist ein echtes Papier-Konto
    unlesbarMock.mockReturnValue(false);
    expect((await teilbareSymbole('u1', ['MSFT'])).size).toBe(1);
  });

  it('nichts zu fragen → keine Verbindung geholt', async () => {
    expect((await teilbareSymbole('u1', [])).size).toBe(0);
    expect((await teilbareSymbole('u1', ['BTC-USD'])).size).toBe(0);
    expect(verbindungMock).not.toHaveBeenCalled();
  });
});

describe('Ausstieg aus einem Bruchstück wird nie verhindert', () => {
  it('schliesstBruchstueck: nur schließend und nur bei gebrochener Menge', () => {
    expect(schliesstBruchstueck(true, 0.4172)).toBe(true);
    expect(schliesstBruchstueck(true, 2.5)).toBe(true);
    expect(schliesstBruchstueck(true, 3)).toBe(false);
    expect(schliesstBruchstueck(false, 0.4)).toBe(false); // Einstieg: Metadaten entscheiden
    expect(schliesstBruchstueck(true, null)).toBe(false);
    expect(schliesstBruchstueck(true, undefined)).toBe(false);
    expect(schliesstBruchstueck(true, 0)).toBe(false);
    expect(schliesstBruchstueck(true, Number.NaN)).toBe(false);
  });

  it('executeTrade ordert Ausstiege aus Bruchstücken auch bei fehlenden Asset-Metadaten', () => {
    const broker = lies('core', 'broker.ts');
    expect(broker).toContain('|| schliesstBruchstueck(schliesst, position?.qty);');
  });
});

describe('Schutz-Runde und Verdrahtung', () => {
  const p = { broker: true, side: 'long', avgEntry: 50, quelle: 'umkehr', qty: 7 } as never;

  it('Unter einem ganzen Stück gibt es keinen Broker-Stop — die Schutz-Runde lässt solche Positionen aus', () => {
    expect(umkehrSchutzPruefbar(p, 51, 'etf_sectors')).toBe(true);
    expect(umkehrSchutzPruefbar({ ...(p as object), qty: 0.4 } as never, 51, 'etf_sectors')).toBe(false);
    expect(umkehrSchutzPruefbar({ ...(p as object), qty: 1 } as never, 51, 'etf_sectors')).toBe(true);
  });

  it('der Lauf übergibt das Flag NUR für Bruchstücke außerhalb von Krypto, und fragt die Teilbarkeit nur wo nötig', () => {
    const lauf = lies('scheduled', 'umkehrLauf.ts');
    expect(lauf).toContain("...(a.qty < 1 && klasse !== 'crypto' ? { bruchstueckErlaubt: true } : {}),");
    // Runde 1, N1: gefragt wird nach dem Kurs, NICHT nach dem Anfangs-Bargeld (es sinkt beim Durchlauf)
    expect(lauf).toContain('return px !== null && px > UMKEHR_BRUCHSTUECK_MIN_WERT;');
    expect(lauf).toContain('teilbar: (sym) => teilbarSet.has(sym),');
  });

  it('die Papier-Buchung erlaubt Bruchstücke nur mit dem Flag — der Short-Zweig bleibt bei ganzen Stücken', () => {
    const broker = lies('core', 'broker.ts');
    expect(broker.split("const fractional = cls === 'crypto' || req.bruchstueckErlaubt === true;").length - 1).toBe(1);
    expect(broker.split("const fractional = cls === 'crypto';").length - 1).toBe(1); // Short-Eröffnung unverändert
  });
});
