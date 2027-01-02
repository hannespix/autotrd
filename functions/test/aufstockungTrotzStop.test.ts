/**
 * Nachkauf einer Broker-Position, deren Schutz-Stop im Markt steht
 * (Red-Team 02.01.2027, M2). Alpaca weist den Kauf ab, solange die eigene
 * Verkaufs-Order im selben Symbol lebt (Wash-Trade) — der Sockel hätte sich
 * nie nachkaufen können. Runde 2: Der Stop-Verweis darf dabei nie verloren
 * gehen, sonst hält ein Stop ohne Verweis die Stücke fest. Echter `executeTrade`, nachgebauter Broker.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const S = vi.hoisted(() => ({ store: new Map<string, Record<string, unknown>>(), fail: '', n: 0 }));
vi.mock('firebase-admin/firestore', () => {
  type D = Record<string, unknown>;
  const pick = (o: unknown, p: unknown): unknown =>
    String(p).split('.').reduce<unknown>((a, k) => (a == null ? undefined : (a as D)[k]), o);
  const snap = (p: string): D => ({ exists: S.store.has(p), id: p.split('/').pop(), ref: ref(p), data: () => S.store.get(p), get: (f: string) => pick(S.store.get(p), f) });
  const coll = (p: string): D => {
    const q: D = { __q: true, doc: (i?: string) => ref(`${p}/${i ?? `auto${++S.n}`}`), get: async () => ({ empty: true, size: 0, docs: [] }) };
    for (const k of ['limit', 'select', 'orderBy']) q[k] = () => q;
    q['where'] = (f: string, _o: string, v: unknown) => { q['get'] = async () => { const d = [...S.store.entries()].filter(([k, x]) => k.startsWith(`${p}/`) && x[f] === v).map(([k]) => snap(k)); return { empty: d.length === 0, size: d.length, docs: d }; }; return q; };
    q['count'] = () => ({ get: async () => ({ data: () => ({ count: 0 }) }) });
    return q;
  };
  const ref = (p: string): D => ({
    path: p,
    collection: (c: string) => coll(`${p}/${c}`),
    get: async () => {
      if (S.fail && p.endsWith(S.fail)) throw new Error('UNAVAILABLE');
      return snap(p);
    },
    set: async (v: D, o?: { merge?: boolean }) => void S.store.set(p, o?.merge ? { ...(S.store.get(p) ?? {}), ...v } : v),
    update: async (v: D) => void (S.store.has(p) && S.store.set(p, { ...S.store.get(p), ...v })),
    delete: async () => void S.store.delete(p),
    create: async (v: D) => void S.store.set(p, v),
  });
  type R = { path: string; __q?: boolean; set: (v: D) => unknown };
  return {
    getFirestore: () => ({
      doc: ref,
      collection: coll,
      runTransaction: async (f: (tx: D) => unknown) =>
        f({
          get: async (r: R) => (r.__q ? (r as unknown as { get: () => unknown }).get() : snap(r.path)),
          set: (r: R, v: D) => r.set(v),
          update: (r: R, v: D) => void (S.store.has(r.path) && S.store.set(r.path, { ...S.store.get(r.path), ...v })),
          delete: (r: R) => void S.store.delete(r.path),
        }),
    }),
    FieldPath: class {},
    FieldValue: { increment: () => 0, delete: () => 0 },
    Timestamp: { now: () => 0 },
  };
});

import { DEFAULT_STRATEGY, type Strategy } from '../../shared/src/index.js';
import { executeTrade } from '../src/core/broker.js';
import { vergissVerbindung } from '../src/core/orderRouting.js';

type Order = { id: string; side: string; type: string; qty: string; status: string; filled_qty: string; filled_avg_price: string | null; client_order_id: string; symbol: string };
const B = { orders: new Map<string, Order>(), n: 0, kaufAbgelehnt: false, stornoGeht: true, verlauf: [] as string[], bestand: 60, haengt: false, vorStorno: null as null | (() => void), verbraucht: new Set<string>() };
const lebt = (o: Order): boolean => ['new', 'pending_cancel'].includes(o.status);
const json = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body });
const broker = async (url: string, init?: { method?: string; body?: string }) => {
  const pfad = new URL(url).pathname;
  const m = init?.method ?? 'GET';
  const id = /\/orders\/([^/:]+)$/.exec(pfad)?.[1];
  if (m === 'DELETE' && id) {
    if (!B.stornoGeht) return json(500, {});
    if (B.vorStorno) { const f = B.vorStorno; B.vorStorno = null; f(); }
    const o = B.orders.get(id);
    if (!o) return json(404, {});
    if (!lebt(o)) return json(422, { message: 'not cancelable' });
    if (o.side === 'buy' && B.haengt) { o.status = 'pending_cancel'; return json(204, {}); }
    o.status = 'canceled';
    B.verlauf.push(`storno ${id}`);
    return json(204, {});
  }
  if (m === 'POST' && pfad.endsWith('/orders')) {
    const r = JSON.parse(init!.body!) as Record<string, string>;
    if (B.verbraucht.has(r['client_order_id']!)) return json(422, { message: 'client_order_id must be unique' });
    if (r['side'] === 'sell' && [...B.orders.values()].some((o) => lebt(o) && o.side === 'buy')) return json(403, { message: 'potential wash trade detected' });
    const reserviert = [...B.orders.values()].filter((o) => lebt(o) && o.side === 'sell').reduce((a, o) => a + Number(o.qty), 0);
    if (r['side'] === 'sell' && Number(r['qty']) > B.bestand - reserviert) return json(403, { message: 'insufficient qty available for order' });
    if (r['side'] === 'buy' && [...B.orders.values()].some((o) => lebt(o) && o.side === 'sell')) return json(403, { message: 'potential wash trade detected' });
    if (r['side'] === 'buy' && B.kaufAbgelehnt) return json(422, { message: 'abgelehnt' });
    const kauf = r['side'] === 'buy';
    const o: Order = { id: `o${++B.n}`, side: r['side']!, type: r['type']!, qty: String(r['qty']), status: (kauf && !B.haengt) || r['type'] === 'market' && !kauf ? 'filled' : 'new', filled_qty: (kauf && !B.haengt) || (r['type'] === 'market' && !kauf) ? String(r['qty']) : '0', filled_avg_price: (kauf && !B.haengt) || (r['type'] === 'market' && !kauf) ? '680' : null, client_order_id: r['client_order_id'] ?? '', symbol: 'SPY' };
    B.verbraucht.add(o.client_order_id);
    if (o.status === 'filled') B.bestand += (kauf ? 1 : -1) * Number(o.qty);
    B.orders.set(o.id, o);
    B.verlauf.push(`${o.side} ${o.type} ${o.qty}`);
    return json(200, o);
  }
  if (pfad.endsWith('/orders:by_client_order_id')) { const c = new URL(url).searchParams.get('client_order_id'); const o = [...B.orders.values()].find((x) => x.client_order_id === c); return o ? json(200, o) : json(404, {}); }
  if (id && B.orders.has(id)) return json(200, B.orders.get(id));
  if (pfad.endsWith('/orders')) return json(200, []);
  if (pfad.includes('/assets/')) return json(200, { symbol: 'SPY', tradable: true, fractionable: true, shortable: true, status: 'active', class: 'us_equity' });
  return json(404, {});
};

const POS = 'users/u/positions/SPY';
const nachkauf = (extra: Record<string, unknown> = {}) =>
  executeTrade(
    { uid: 'u', symbol: 'SPY', side: 'buy', price: 680, qty: 20, source: 'engine', assetClass: 'etfs', core: true, aufstockung: true, ...extra },
    DEFAULT_STRATEGY as Strategy,
    'core-2027-01-11',
  );
const lebendeStops = (): string[] => [...B.orders.values()].filter((o) => o.side === 'sell' && lebt(o)).map((o) => o.qty);

beforeEach(() => {
  S.store.clear();
  S.fail = '';
  Object.assign(B, { orders: new Map(), n: 0, kaufAbgelehnt: false, stornoGeht: true, verlauf: [], bestand: 60, haengt: false, vorStorno: null, verbraucht: new Set() });
  B.orders.set('stop1', { id: 'stop1', side: 'sell', type: 'stop', qty: '60', status: 'new', filled_qty: '0', filled_avg_price: null, client_order_id: 's', symbol: 'SPY' });
  S.store.set('users/u', { wallet: { paperBalance: 50_000 }, settings: { strategy: { broker: { mode: 'paper' } } } });
  S.store.set('users/u/private/broker', { keyId: 'PKTEST', secretKey: 'x'.repeat(30), mode: 'paper' });
  S.store.set(POS, { symbol: 'SPY', qty: 60, avgEntry: 670, openedAt: '2027-01-04T15:00:00Z', core: true, broker: true, schutz: { orderId: 'stop1', stopPreis: 502.5, qty: 60 } });
  vergissVerbindung('u');
  vi.stubGlobal('fetch', broker);
});
afterEach(() => void vi.unstubAllGlobals());

describe('Sockel-Nachkauf trotz stehendem Schutz-Stop', () => {
  it('Stop weg, kaufen, neuer Stop über die GESAMTE Menge', async () => {
    const r = await nachkauf();
    expect(r.executed).toBe(true);
    expect(S.store.get(POS)).toMatchObject({ qty: 80, core: true });
    expect(B.verlauf[0]).toBe('storno stop1');
    expect(lebendeStops()).toEqual(['80']);
  });
  it('lehnt der Broker den Kauf ab, kommt der Stop über die alte Menge sofort wieder hinein', async () => {
    B.kaufAbgelehnt = true;
    expect((await nachkauf()).executed).toBe(false);
    expect(S.store.get(POS)).toMatchObject({ qty: 60 });
    expect(lebendeStops()).toEqual(['60']);
    expect((S.store.get(POS)!['schutz'] as { orderId: string }).orderId).not.toBe('stop1');
  });
  it('lässt sich der Stop nicht stornieren, wird nicht gekauft und der Stop bleibt verknüpft', async () => {
    B.stornoGeht = false;
    expect(await nachkauf()).toEqual({ executed: false, reason: 'broker_schutz_storno_offen' });
    expect(lebendeStops()).toEqual(['60']);
    expect(S.store.get(POS)).toMatchObject({ qty: 60, schutz: { orderId: 'stop1' } });
  });

  const alsHand = (): void => void S.store.set(POS, { ...S.store.get(POS)!, core: false, quelle: 'hand' });
  const hand = () => executeTrade({ uid: 'u', symbol: 'SPY', side: 'buy', price: 680, qty: 20, source: 'manual', assetClass: 'etfs' }, DEFAULT_STRATEGY as Strategy, 'man-2027-01-11T15:00Z');
  it('zieht der Scan den Stop im selben Moment nach, bleibt der Ausstieg möglich', async () => {
    alsHand();
    B.vorStorno = () => {
      B.orders.get('stop1')!.status = 'replaced';
      B.orders.set('stop2', { ...B.orders.get('stop1')!, id: 'stop2', status: 'new' });
      S.store.set(POS, { ...S.store.get(POS)!, schutz: { orderId: 'stop2', stopPreis: 600, qty: 60 } });
    };
    await hand();
    const exit = await executeTrade({ uid: 'u', symbol: 'SPY', side: 'sell', price: 600, source: 'engine', riskExit: 'stop_loss', assetClass: 'etfs' }, DEFAULT_STRATEGY as Strategy, 'puls-1');
    expect(exit.executed).toBe(true);
    expect(lebendeStops()).toEqual([]);
  });
  it('derselbe Handkauf zweimal in einer Minute: kein zweiter Kauf, der Stop-Verweis bleibt für die Heilung', async () => {
    alsHand();
    expect((await hand()).executed).toBe(true);
    expect((await hand()).executed).toBe(false);
    expect(S.store.get(POS)).toMatchObject({ qty: 80 });
    expect(S.store.get(POS)!['schutz']).not.toBeNull();
  });
});
