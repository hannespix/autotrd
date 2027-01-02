/**
 * Sockel = S&P-500-Fonds (Owner 02.01.2027). Geprüft am echten
 * `rebalanceCoreSleeve` mit Attrappen für Firestore und Broker — die teuren
 * Fehler sitzen im Ablauf: verkauft, aber nicht gekauft; auf Kredit gekauft;
 * eine Woche lang in Bargeld vergessen.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_STRATEGY, SOCKEL_SYMBOL, SOCKEL_ZIEL, SOCKEL_ZIEL_VERSION, type Position } from '../../shared/src/index.js';

type D = Record<string, unknown>;
const W = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  cash: 0,
  positionen: new Map<string, Record<string, unknown>>(),
  state: {} as Record<string, unknown>,
  orders: [] as Array<Record<string, unknown>>,
  hatBroker: false,
  kaufGeht: true,
  verkaufGrund: '',
  fuelltHoechstens: Infinity,
  arbeitend: new Set<string>(),
}));
vi.mock('firebase-admin/firestore', () => {
  const pick = (o: unknown, p: string): unknown => p.split('.').reduce<unknown>((a, k) => (a == null ? undefined : (a as Record<string, unknown>)[k]), o);
  const ref = {
    get: async () => ({ get: (f: string) => (f === 'wallet.paperBalance' ? W.cash : pick(W.user, f)) }),
    collection: (c: string) =>
      c === 'positions'
        ? { get: async () => ({ docs: [...W.positionen].map(([id, d]) => ({ id, data: () => d })) }) }
        : { doc: () => ({ get: async () => ({ get: (f: string) => W.state[f] }), set: async (v: Record<string, unknown>) => void Object.assign(W.state, v) }) },
  };
  const q = { where: () => q, get: async () => ({ docs: [{ id: 'u', ref, data: () => W.user, get: (f: string) => (f === 'wallet.paperBalance' ? W.cash : pick(W.user, f)) }] }) };
  return { getFirestore: () => ({ collection: () => q, doc: () => ({ get: async () => ({ get: () => undefined }) }) }), FieldPath: class {}, FieldValue: {}, Timestamp: {} };
});
vi.mock('../src/core/orderRouting.js', async (o) => ({ ...(await o<object>()), brokerVerbindungLesend: async () => (W.hatBroker ? {} : null) }));
vi.mock('../src/core/broker.js', async (o) => ({
  ...(await o<object>()),
  offeneEinstiegsSymbole: async () => W.arbeitend,
  executeTrade: async (r: { symbol: string; side: string; price: number; qty?: number }) => {
    W.orders.push({ ...r });
    if (r.side === 'sell') {
      if (W.verkaufGrund !== '') return { executed: false, reason: W.verkaufGrund };
      const p = W.positionen.get(r.symbol) as { qty: number };
      W.cash += p.qty * r.price;
      W.positionen.delete(r.symbol);
      return { executed: true };
    }
    if (!W.kaufGeht) return { executed: false, reason: 'broker_kein_fill' };
    const menge = Math.min(r.qty!, W.fuelltHoechstens);
    const alt = (W.positionen.get(r.symbol) as { qty: number } | undefined)?.qty ?? 0;
    W.cash -= menge * r.price;
    W.positionen.set(r.symbol, { symbol: r.symbol, qty: alt + menge, avgEntry: r.price, core: true });
    return { executed: true, trade: { qty: menge } };
  },
}));

import { rebalanceCoreSleeve } from '../src/scheduled/momentumRun.js';

const jetzt = new Date('2027-01-04T23:00:00Z');
const preise = new Map([['SPY', 680], ['BWET', 50], ['AAPL', 200]]);
const halte = (symbol: string, qty: number, extra: Partial<Position> = {}): void =>
  void W.positionen.set(symbol, { symbol, qty, avgEntry: preise.get(symbol) ?? 1, ...extra } as D);
const lauf = () => rebalanceCoreSleeve(SOCKEL_ZIEL, preise, jetzt);

beforeEach(() => {
  W.user = { accessLevel: 'full', settings: { strategy: { ...DEFAULT_STRATEGY, engine: { ...DEFAULT_STRATEGY.engine, running: true, mode: 'umkehr', corePct: 60 } } } };
  W.cash = 100_000;
  W.positionen.clear();
  W.state = {};
  W.orders = [];
  W.hatBroker = false;
  W.kaufGeht = true;
  W.verkaufGrund = '';
  W.fuelltHoechstens = Infinity;
  W.arbeitend = new Set();
});

describe('Umstellung auf den Index', () => {
  it('verkauft die alten Sockel-Titel, kauft den Fonds für 60 % des Kontos und lässt fremde Positionen in Ruhe', async () => {
    W.cash = 50_000;
    halte('BWET', 800, { core: true }); // 40.000
    halte('AAPL', 50, { quelle: 'umkehr' }); // 10.000
    await lauf();
    expect(W.orders.map((o) => `${o['side']} ${o['symbol']}`)).toEqual(['sell BWET', 'buy SPY']);
    expect(W.orders[1]!['qty']).toBe(Math.floor(60_000 / 680));
    expect(W.positionen.has('AAPL')).toBe(true);
    expect(W.state['zielVersion']).toBe(SOCKEL_ZIEL_VERSION);
  });
  it('läuft sofort, auch wenn in dieser Woche schon umgeschichtet wurde — danach wieder im Wochentakt', async () => {
    W.state = { lastRebalance: '2027-01-03T23:00:00Z' };
    await lauf();
    expect(W.orders).toHaveLength(1);
    await lauf();
    expect(W.orders).toHaveLength(1);
  });
});

describe('die teuren Fehler', () => {
  it('ohne Fondskurs wird auch nichts verkauft', async () => {
    halte('BWET', 800, { core: true });
    await rebalanceCoreSleeve(SOCKEL_ZIEL, new Map([['BWET', 50]]), jetzt);
    expect(W.orders).toEqual([]);
    expect(W.state).toEqual({});
  });
  it('scheitert der Kauf nach gelungenen Verkäufen, bleibt das Konto fällig — morgen wird nachgekauft', async () => {
    halte('BWET', 800, { core: true });
    W.kaufGeht = false;
    await lauf();
    expect(W.state['lastRebalance']).toBeUndefined();
    W.kaufGeht = true;
    await lauf();
    expect(W.positionen.has(SOCKEL_SYMBOL)).toBe(true);
    expect(W.state['lastRebalance']).toBeDefined();
  });
  it('kauft nie auf Kredit: höchstens das freie Bargeld', async () => {
    W.cash = 20_000;
    halte('AAPL', 400, { quelle: 'umkehr' }); // 80.000 gebunden, Ziel wäre 60.000
    await lauf();
    const o = W.orders.find((x) => x['side'] === 'buy')!;
    expect((o['qty'] as number) * 680).toBeLessThanOrEqual(20_000);
    expect(W.cash).toBeGreaterThanOrEqual(0);
  });
  it('ist alles Geld gebunden oder hält die Umkehr den Fonds noch, wird es morgen erneut versucht', async () => {
    W.cash = 100;
    halte('AAPL', 400, { quelle: 'umkehr' });
    await lauf();
    expect(W.orders).toEqual([]);
    expect(W.state['lastRebalance']).toBeUndefined();
    W.cash = 100_000;
    halte('SPY', 5, { quelle: 'umkehr' });
    await lauf();
    expect(W.orders).toEqual([]);
    expect(W.state['lastRebalance']).toBeUndefined();
  });
  it('Broker-Konto (M1): der Bargeld-Vermerk ist älter als die Verkäufe — gekauft wird trotzdem voll', async () => {
    W.cash = 5_000;
    halte('BWET', 1200, { core: true }); // 60.000
    halte('AAPL', 175, { quelle: 'umkehr' }); // 35.000
    W.user['risk'] = { abgleich: { at: '2027-01-04T22:55:00Z', konto: { sicheresCash: 5_000 } } };
    await lauf();
    expect(W.orders.at(-1)!['qty']).toBe(88);
    expect(W.state['lastRebalance']).toBeDefined();
  });
  it('… hält der Broker weniger als das Buch, gilt dessen Stand plus Erlös', async () => {
    W.cash = 50_000;
    halte('BWET', 200, { core: true }); // 10.000
    W.user['risk'] = { abgleich: { at: '2027-01-04T22:55:00Z', konto: { sicheresCash: 1_000 } } };
    await lauf();
    expect((W.orders.at(-1)!['qty'] as number) * 680).toBeLessThanOrEqual(11_000);
    expect(W.state['lastRebalance']).toBeUndefined(); // zu klein ⇒ morgen weiter
  });
  it('Broker-Konto: Erlös aus reinen Buch-Beständen ist kein Bargeld beim Broker', async () => {
    W.hatBroker = true;
    W.cash = 1_000;
    halte('BWET', 800, { core: true }); // 40.000, liegt NICHT beim Broker
    W.user['risk'] = { abgleich: { at: '2027-01-04T15:00:00Z', konto: { sicheresCash: 1_000 } } };
    const mittags = new Date('2027-01-04T15:05:00Z');
    await rebalanceCoreSleeve(SOCKEL_ZIEL, preise, mittags, true);
    expect(W.orders.filter((o) => o['side'] === 'buy').map((o) => o['qty'])).toEqual([1]);
    // Dieselbe Lage mit echten Broker-Stücken: der Erlös zählt.
    W.orders = []; W.state = {}; W.cash = 1_000; W.positionen.clear();
    halte('BWET', 800, { core: true, broker: true });
    await rebalanceCoreSleeve(SOCKEL_ZIEL, preise, mittags, true);
    expect(W.orders.filter((o) => o['side'] === 'buy').map((o) => o['qty'])).toEqual([36]);
  });
  it('Teilfüllung: der Rest wird am nächsten Tag nachgekauft, nicht erst in einer Woche', async () => {
    W.fuelltHoechstens = 10;
    await lauf();
    expect(W.state['lastRebalance']).toBeUndefined();
    W.fuelltHoechstens = Infinity;
    await lauf();
    expect(W.positionen.get('SPY')!['qty']).toBe(88);
    expect(W.orders.at(-1)).toMatchObject({ aufstockung: true, core: true });
    expect(W.state['lastRebalance']).toBeDefined();
  });
  it('steht vorher fest, dass der Kauf nicht geht, wird auch nichts verkauft (M3)', async () => {
    halte('BWET', 800, { core: true });
    const wartet = async (): Promise<unknown> => { await lauf(); expect(W.orders).toEqual([]); return W.state['wartetAuf']; };
    halte('SPY', 3, { quelle: 'hand' });
    expect(await wartet()).toBe('SPY_anderweitig_gehalten');
    W.positionen.delete('SPY');
    W.arbeitend = new Set(['SPY']);
    expect(await wartet()).toBe('SPY_order_laeuft');
    W.arbeitend = new Set();
    W.user['risk'] = { abgleich: { at: '2027-01-04T22:55:00Z', fehlbestand: 1, abweichungSymbole: ['X'] } };
    expect(await wartet()).toBe('abgleich_drift');
    expect(W.state['lastRebalance']).toBeUndefined();
  });
  it('reicht das Budget nicht für ein Stück, bleibt der alte Sockel stehen statt in Bargeld zu wechseln', async () => {
    W.cash = 400;
    halte('BWET', 10, { core: true }); // 500 ⇒ Budget 540 < 680
    await lauf();
    expect(W.orders).toEqual([]);
    expect(W.state['wartetAuf']).toBe('budget_unter_einem_stueck');
  });
  it('ein vertagter Verkauf (Stop noch nicht storniert) gilt nicht als erledigt', async () => {
    halte('BWET', 800, { core: true });
    W.verkaufGrund = 'broker_schutz_storno_offen';
    await lauf();
    expect(W.state['lastRebalance']).toBeUndefined();
    expect(W.positionen.has('BWET')).toBe(true);
  });
  it('Sockel 0 % bleibt 0 % — niemand wird ungefragt umgeschichtet', async () => {
    (W.user['settings'] as { strategy: { engine: { corePct: number } } }).strategy.engine.corePct = 0;
    await lauf();
    expect(W.orders).toEqual([]);
  });
});

describe('Konfluenz wird nur noch gemessen', () => {
  const scan = readFileSync(join(import.meta.dirname, '..', 'src', 'scheduled', 'scanMarket.ts'), 'utf8');
  it('die Sperre gilt nur für echte Einstiege, das Schattenbuch misst weiter', () => {
    expect(scan).toContain("if (echtesBuch && (strategy.engine.mode === 'umkehr' || KONFLUENZ_NUR_MESSUNG)) return 'umkehr_modus';");
  });
});
