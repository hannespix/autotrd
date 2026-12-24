/**
 * Rest einer schließenden Order (24.12.) — Verhalten, nicht Quelltext.
 *
 * Vorfall 22.12.: `routeOrder` buchte den ersten Teilfill eines Verkaufs
 * (AGL 13 von 15, CLYM 6 von 33), der Storno des Rests stand noch auf
 * `pending_cancel`, und Alpaca füllte weiter. `fillSync` fand den Rest, aber
 * die Doppelbuchungs-Sperre wies ihn ab, weil die erste Tranche dieselbe
 * Order-Kennung trägt. Das Buch behielt 2 bzw. 27 Stück, der Broker 0 bzw. 6,
 * und die Abgleich-Sperre stoppte alle Einstiege des Kontos.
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
    { uid: 'u1', symbol: 'CLYM', side: 'sell', price: 10, qty, fillPreis: 10, brokerOrderId: 'o1', source: 'engine', assetClass: 'stocks_us',
      ausgefuehrtAt: '2026-12-22T14:46:00.000Z', restStorniert: true, ...extra } as Parameters<typeof executePaperTrade>[0],
    DEFAULT_STRATEGY,
  );

beforeEach(() => {
  buch.user = { wallet: { paperBalance: 1000 } };
  buch.pos = { symbol: 'CLYM', side: 'long', qty: 33, avgEntry: 9, openedAt: '2026-12-15T14:45:00.000Z', broker: true };
  buch.trades = [];
});

describe('Rest einer schließenden Order wird als Differenz gebucht', () => {
  it('der Fall vom 22.12.: 6 von 33 gebucht, 21 folgen → das Buch steht bei 6 wie der Broker', async () => {
    expect((await verkauf(6, { ausgefuehrtAt: '2026-12-22T14:45:35.000Z' })).executed).toBe(true);
    expect(buch.pos).toMatchObject({ qty: 27 });
    expect((await verkauf(21, { restNach: 6 })).executed).toBe(true);
    expect(buch.pos).toMatchObject({ qty: 6 });
    expect(buch.trades.map((t) => t['qty'])).toEqual([6, 21]);
  });

  it('AGL: 13 von 15, Rest 2 → die Position ist ganz zu', async () => {
    buch.pos = { ...buch.pos, qty: 15 };
    await verkauf(13);
    expect((await verkauf(2, { restNach: 13 })).executed).toBe(true);
    expect(buch.pos).toBeNull();
  });

  it('dieselbe Differenz zweimal (paralleler Lauf) wird nur einmal gebucht', async () => {
    await verkauf(6);
    await verkauf(21, { restNach: 6 });
    const kasse = lies(buch.user, 'wallet.paperBalance');
    expect(await verkauf(21, { restNach: 6 })).toMatchObject({ executed: false, reason: 'fill_schon_gebucht' });
    expect(buch.pos).toMatchObject({ qty: 6 });
    expect(lies(buch.user, 'wallet.paperBalance')).toBe(kasse);
  });

  it('ohne restNach bleibt die Doppelbuchungs-Sperre, wie sie war', async () => {
    await verkauf(6);
    expect(await verkauf(21)).toMatchObject({ executed: false, reason: 'fill_schon_gebucht' });
    expect(buch.pos).toMatchObject({ qty: 27 });
  });

  it('eine NEUE Position desselben Symbols wird vom alten Rest nicht verkleinert', async () => {
    await verkauf(6);
    buch.pos = { ...buch.pos, openedAt: '2026-12-22T15:30:00.000Z' }; // gleiche Menge, nur neuer
    expect(await verkauf(21, { restNach: 6 })).toMatchObject({ executed: false, reason: 'fill_schon_gebucht' });
    expect(buch.pos).toMatchObject({ qty: 27 });
  });

  it('nach einer Depot-Übernahme steckt der Rest schon im Buch — nicht noch einmal buchen', async () => {
    await verkauf(6);
    buch.pos = { ...buch.pos, qty: 6 }; // Broker-Bestand übernommen, openedAt bleibt alt
    expect(await verkauf(21, { restNach: 6 })).toMatchObject({ executed: false, reason: 'fill_schon_gebucht' });
    expect(buch.pos).toMatchObject({ qty: 6 });
  });

  it('drei Tranchen hintereinander', async () => {
    await verkauf(6);
    expect((await verkauf(10, { restNach: 6 })).executed).toBe(true);
    expect((await verkauf(11, { restNach: 16 })).executed).toBe(true);
    expect(buch.pos).toMatchObject({ qty: 6 });
  });

  it('ohne Position eröffnet ein Rest nichts', async () => {
    await verkauf(6);
    buch.pos = null;
    expect((await verkauf(21, { restNach: 6 })).executed).toBe(false);
    expect((await verkauf(21, { restNach: 6, openShort: true })).executed).toBe(false);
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
