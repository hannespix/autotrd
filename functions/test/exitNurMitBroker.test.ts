/**
 * Ausstiege nie nur im Buch (Prüfbefund 02.01.2027).
 *
 * Liegt eine Position beim Broker und ist die Verbindung gerade nicht
 * benutzbar, darf das Buch sie nicht allein schließen — sie bliebe beim
 * Broker ohne Stop und ohne Exit zurück. Geprüft mit dem echten
 * `executeTrade` gegen ein Firestore-Attrappenbuch.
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
    for (const k of ['where', 'limit', 'select', 'orderBy']) q[k] = () => q;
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
    update: async () => undefined,
    delete: async () => void S.store.delete(p),
  });
  type R = { path: string; __q?: boolean; set: (v: D) => unknown };
  return {
    getFirestore: () => ({
      doc: ref,
      collection: coll,
      runTransaction: async (f: (tx: D) => unknown) =>
        f({
          get: async (r: R) => (r.__q ? { empty: true, docs: [] } : snap(r.path)),
          set: (r: R, v: D) => r.set(v),
          update: () => undefined,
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
import { VERKAUF_OFFEN_MAX_TAGE, verkaufAufschieben, verkaufOffenSeit, verkaufsPreis } from '../src/scheduled/momentumRun.js';
import { verkaufNachholbar } from '../src/scheduled/umkehrLauf.js';

const POS = 'users/u/positions/AAPL';
const konto = (mode: 'paper' | 'live', pos: Record<string, unknown> | null): void => {
  S.store.set('users/u', { wallet: { paperBalance: 100_000 }, settings: { strategy: { broker: { mode } } } });
  if (pos) S.store.set(POS, { symbol: 'AAPL', qty: 10, avgEntry: 100, openedAt: '2026-12-01T00:00:00Z', ...pos });
};
const handle = (side: 'buy' | 'sell') =>
  executeTrade(
    { uid: 'u', symbol: 'AAPL', side, price: 95, source: 'engine', assetClass: 'stocks_us', ...(side === 'buy' ? { qty: 1 } : { riskExit: 'stop_loss' }) },
    DEFAULT_STRATEGY as Strategy,
    'puls-x',
  );

beforeEach(() => {
  S.store.clear();
  S.fail = '';
  vergissVerbindung('u');
  vi.stubGlobal('fetch', async () => {
    return { ok: false, status: 500, text: async () => '' };
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Position liegt beim Broker, Verbindung nicht benutzbar', () => {
  it('Lesefehler → vertagt, Position bleibt im Buch', async () => {
    konto('paper', { broker: true });
    S.fail = 'private/broker';
    expect(await handle('sell')).toEqual({ executed: false, reason: 'broker_nicht_erreichbar' });
    expect(S.store.has(POS)).toBe(true);
    // … und der nächste Lauf entscheidet neu, sobald wieder lesbar.
    expect(verkaufNachholbar('broker_nicht_erreichbar')).toBe(true);
  });

  it('Geheimnis nicht entschlüsselbar ist KEIN „kein Broker"', async () => {
    konto('paper', { broker: true });
    S.store.set('users/u/private/broker', { keyId: 'PKTEST', secretKey: 'v1:kaputt:kaputt:kaputt', mode: 'paper' });
    expect((await handle('sell')).reason).toBe('broker_nicht_erreichbar');
    expect(S.store.has(POS)).toBe(true);
  });

  it('kein Einstieg in ein Konto, dessen Broker gerade nicht lesbar ist', async () => {
    konto('paper', null);
    S.fail = 'private/broker';
    expect(await handle('buy')).toEqual({ executed: false, reason: 'broker_nicht_erreichbar' });
  });
});

describe('unverändert', () => {
  it('ohne Broker schließt das Buch die Position wie bisher', async () => {
    konto('paper', {});
    expect((await handle('sell')).executed).toBe(true);
    expect(S.store.has(POS)).toBe(false);
  });
  it('bewusst getrennter Broker: auch eine frühere Broker-Position bleibt schließbar', async () => {
    konto('paper', { broker: true });
    expect((await handle('sell')).executed).toBe(true);
  });
  it('Echtgeld-Schlüssel hinterlegt, aber verriegelt: alte Papier-Position hängt NICHT fest (Red-Team M2)', async () => {
    // Das echte Depot führt sie nicht (404) — also schließt das Buch sie.
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 404, text: async () => '' }));
    konto('paper', { broker: true });
    S.store.set('users/u/private/broker', { keyId: 'AKTEST', secretKey: 'x'.repeat(30), mode: 'live' });
    expect((await handle('sell')).executed).toBe(true);
  });
  it('Short eindecken bei Lesefehler wird genauso vertagt', async () => {
    konto('paper', { broker: true, side: 'short' });
    S.fail = 'private/broker';
    expect((await handle('buy')).reason).toBe('broker_nicht_erreichbar');
    expect(S.store.has(POS)).toBe(true);
  });
  it('reine Buch-Position wird auch bei Lesefehler geschlossen — ein Exit wird nie ohne Not vertagt', async () => {
    konto('paper', {});
    S.fail = 'private/broker';
    expect((await handle('sell')).executed).toBe(true);
  });
});

describe('verkaufsPreis — kein Verkauf zum Einstand', () => {
  const leer = new Map<string, number>();
  const ohne = async (): Promise<Map<string, { price: number }>> => new Map();
  it('nimmt den Kurs des Laufs, sonst holt er ihn einzeln nach', async () => {
    expect(await verkaufsPreis('X', 100, new Map([['X', 78]]), false, ohne)).toBe(78);
    expect(await verkaufsPreis('X', 100, leer, false, async () => new Map([['X', { price: 79 }]]))).toBe(79);
  });
  it('ohne Kurs: Buch-Konto verkauft NICHT, Broker-Konto schon (dort zählt der echte Fill)', async () => {
    expect(await verkaufsPreis('X', 100, leer, false, ohne)).toBeNull();
    expect(await verkaufsPreis('X', 100, leer, true, ohne)).toBe(100);
    expect(await verkaufsPreis('X', 100, leer, false, async () => { throw new Error('Yahoo'); })).toBeNull();
  });
});

describe('offene Verkäufe halten das Rebalancing fällig — aber nicht für immer', () => {
  const t0 = new Date('2027-01-04T14:45:00Z');
  const tag = (n: number): Date => new Date(t0.getTime() + n * 86_400_000);
  it('merkt sich den ersten Tag und gibt nach der Frist wieder frei', () => {
    const seit = verkaufOffenSeit(undefined, 1, t0);
    expect(verkaufAufschieben(seit, tag(1))).toBe(true);
    expect(verkaufOffenSeit(seit, 1, tag(2))).toBe(seit); // zählt weiter, nicht neu
    expect(verkaufAufschieben(seit, tag(VERKAUF_OFFEN_MAX_TAGE))).toBe(false); // delisteter Titel
    expect(verkaufOffenSeit(seit, 0, tag(2))).toBeNull();
    expect(verkaufAufschieben(null, t0)).toBe(false);
  });
});
