/**
 * Rest einer schließenden Order (24.12.) — Verhalten, nicht Quelltext.
 *
 * Vorfall 22.12.: `routeOrder` buchte den ersten Teilfill eines Verkaufs, der
 * Storno des Rests stand noch auf `pending_cancel`, und Alpaca füllte weiter.
 * `fillSync` fand den Rest, aber die Doppelbuchungs-Sperre wies ihn ab, weil
 * die erste Tranche dieselbe Order-Kennung trägt. Das Buch behielt Stücke, die
 * der Broker verkauft hatte (Fehlbestand). Mengen und Symbol hier sind erfunden.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Doc = Record<string, unknown>;
const buch: { user: Doc; pos: Doc | null; trades: Doc[] } = { user: {}, pos: null, trades: [] };
const lies = (o: Doc | null, p: string): unknown =>
  p.split('.').reduce<unknown>((x, k) => (x && typeof x === 'object' ? (x as Doc)[k] : undefined), o);
const snap = (d: Doc | null) => ({ exists: d !== null, data: () => d, get: (p: string) => lies(d, p) });

vi.mock('firebase-admin/firestore', () => {
  const posRef = { art: 'pos' };
  const abfrage = (feld: string, wert: unknown, n = Infinity): unknown => ({
    art: 'abfrage', feld, wert, n,
    limit: (k: number) => abfrage(feld, wert, k),
  });
  const userRef = {
    art: 'user',
    collection: (name: string) => ({
      doc: () => (name === 'positions' ? posRef : { art: 'trade', id: `t${buch.trades.length + 1}`, set: async () => undefined, get: async () => snap(null) }),
      where: (feld: string, _op: string, wert: unknown) => abfrage(feld, wert),
    }),
  };
  const tx = {
    get: async (ref: { art: string; feld?: string; wert?: unknown; n?: number }) => {
      if (ref.art === 'user') return snap(buch.user);
      if (ref.art === 'pos') return snap(buch.pos);
      const docs = buch.trades.filter((t) => t[ref.feld!] === ref.wert).slice(0, ref.n);
      return { empty: docs.length === 0, docs: docs.map((d) => snap(d)) };
    },
    delete: () => { buch.pos = null; },
    update: (ref: { art: string }, daten: Doc) => {
      if (ref.art === 'pos') buch.pos = { ...buch.pos, ...daten };
      else buch.user = { ...buch.user, wallet: { paperBalance: daten['wallet.paperBalance'] } };
    },
    set: (ref: { art: string }, daten: Doc) => { if (ref.art === 'trade') buch.trades.push(daten); else buch.pos = daten; },
  };
  return {
    getFirestore: () => ({
      doc: () => userRef,
      collection: () => ({ doc: () => userRef }),
      runTransaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
    }),
    FieldPath: class {},
    FieldValue: { increment: () => 0, delete: () => 0 },
    Timestamp: { now: () => 0 },
  };
});
vi.mock('../src/core/fx.js', async (original) => ({ ...(await original<object>()), fxFelder: async () => ({}) }));

const { executePaperTrade } = await import('../src/core/broker.js');
const { DEFAULT_STRATEGY } = await import('../../shared/src/index.js');

const verkauf = (qty: number, extra: Doc = {}) =>
  executePaperTrade(
    { uid: 'u1', symbol: 'ACME', side: 'sell', price: 10, qty, fillPreis: 10, brokerOrderId: 'o1', source: 'engine', assetClass: 'stocks_us',
      ausgefuehrtAt: '2026-12-22T14:46:00.000Z', restStorniert: true, ...extra } as Parameters<typeof executePaperTrade>[0],
    DEFAULT_STRATEGY,
  );

beforeEach(() => {
  buch.user = { wallet: { paperBalance: 1000 } };
  buch.pos = { symbol: 'ACME', side: 'long', qty: 40, avgEntry: 9, openedAt: '2026-12-15T14:45:00.000Z', broker: true };
  buch.trades = [];
});

describe('Rest einer schließenden Order wird als Differenz gebucht', () => {
  it('erste Tranche gebucht, Rest folgt → das Buch steht wie der Broker', async () => {
    expect((await verkauf(8, { ausgefuehrtAt: '2026-12-22T14:45:35.000Z' })).executed).toBe(true);
    expect(buch.pos).toMatchObject({ qty: 32 });
    expect((await verkauf(25, { restNach: 8 })).executed).toBe(true);
    expect(buch.pos).toMatchObject({ qty: 7 });
    expect(buch.trades.map((t) => t['qty'])).toEqual([8, 25]);
  });

  it('Rest schließt alles: 17 von 20, Rest 3 → die Position ist ganz zu', async () => {
    buch.pos = { ...buch.pos, qty: 20 };
    await verkauf(17);
    expect((await verkauf(3, { restNach: 17 })).executed).toBe(true);
    expect(buch.pos).toBeNull();
  });

  it('dieselbe Differenz zweimal (paralleler Lauf) wird nur einmal gebucht', async () => {
    await verkauf(8);
    await verkauf(25, { restNach: 8 });
    const kasse = lies(buch.user, 'wallet.paperBalance');
    expect(await verkauf(25, { restNach: 8 })).toMatchObject({ executed: false, reason: 'fill_schon_gebucht' });
    expect(buch.pos).toMatchObject({ qty: 7 });
    expect(lies(buch.user, 'wallet.paperBalance')).toBe(kasse);
  });

  it('ohne restNach bleibt die Doppelbuchungs-Sperre, wie sie war', async () => {
    await verkauf(8);
    expect(await verkauf(25)).toMatchObject({ executed: false, reason: 'fill_schon_gebucht' });
    expect(buch.pos).toMatchObject({ qty: 32 });
  });

  it('eine NEUE Position desselben Symbols wird vom alten Rest nicht verkleinert', async () => {
    await verkauf(8);
    buch.pos = { ...buch.pos, openedAt: '2026-12-22T15:30:00.000Z' }; // gleiche Menge, nur neuer
    expect(await verkauf(25, { restNach: 8 })).toMatchObject({ executed: false, reason: 'fill_schon_gebucht' });
    expect(buch.pos).toMatchObject({ qty: 32 });
  });

  it('nach einer Depot-Übernahme steckt der Rest schon im Buch — nicht noch einmal buchen', async () => {
    await verkauf(8);
    buch.pos = { ...buch.pos, qty: 7 }; // Broker-Bestand übernommen, openedAt bleibt alt
    expect(await verkauf(25, { restNach: 8 })).toMatchObject({ executed: false, reason: 'fill_schon_gebucht' });
    expect(buch.pos).toMatchObject({ qty: 7 });
  });

  it('drei Tranchen hintereinander', async () => {
    await verkauf(8);
    expect((await verkauf(12, { restNach: 8 })).executed).toBe(true);
    expect((await verkauf(13, { restNach: 20 })).executed).toBe(true);
    expect(buch.pos).toMatchObject({ qty: 7 });
  });

  it('ohne Position eröffnet ein Rest nichts', async () => {
    await verkauf(8);
    buch.pos = null;
    expect((await verkauf(25, { restNach: 8 })).executed).toBe(false);
    expect((await verkauf(25, { restNach: 8, openShort: true })).executed).toBe(false);
    expect(buch.pos).toBeNull();
  });

  it('Short: der Rest eines Eindeckens wird ebenso gebucht', async () => {
    buch.pos = { ...buch.pos, side: 'short', qty: 10 };
    await verkauf(4, { side: 'buy' });
    expect((await verkauf(5, { side: 'buy', restNach: 4 })).executed).toBe(true);
    expect(buch.pos).toMatchObject({ side: 'short', qty: 1 });
  });
});

describe('Quelltext-Wächter: fillSync reicht den gebuchten Stand durch', () => {
  it('nur schließend und nur, wenn schon eine Tranche gebucht ist', () => {
    const sync = readFileSync(join(import.meta.dirname, '../src/scheduled/fillSync.ts'), 'utf8');
    expect(sync).toContain('...(schliesst && schon > 0 ? { restStorniert: true, restNach: schon } : {}),');
  });
  it('der Nachlauf offener Orders bucht den Rest einer schließenden Order genauso', () => {
    const broker = readFileSync(join(import.meta.dirname, '../src/core/broker.ts'), 'utf8');
    expect(broker).toContain('...(!eroeffnend && gebucht > 0 ? { restStorniert: true, restNach: gebucht } : {}),');
  });
});
