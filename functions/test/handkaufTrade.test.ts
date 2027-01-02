/**
 * Kauf von Hand (Prüfbefund 02.01.2027): das echte `trade`-Callable gegen ein
 * Attrappenbuch. Ein Nachkauf lief an allen Sperren vorbei, eine eingetippte
 * Menge an Größe und Guthaben, und unter einem ganzen Bitcoin ging nichts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const W = vi.hoisted(() => ({ user: {} as Record<string, unknown>, pos: {} as Record<string, Record<string, unknown>>, kurs: 0, orders: [] as Array<Record<string, unknown>>, broker: false, live: false, sperre: {} as Record<string, unknown>, quoten: [] as string[] }));
vi.mock('firebase-admin/firestore', () => {
  const pick = (o: unknown, p: string): unknown => p.split('.').reduce<unknown>((a, k) => (a == null ? undefined : (a as Record<string, unknown>)[k]), o);
  return {
    getFirestore: () => ({
      runTransaction: async (f: (tx: unknown) => unknown) => f({ get: async () => ({ get: (k: string) => W.sperre[k] }), set: (_r: unknown, v: Record<string, unknown>) => void (W.sperre = v) }),
      doc: (p: string) => ({ delete: async () => void (W.sperre = {}), get: async () => (p.startsWith('market/')
        ? { get: () => ({ price: W.kurs, updatedAt: new Date().toISOString() }) }
        : { exists: true, data: () => W.user, get: (f: string) => pick(W.user, f) }) }),
      collection: () => ({ get: async () => ({ docs: Object.entries(W.pos).map(([id, d]) => ({ id, data: () => d })) }) }),
    }),
    FieldPath: class {}, FieldValue: {}, Timestamp: {},
  };
});
vi.mock('../src/core/broker.js', async (o) => ({
  ...(await o<object>()),
  consumeQuota: async (_u: string, art: string) => { W.quoten.push(art); return true; },
  executeTrade: async (r: Record<string, unknown>) => { W.orders.push(r); return { executed: true, trade: {} }; },
}));
vi.mock('../src/core/orderRouting.js', async (o) => ({ ...(await o<object>()), brokerVerbindungLesend: async () => (W.broker ? {} : null) }));
vi.mock('../src/core/liveGate.js', async (o) => ({ ...(await o<object>()), nurAusstiege: async () => W.live }));
vi.mock('../src/core/universumLeser.js', () => ({ ladeUniversumSymbole: async () => new Set() }));

import { DEFAULT_STRATEGY } from '../../shared/src/index.js';
import { trade } from '../src/callable/trade.js';

const order = async (symbol: string, side: 'buy' | 'sell', qty?: number, schliessen?: boolean): Promise<string> => {
  try {
    await (trade as unknown as { run: (r: unknown) => Promise<unknown> }).run({ auth: { uid: 'u' }, data: { symbol, side, ...(qty === undefined ? {} : { qty }), ...(schliessen ? { schliessen } : {}) } });
    return 'ok';
  } catch (e) {
    return (e as Error).message;
  }
};

beforeEach(() => {
  W.user = { accessLevel: 'full', wallet: { paperBalance: 79_139 }, settings: { strategy: structuredClone(DEFAULT_STRATEGY) } };
  W.pos = { MSFT: { qty: 50, avgEntry: 400, side: 'long', quelle: 'hand' } };
  W.kurs = 1528.63;
  W.orders = [];
  W.broker = false;
  W.live = false;
  W.sperre = {};
  W.quoten = [];
});

describe('Kauf von Hand', () => {
  it('der Kauf des Owners vom 02.01. (10 ETH) geht durch, Bruchteile von Krypto auch', async () => {
    expect(await order('ETH-USD', 'buy', 10)).toBe('ok');
    expect(await order('ETH-USD', 'buy', 0.25)).toBe('ok');
    expect(W.orders.map((o) => o['qty'])).toEqual([10, 0.25]);
  });
  it('Aktien nur ganz, nie still gerundet; keine Menge über Guthaben oder ein Viertel des Kontos', async () => {
    W.kurs = 180;
    expect(await order('AAPL', 'buy', 1.5)).toBe('srv.handkaufMenge');
    expect(await order('AAPL', 'buy', 0)).toBe('srv.handkaufMenge');
    expect(await order('AAPL', 'buy', 400)).toBe('srv.handkaufGroesse|137');
    (W.user['wallet'] as Record<string, number>)['paperBalance'] = 1_000;
    expect(await order('AAPL', 'buy', 10)).toBe('srv.handkaufGuthaben|5');
    expect(W.orders).toEqual([]);
  });
  it('es zählt das Bargeld beim Broker, wenn es kleiner ist als das im Buch', async () => {
    W.kurs = 180;
    W.user['risk'] = { abgleich: { at: new Date().toISOString(), konto: { sicheresCash: 500 } } };
    expect(await order('AAPL', 'buy', 10)).toBe('srv.handkaufGuthaben|2');
  });
  it('ein Nachkauf zählt den Bestand mit und braucht eine Menge', async () => {
    W.kurs = 400;
    expect(await order('MSFT', 'buy', 10)).toBe('ok');
    expect(W.orders[0]).toMatchObject({ qty: 10, aufstockung: true });
    W.pos['MSFT']!['broker'] = true;
    expect(await order('MSFT', 'buy', 10)).toBe('ok');
    expect(W.orders[1]).not.toHaveProperty('aufstockung');
    expect(await order('MSFT', 'buy', 20)).toBe('srv.handkaufGroesse|11');
    expect(await order('MSFT', 'buy')).toBe('srv.handkaufMenge');
  });
  it('ein Nachkauf steht unter denselben Sperren wie ein neuer Kauf', async () => {
    W.kurs = 400;
    W.user['risk'] = { abgleich: { at: new Date().toISOString(), fehlbestand: 1, abweichungSymbole: ['X'] } };
    expect(await order('MSFT', 'buy', 1)).toBe('srv.abgleichDrift');
    expect(await order('MSFT', 'sell')).toBe('ok'); // Verkaufen bleibt immer möglich
  });
  it('kein Kauf in eine Position der Automatik — verkaufen geht', async () => {
    W.pos = { SPY: { qty: 10, avgEntry: 680, core: true }, AAPL: { qty: 5, avgEntry: 180, quelle: 'umkehr' } };
    for (const s of ['SPY', 'AAPL']) {
      W.kurs = 180;
      expect(await order(s, 'buy', 1)).toBe('srv.handkaufAutomatik');
      expect(await order(s, 'sell', 1.5)).toBe('ok'); // Menge beim Verkauf ohne Bedeutung
    }
  });
  it('einen Short schließen geht immer — ohne Menge, ohne Guthaben, trotz Sperre', async () => {
    W.pos = { TSLA: { qty: 3, avgEntry: 400, side: 'short' } };
    W.user['wallet'] = { paperBalance: 0 };
    W.user['risk'] = { abgleich: { at: new Date().toISOString(), fehlbestand: 1, abweichungSymbole: ['TSLA'] } };
    expect(await order('TSLA', 'buy')).toBe('ok');
  });
  it('Buch-Position bei verbundenem Broker: kein Nachkauf, der beide Stände auseinandertriebe', async () => {
    W.kurs = 400;
    W.broker = true;
    expect(await order('MSFT', 'buy', 5)).toBe('srv.nachkaufNurBuch');
    expect(await order('MSFT', 'sell')).toBe('ok');
    W.pos['MSFT']!['broker'] = true;
    expect(await order('MSFT', 'buy', 5)).toBe('ok');
  });
  it('„Schließen" eröffnet nie etwas Neues, wenn die Position schon weg ist', async () => {
    W.kurs = 400;
    (W.user['settings'] as { strategy: { signals: { allowShort: boolean } } }).strategy.signals.allowShort = true;
    expect(await order('TSLA', 'buy', undefined, true)).toBe('srv.nichtsZuSchliessen');
    expect(await order('TSLA', 'sell', undefined, true)).toBe('srv.nichtsZuSchliessen');
    expect(await order('MSFT', 'buy', undefined, true)).toBe('srv.nichtsZuSchliessen'); // Long kauft man nicht zu
    expect(await order('MSFT', 'sell', undefined, true)).toBe('ok');
    W.pos = { TSLA: { qty: 3, avgEntry: 400, side: 'short' } };
    expect(await order('TSLA', 'buy', 2.5, true)).toBe('ok');
    expect(W.orders).toHaveLength(2);
  });
  it('ein Handkauf zur Zeit; die Sperre läuft ab und hält keinen Verkauf auf', async () => {
    W.kurs = 400;
    W.sperre = { seit: new Date().toISOString() };
    expect(await order('MSFT', 'buy', 1)).toBe('srv.kaufLaeuft');
    expect(await order('MSFT', 'sell')).toBe('ok');
    W.sperre = { seit: new Date(Date.now() - 61_000).toISOString() };
    expect(await order('MSFT', 'buy', 1)).toBe('ok');
    expect(W.sperre).toEqual({});
  });
  it('Ausstiege zählen auf ein eigenes Limit', async () => {
    W.kurs = 400;
    await order('MSFT', 'buy', 1);
    await order('MSFT', 'sell');
    await order('MSFT', 'sell', undefined, true);
    expect(W.quoten).toEqual(['trades', 'ausstiege', 'ausstiege']);
  });
  it('Echtgeld: kein Einstieg von Hand, aber jede Position lässt sich schließen', async () => {
    W.live = true;
    W.kurs = 400;
    W.pos = { MSFT: { qty: 5, avgEntry: 400, broker: true }, TSLA: { qty: 3, avgEntry: 400, side: 'short', broker: true } };
    expect(await order('AAPL', 'buy', 1)).toBe('srv.liveNichtFreigeschaltet');
    expect(await order('MSFT', 'buy', 1)).toBe('srv.liveNichtFreigeschaltet');
    expect(await order('MSFT', 'sell')).toBe('ok');
    expect(await order('TSLA', 'buy')).toBe('ok');
    // Beide dürfen nichts eröffnen, falls der Puls schneller war.
    expect(W.orders.map((o) => [o['nurSchliessen'], o['openShort']])).toEqual([[true, undefined], [true, undefined]]);
  });
});
