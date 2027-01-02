/**
 * Echtgeld-Paket (02.01.2027): Ein Konto mit echtem Geld kann auf jedem Weg
 * VERKAUFEN — und dabei nie versehentlich etwas eröffnen. Echter
 * `executeTrade`, nachgebauter Broker; gezählt werden die Orders, die
 * tatsächlich am Echtgeld-Endpunkt ankämen.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type D = Record<string, unknown>;
const S = vi.hoisted(() => ({ store: new Map<string, Record<string, unknown>>(), n: 0 }));
vi.mock('firebase-admin/firestore', () => {
  const pick = (o: unknown, p: unknown): unknown => String(p).split('.').reduce<unknown>((a, k) => (a == null ? undefined : (a as D)[k]), o);
  const snap = (p: string): D => ({ exists: S.store.has(p), id: p.split('/').pop(), ref: ref(p), data: () => S.store.get(p), get: (f: string) => pick(S.store.get(p), f) });
  const coll = (p: string, filter: (d: D) => boolean = () => true): D => {
    const docs = () => [...S.store].filter(([k, d]) => k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes('/') && filter(d)).map(([k]) => snap(k));
    const q: D = {
      __q: true,
      doc: (i?: string) => ref(`${p}/${i ?? `auto${++S.n}`}`),
      get: async () => ({ empty: docs().length === 0, size: docs().length, docs: docs() }),
      where: (f: string, _o: string, v: unknown) => coll(p, (d) => filter(d) && pick(d, f) === v),
      count: () => ({ get: async () => ({ data: () => ({ count: docs().length }) }) }),
    };
    for (const k of ['limit', 'select', 'orderBy']) q[k] = () => q;
    return q;
  };
  const ref = (p: string): D => ({
    path: p,
    collection: (c: string) => coll(`${p}/${c}`),
    get: async () => snap(p),
    set: async (v: D, o?: { merge?: boolean }) => void S.store.set(p, o?.merge ? { ...(S.store.get(p) ?? {}), ...v } : v),
    update: async (v: D) => void (S.store.has(p) && S.store.set(p, { ...S.store.get(p), ...v })),
    delete: async () => void S.store.delete(p),
    create: async (v: D) => void S.store.set(p, v),
  });
  type R = { path: string; __q?: boolean; get: () => unknown; set: (v: D) => unknown };
  return {
    getFirestore: () => ({
      doc: ref,
      collection: coll,
      runTransaction: async (f: (tx: D) => unknown) => f({
        get: async (r: R) => r.get(),
        set: (r: R, v: D) => r.set(v),
        update: (r: R, v: D) => void (S.store.has(r.path) && S.store.set(r.path, { ...S.store.get(r.path), ...v })),
        delete: (r: R) => void S.store.delete(r.path),
      }),
    }),
    FieldPath: class {}, FieldValue: { increment: () => 0, delete: () => 0 }, Timestamp: { now: () => 0 },
  };
});

import { DEFAULT_STRATEGY, type Strategy } from '../../shared/src/index.js';
import { loeseFremdePositionen } from '../src/callable/connectBroker.js';
import { executeTrade } from '../src/core/broker.js';
import { nurAusstiege } from '../src/core/liveGate.js';
import { schutzAnlegen } from '../src/core/schutzStop.js';
import { vergissKillSwitch, vergissVerbindung } from '../src/core/orderRouting.js';
import { torFuer } from '../src/scheduled/momentumRun.js';

const B = { bestand: null as null | { qty: string; side: string }, lesbar: true, einzelnLesbar: true, orders: [] as Array<{ host: string; side: string; qty: string }>, storniert: 0 };
const antwort = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const broker = async (url: string, init?: { method?: string; body?: string }) => {
  const u = new URL(url);
  if (init?.method === 'DELETE') { B.storniert += 1; return antwort(204, {}); }
  if (init?.method === 'POST') {
    const r = JSON.parse(init.body!) as D;
    B.orders.push({ host: u.host, side: String(r['side']), qty: String(r['qty']) });
    return antwort(200, { id: `o${B.orders.length}`, status: 'filled', filled_qty: String(r['qty']), filled_avg_price: '95', side: r['side'] });
  }
  if (/\/orders\/o\d/.test(u.pathname)) {
    const o = B.orders.at(-1)!;
    return antwort(200, { id: 'o', status: 'filled', filled_qty: o.qty, filled_avg_price: '95', side: o.side });
  }
  if (u.pathname.includes('/positions')) {
    if (!B.lesbar) return antwort(500, {});
    if (u.pathname.endsWith('/positions')) return antwort(200, B.bestand ? [{ symbol: 'AAPL', avg_entry_price: '100', ...B.bestand }] : []);
    if (!B.einzelnLesbar) return antwort(200, B.bestand ?? {});
    return B.bestand ? antwort(200, { ...B.bestand, qty_available: B.bestand.qty.replace('-', '') }) : antwort(404, {});
  }
  if (u.pathname.endsWith('/orders')) return antwort(200, []);
  if (u.pathname.includes('/assets/')) return antwort(200, { symbol: 'AAPL', tradable: true, fractionable: true, shortable: true, status: 'active', class: 'us_equity' });
  return antwort(404, {});
};

const POS = 'users/u/positions/AAPL';
const auftrag = (side: 'buy' | 'sell', extra: D = { riskExit: 'stop_loss' }) =>
  executeTrade({ uid: 'u', symbol: 'AAPL', side, price: 95, source: 'engine', assetClass: 'stocks_us', ...extra }, DEFAULT_STRATEGY as Strategy, 'puls-x');
const live = { broker: { mode: 'live' as const } };

beforeEach(() => {
  S.store.clear();
  Object.assign(B, { bestand: { qty: '10', side: 'long' }, lesbar: true, einzelnLesbar: true, orders: [], storniert: 0 });
  // Live geschaltet, freigegeben, aber NICHT reif: Equity unter der Basis, keine Trades.
  vi.stubEnv('ALPACA_ALLOW_LIVE', '1');
  S.store.set('users/u', { wallet: { paperBalance: 1_000, baseCapital: 2_500 }, settings: { strategy: { broker: { mode: 'live' } } } });
  S.store.set('users/u/private/broker', { keyId: 'AKTEST', secretKey: 'x'.repeat(30), mode: 'live', accountId: 'echt' });
  S.store.set(POS, { symbol: 'AAPL', qty: 10, avgEntry: 100, openedAt: '2027-01-01T15:00:00Z', broker: true });
  vergissKillSwitch();
  vergissVerbindung('u');
  vi.stubGlobal('fetch', broker);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Ausstieg mit echtem Geld', () => {
  it('geht raus, auch wenn das Konto im Minus und deshalb nicht reif ist', async () => {
    expect(await nurAusstiege('u', live)).toBe(false); // nicht reif
    expect((await auftrag('sell')).executed).toBe(true);
    expect(B.orders).toEqual([{ host: 'api.alpaca.markets', side: 'sell', qty: '10' }]);
    expect(S.store.has(POS)).toBe(false);
  });
  it.each([
    ['ohne Betreiber-Freigabe', () => vi.stubEnv('ALPACA_ALLOW_LIVE', '')],
    ['mit Kill-Switch', () => void S.store.set('meta/live', { killSwitch: true })],
    ['mit Nutzer-Schalter auf Papier', () => void S.store.set('users/u', { ...S.store.get('users/u'), settings: { strategy: { broker: { mode: 'paper' } } } })],
  ])('%s: keine Order, nichts gebucht, Position bleibt geführt', async (_n, stelle) => {
    stelle();
    expect(await auftrag('sell')).toEqual({ executed: false, reason: 'broker_gesperrt' });
    B.lesbar = false; // „weiß nicht" ist kein „liegt dort nicht"
    expect((await auftrag('sell')).reason).toBe('broker_gesperrt');
    expect(B.orders).toEqual([]);
    expect(S.store.has(POS)).toBe(true);
  });
  it('gesperrt, aber die Position liegt gar nicht im echten Depot: das Buch schließt sie', async () => {
    vi.stubEnv('ALPACA_ALLOW_LIVE', '');
    B.bestand = null;
    expect((await auftrag('sell')).executed).toBe(true);
    expect(B.orders).toEqual([]);
  });
});

describe('nie ein Leerverkauf oder Kauf aus Versehen', () => {
  it('ohne Bestand beim Broker geht kein Verkauf raus, mit weniger Bestand nur dieser', async () => {
    B.bestand = null;
    expect((await auftrag('sell')).reason).toBe('broker_kein_bestand');
    B.bestand = { qty: '-3', side: 'short' };
    expect((await auftrag('sell')).reason).toBe('broker_kein_bestand');
    expect(B.orders).toEqual([]);
    B.bestand = { qty: '4', side: 'long' };
    expect((await auftrag('sell')).executed).toBe(true);
    expect(B.orders.map((o) => o.qty)).toEqual(['4']);
    expect(S.store.get(POS)).toMatchObject({ qty: 6 }); // Rest bleibt als Fehlbestand sichtbar
  });
  it('Bestand nicht lesbar → vertagt: nach „kein Bestand" darf ein einziger Aussetzer keinen Leerverkauf auslösen', async () => {
    B.bestand = null;
    expect((await auftrag('sell')).reason).toBe('broker_kein_bestand');
    B.lesbar = false;
    expect((await auftrag('sell')).reason).toBe('broker_nicht_erreichbar');
    expect(B.orders).toEqual([]);
  });
  it('… und der wachende Stop bleibt dabei stehen; der Wächter erfährt davon', async () => {
    S.store.set(POS, { ...S.store.get(POS), schutz: { orderId: 'stop1', stopPreis: 90, qty: 10 } });
    B.lesbar = false;
    expect((await auftrag('sell')).reason).toBe('broker_nicht_erreichbar');
    expect(B.storniert).toBe(0);
    expect(S.store.get(POS)!['schutz']).toMatchObject({ orderId: 'stop1' });
    expect(S.store.get('meta/health')).toHaveProperty('echtgeldWartet.at');
  });
  it('fehlt nur das Feld für die freie Menge, entscheidet die Gesamtliste — kein ewiges Vertagen', async () => {
    B.einzelnLesbar = false;
    expect((await auftrag('sell')).executed).toBe(true);
    expect(B.orders).toHaveLength(1);
  });
  it('auch auf Papier: eine reine Buch-Position wird nicht beim Broker aufgestockt', async () => {
    S.store.set('users/u/private/broker', { keyId: 'PKTEST', secretKey: 'x'.repeat(30), mode: 'paper' });
    S.store.set(POS, { ...S.store.get(POS), broker: false, core: true });
    vergissVerbindung('u');
    expect(await auftrag('buy', { qty: 5, core: true, aufstockung: true })).toEqual({ executed: false, reason: 'position_nur_im_buch' });
    expect(B.orders).toEqual([]);
  });
  it('selbst ein REIFES Konto kauft und leerverkauft nicht — der Riegel sitzt an der Order, nicht beim Aufrufer', async () => {
    S.store.set('users/u', { wallet: { paperBalance: 50_000, baseCapital: 40_000 }, settings: { strategy: { broker: { mode: 'live' } } } });
    S.store.set('users/u/stats/main', { trades: 500, profitFactor: 2, costs: { fees: 100, grossPnl: 9_000 } });
    for (let i = 0; i < 90; i++) S.store.set(`users/u/equity/d${i}`, { date: `d${i}`, equity: 50_000 });
    expect(await nurAusstiege('u', live)).toBe(true);
    const neu = (side: 'buy' | 'sell', x: D = {}) => executeTrade({ uid: 'u', symbol: 'MSFT', side, price: 95, qty: 10, source: 'engine', assetClass: 'stocks_us', ...x }, DEFAULT_STRATEGY as Strategy, 's');
    expect((await neu('buy')).reason).toBe('broker_gesperrt');
    expect((await neu('sell', { openShort: true })).reason).toBe('broker_gesperrt');
    expect((await neu('buy', { symbol: 'AAPL', aufstockung: true })).reason).toBe('broker_gesperrt');
    expect(B.orders).toEqual([]);
    expect((await auftrag('sell')).executed).toBe(true);
  });
  it.each([
    ['kein Bestand', null, 0],
    ['weniger Bestand', { qty: '4', side: 'long' }, 0],
    ['Gegenseite', { qty: '-10', side: 'short' }, 0],
    ['gedeckt', { qty: '10', side: 'long' }, 1],
  ])('Stop mit echtem Geld nur auf vorhandene Stücke: %s', async (_n, bestand, orders) => {
    B.bestand = bestand;
    const v = { mode: 'live' as const, schluessel: { keyId: 'AKTEST', secret: 'x'.repeat(30) } };
    const risk = { stopLossPct: 2, takeProfitPct: 4 };
    expect(await schutzAnlegen(v, 'u', 'AAPL', risk, 'stocks_us', 'scan')).toBe(orders === 1);
    expect(B.orders).toHaveLength(orders);
  });
  it.each([['riskExit', { riskExit: 'stop_loss' }], ['nurSchliessen', { nurSchliessen: true }]])('Position schon weg (%s): weder Verkauf noch Eindecken eröffnen etwas', async (_n, extra) => {
    S.store.delete(POS);
    for (const [s, x] of [['buy', {}], ['sell', { openShort: true }]] as const) {
      expect((await auftrag(s, { ...extra, ...x })).executed).toBe(false);
    }
    // … ebenso am Papier-Broker
    S.store.set('users/u/private/broker', { keyId: 'PKTEST', secretKey: 'x'.repeat(30), mode: 'paper' });
    vergissVerbindung('u');
    expect((await auftrag('buy', extra)).reason).toBe('keine_position');
    // … und auf einem reinen Buch-Konto.
    S.store.delete('users/u/private/broker');
    vergissVerbindung('u');
    expect(await auftrag('buy', extra)).toEqual({ executed: false, reason: 'keine_position' });
    expect(B.orders).toEqual([]);
    expect(S.store.has(POS)).toBe(false);
  });
  it('Einstiege: unreif nur im Buch, und gar nicht neben echten Positionen', async () => {
    expect(await executeTrade({ uid: 'u', symbol: 'MSFT', side: 'buy', price: 95, qty: 1, source: 'engine', assetClass: 'stocks_us' }, DEFAULT_STRATEGY as Strategy, 's')).toEqual({ executed: false, reason: 'broker_gesperrt' });
    S.store.set(POS, { ...S.store.get(POS), broker: false });
    expect((await executeTrade({ uid: 'u', symbol: 'MSFT', side: 'buy', price: 95, qty: 1, source: 'engine', assetClass: 'stocks_us' }, DEFAULT_STRATEGY as Strategy, 's')).executed).toBe(true);
    expect(B.orders).toEqual([]);
  });
});

describe('Positionen gehören zu einem Depot', () => {
  const key = { keyId: 'AKTEST', secret: 'x'.repeat(30) };
  const marke = (): unknown => S.store.get(POS)!['broker'];
  it('dasselbe Depot wieder verbunden → bleibt Broker-Position', async () => {
    S.store.delete('users/u/private/broker');
    S.store.set('users/u/private/depotZuletzt', { accountId: 'echt' });
    expect(await loeseFremdePositionen('u', 'echt', 'live', key)).toBe(0);
    expect(marke()).toBe(true);
  });
  it('anderes Depot → ab jetzt reine Buch-Position; ihr Verkauf erreicht das echte Depot nie', async () => {
    expect(await loeseFremdePositionen('u', 'neu', 'live', key)).toBe(1);
    expect(S.store.get(POS)).toMatchObject({ broker: false, schutz: null });
    expect((await auftrag('sell')).executed).toBe(true);
    expect(B.orders).toEqual([]);
  });
  it('A → B → A: zurück im alten Depot ist es wieder eine Broker-Position — wenn sie dort noch liegt', async () => {
    await loeseFremdePositionen('u', 'neu', 'live', key);
    expect(S.store.get(POS)).toMatchObject({ broker: false, ausDepot: 'echt' });
    S.store.set('users/u/private/broker', { accountId: 'neu' });
    B.bestand = null;
    await loeseFremdePositionen('u', 'echt', 'live', key);
    expect(marke()).toBe(false);
    B.bestand = { qty: '10', side: 'long' };
    await loeseFremdePositionen('u', 'echt', 'live', key);
    expect(marke()).toBe(true);
  });
  it('Herkunft unbekannt → der Bestand entscheidet; ohne Antwort wird nicht verbunden', async () => {
    S.store.set('users/u/private/broker', {});
    expect(await loeseFremdePositionen('u', 'echt', 'live', key)).toBe(0);
    B.lesbar = false;
    await expect(loeseFremdePositionen('u', 'echt', 'live', key)).rejects.toThrow('srv.verbindungFehlgeschlagen');
    B.lesbar = true;
    B.bestand = null;
    expect(await loeseFremdePositionen('u', 'echt', 'live', key)).toBe(1);
  });
});

describe('die Tagesläufe', () => {
  it('torFuer: Echtgeld sperrt nur Einstiege, PDT gilt hier nicht', () => {
    expect(torFuer({ handel: null, einstieg: null }, true)).toEqual({ handel: null, einstieg: 'live_verriegelt' });
    expect(torFuer({ handel: 'reset_laeuft', einstieg: null }, true).handel).toBe('reset_laeuft');
    expect(torFuer({ handel: null, einstieg: 'pdt_schutz' }, false).einstieg).toBeNull();
    expect(torFuer({ handel: null, einstieg: 'breaker_aktiv' }, false).einstieg).toBe('breaker_aktiv');
  });
  it('kein Lauf überspringt Echtgeld-Konten; Momentum bleibt dort im Wochentakt', () => {
    const lies = (f: string): string => readFileSync(join(import.meta.dirname, '..', 'src', 'scheduled', f), 'utf8');
    expect(lies('momentumRun.ts')).not.toContain('resolveBrokerMode');
    expect(lies('momentumRun.ts')).toContain("if (tore.einstieg && tore.einstieg !== 'live_verriegelt') {");
    expect(lies('umkehrLauf.ts')).toContain('roh.engine.running === true && mayTrade(d.data());');
    expect(lies('umkehrLauf.ts').match(/await toreFuer\(k, now\)/g)?.length).toBe(4);
    // Absichern und Nachbuchen brauchen keine Reife.
    for (const f of ['scanMarket.ts', 'riskPulse.ts', 'umkehrLauf.ts']) expect(lies(f), f).toContain('undefined, { ausstieg: true })');
  });
});
