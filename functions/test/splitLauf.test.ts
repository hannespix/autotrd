/**
 * Aktiensplits (02.01.2027): Ohne Umstellung hielte die Notbremse den alten
 * Einstand gegen den geteilten Kurs, verkaufte die alte Stückzahl und buchte
 * einen Verlust, den es nie gab. Geprüft am echten Lauf mit Attrappen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { brokerUmgestellt, glatterSplit, leseSplits, splitAnwenden, splitRuheSymbole, type Position } from '../../shared/src/index.js';

type D = Record<string, unknown>;
const W = vi.hoisted(() => ({ pos: new Map<string, Record<string, unknown>>(), stand: {} as Record<string, unknown>, verbunden: true }));
vi.mock('firebase-admin/firestore', () => {
  const ref = (pfad: string): D => ({ path: pfad, parent: { parent: { id: pfad.split('/')[1] } } });
  const snap = (pfad: string): D => ({ id: pfad.split('/').pop(), ref: ref(pfad), exists: W.pos.has(pfad), data: () => W.pos.get(pfad) });
  return {
    getFirestore: () => ({
      collectionGroup: () => ({ get: async () => ({ docs: [...W.pos.keys()].map(snap) }) }),
      doc: () => ({ set: async (v: D) => void (W.stand = v), get: async () => ({ data: () => W.stand }) }),
      runTransaction: async (f: (tx: D) => unknown) => f({
        get: async (r: { path: string }) => snap(r.path),
        update: (r: { path: string }, v: D) => void W.pos.set(r.path, { ...W.pos.get(r.path), ...v }),
      }),
    }),
    FieldPath: class {}, FieldValue: {}, Timestamp: {},
  };
});
vi.mock('../src/core/orderRouting.js', async (o) => ({
  ...(await o<object>()),
  brokerVerbindungLesend: async () => (W.verbunden ? { mode: 'paper', schluessel: { keyId: 'PKTEST', secret: 'x'.repeat(30) } } : null),
}));

import { readFileSync } from 'node:fs';
import { ohneSplitKurse } from '../src/core/splitKurse.js';
import { runSplitLauf } from '../src/scheduled/splitLauf.js';

const B = { menge: '100', splits: [] as D[], reverse: [] as D[], status: 200, yahoo: 0, yahooSplit: null as null | [number, number] };
const json = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body });
beforeEach(() => {
  Object.assign(B, { menge: '100', splits: [{ symbol: 'NFLX', new_rate: 10, old_rate: 1, ex_date: '2027-01-11' }], reverse: [], status: 200, yahoo: 0, yahooSplit: null });
  W.verbunden = true;
  W.pos.clear();
  W.stand = {};
  W.pos.set('users/u1/positions/NFLX', { symbol: 'NFLX', qty: 10, avgEntry: 1000, stopLoss: 850, takeProfit: null, highWater: 1100, openedAt: '2027-01-04T15:00:00Z', broker: true, schutz: { orderId: 's', stopPreis: 850, qty: 10 } });
  W.pos.set('users/u2/positions/NFLX', { symbol: 'NFLX', qty: 3, avgEntry: 1000, stopLoss: null, takeProfit: 1200, openedAt: '2027-01-04T15:00:00Z' });
  W.pos.set('users/u2/positions/SPY', { symbol: 'SPY', qty: 5, avgEntry: 680, stopLoss: null, takeProfit: null, openedAt: '2027-01-04T15:00:00Z' });
  vi.stubEnv('ALPACA_API_KEY', 'PKDATEN12345');
  vi.stubEnv('ALPACA_SECRET_KEY', 'geheimgeheimgeheim');
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/v1/corporate-actions')) return json(B.status, { corporate_actions: { forward_splits: B.splits, reverse_splits: B.reverse }, next_page_token: null });
    if (url.includes('yahoo')) {
      B.yahoo += 1;
      return json(200, { chart: { result: [{ events: url.includes('NFLX') && B.yahooSplit ? { splits: { a: { date: Date.parse('2027-01-11T14:30:00Z') / 1000, numerator: B.yahooSplit[0], denominator: B.yahooSplit[1] } } } : undefined }] } });
    }
    return json(200, { qty: B.menge, qty_available: B.menge, side: 'long' });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const um = (min: string) => runSplitLauf(new Date(`2027-01-11T14:${min}:00Z`));
const u1 = () => W.pos.get('users/u1/positions/NFLX')!;

describe('splitLauf', () => {
  it('10:1: Menge mal zehn, alle Kurse durch zehn, eingesetzter Betrag gleich — andere Werte unberührt', async () => {
    expect(await um('20')).toEqual({ splits: 1, angepasst: 2, wartet: 0 });
    expect(u1()).toMatchObject({ qty: 100, avgEntry: 100, stopLoss: 85, highWater: 110, takeProfit: null, schutz: { orderId: 's', stopPreis: 85, qty: 100 } });
    expect(W.pos.get('users/u2/positions/NFLX')).toMatchObject({ qty: 30, avgEntry: 100, takeProfit: 120 });
    expect(W.pos.get('users/u2/positions/SPY')).toMatchObject({ qty: 5, avgEntry: 680 });
    expect(JSON.stringify(W.stand)).not.toContain('u1');
  });
  it('zweimal gelaufen heißt nicht zweimal geteilt', async () => {
    await um('20');
    expect((await um('27')).angepasst).toBe(0);
    expect(u1()['qty']).toBe(100);
  });
  it('hat der Broker noch nicht umgestellt, wartet der erste Lauf und der zweite stellt trotzdem um', async () => {
    B.menge = '10';
    expect(await um('20')).toMatchObject({ angepasst: 1, wartet: 1 });
    expect(u1()['qty']).toBe(10);
    await um('27');
    expect(u1()).toMatchObject({ qty: 100, avgEntry: 100 });
  });
  it('Zusammenlegung: es zählt die Stückzahl des Brokers, der Stop bleibt für die Schutz-Runde erkennbar tot', async () => {
    B.splits = [];
    B.reverse = [{ symbol: 'NFLX', new_rate: 1, old_rate: 4, ex_date: '2027-01-11', new_symbol: '' }];
    B.menge = '2'; // 2,5 → 2 und ein Bruchteil in Bargeld
    await um('20');
    expect(u1()).toMatchObject({ qty: 2, avgEntry: 4000, schutz: { orderId: 's', qty: 10 } });
  });
  it.each([['Ausfall oder Tarif', 403], ['leere Antwort', 200]])('kennt Alpaca den Split nicht (%s), springt Yahoo ein', async (_n, status) => {
    B.status = status;
    B.splits = [];
    B.yahooSplit = [10, 1];
    expect((await um('20')).angepasst).toBe(2);
    expect(u1()).toMatchObject({ qty: 100, avgEntry: 100 });
    expect(W.stand['alpacaOk']).toBe(status === 200);
  });
  it('Yahoos Abspaltungen sind keine Splits, und Yahoo allein erzwingt beim Broker nichts', async () => {
    B.splits = [];
    B.yahooSplit = [1253, 1000]; // GE, 02.04.2024
    B.menge = '10';
    expect(await um('27')).toEqual({ splits: 0, angepasst: 0, wartet: 0 });
    B.yahooSplit = [10, 1];
    expect(await um('27')).toMatchObject({ angepasst: 1, wartet: 1 }); // nur das Buch-Konto
    expect(u1()['qty']).toBe(10);
  });
  it('am Ex-Tag aus dem Depot übernommen → schon umgestellt, auch der letzte Lauf teilt nicht noch einmal', async () => {
    W.pos.set('users/u1/positions/NFLX', { ...u1(), qty: 100, avgEntry: 100, mengeStandAt: '2027-01-11T14:22:00Z' });
    await um('27');
    expect(u1()).toMatchObject({ qty: 100, avgEntry: 100 });
  });
  it('übernommen, BEVOR der Broker umstellte → zeigt er jetzt die geteilte Zahl, wird umgestellt', async () => {
    W.pos.set('users/u1/positions/NFLX', { ...u1(), mengeStandAt: '2027-01-11T05:30:00Z' });
    await um('20');
    expect(u1()).toMatchObject({ qty: 100, avgEntry: 100 });
  });
  it('Zusammenlegung ohne Bestätigung: im letzten Lauf nur ganze Stücke', async () => {
    Object.assign(B, { splits: [], reverse: [{ symbol: 'NFLX', new_rate: 1, old_rate: 4, ex_date: '2027-01-11' }], menge: '10' });
    await um('27');
    expect(u1()).toMatchObject({ qty: 2, avgEntry: 4000 });
  });
  it('bis 09:40 gibt es für die gesplittete Aktie keinen Kurs — für alle anderen schon', async () => {
    await um('20');
    const k = new Map([['NFLX', 1000], ['SPY', 680]]);
    expect([...(await ohneSplitKurse(k, new Date('2027-01-11T14:35:00Z'))).keys()]).toEqual(['SPY']);
    expect((await ohneSplitKurse(k, new Date('2027-01-11T14:45:00Z'))).size).toBe(2);
    expect(k.size).toBe(2); // die Karte des Aufrufers bleibt heil
    // Alle drei Läufe, die um diese Zeit handeln oder bewerten, gehen hier durch.
    for (const [d, s] of [['riskPulse', 'ohneSplitKurse(await getSparkBatch('], ['umkehrLauf', 'ohneSplitKurse(await getSparkBatch('], ['scanMarket', 'executeUserTrades(await ohneSplitKurse(marketData']])
      expect(readFileSync(new URL(`../src/scheduled/${d}.ts`, import.meta.url), 'utf8'), d).toContain(s);
  });
  it.each([[0.8, 2, 1], [1, 1, 2]])('übernommenes Bruchstück (%s, Split %s:%s): Broker unverändert → nie noch einmal teilen', async (qty, neu, alt) => {
    B.splits = [{ symbol: 'NFLX', new_rate: neu, old_rate: alt, ex_date: '2027-01-11' }];
    B.menge = String(qty);
    W.pos.set('users/u1/positions/NFLX', { ...u1(), qty, avgEntry: 500, mengeStandAt: '2027-01-11T14:22:00Z' });
    for (const t of ['2027-01-11T14:27:00Z', '2027-01-12T14:20:00Z']) await runSplitLauf(new Date(t));
    expect(u1()).toMatchObject({ qty, avgEntry: 500 });
  });
  it('fällt die Quelle im zweiten Lauf aus, ruht der Kurs trotzdem weiter', async () => {
    await um('20');
    Object.assign(B, { status: 500, splits: [] });
    await um('27');
    expect(splitRuheSymbole(W.stand['splits'], new Date('2027-01-11T14:31:00Z'))).toEqual(['NFLX']);
  });
  it('hält der Broker fremde Stücke derselben Aktie, wächst nur der eigene Teil', async () => {
    B.splits = [{ symbol: 'NFLX', new_rate: 2, old_rate: 1, ex_date: '2027-01-11' }];
    B.menge = '200'; // 180 davon hat der Inhaber selbst gekauft
    await um('20');
    expect(u1()['qty']).toBe(20);
  });
  it('ein ausgefallener Ex-Tag wird nachgeholt, sobald der Broker die neue Zahl zeigt — Buch-Konten nicht', async () => {
    await runSplitLauf(new Date('2027-01-13T14:20:00Z'));
    expect(u1()['qty']).toBe(100);
    expect(W.pos.get('users/u2/positions/NFLX')!['qty']).toBe(3);
  });
  it('beim Nachholen zählt nur die genaue Zahl (Buch 10 + 5 nachgekauft, Broker 105)', async () => {
    W.pos.set('users/u1/positions/NFLX', { ...u1(), qty: 15 });
    B.menge = '105';
    expect((await runSplitLauf(new Date('2027-01-13T14:20:00Z'))).wartet).toBe(1);
    expect(u1()['qty']).toBe(15);
  });
  it('nur der Ex-Tag selbst, und nie eine erst danach eröffnete Position', async () => {
    B.splits = [{ symbol: 'NFLX', new_rate: 10, old_rate: 1, ex_date: '2027-01-12' }];
    expect((await um('20')).angepasst).toBe(0);
    B.splits = [{ symbol: 'NFLX', new_rate: 10, old_rate: 1, ex_date: '2027-01-11' }];
    W.pos.set('users/u1/positions/NFLX', { ...u1(), openedAt: '2027-01-11T14:10:00Z' });
    expect((await um('20')).angepasst).toBe(1); // nur u2
  });
});

describe('die Rechenregeln', () => {
  it('je Ex-Tag genau einmal, auch wenn zwei Quellen den Faktor verschieden schreiben', () => {
    const p = { symbol: 'A', qty: 10, avgEntry: 100, stopLoss: null, takeProfit: null, openedAt: '2027-01-04T15:00:00Z', kiStop: { level: 95, grund: 'ki_unklar', newsId: 'n', gesetztAt: '' } } as Position;
    const eins = splitAnwenden(p, { symbol: 'A', faktor: 1.25, exTag: '2027-01-11' })!;
    expect(eins).toMatchObject({ qty: 12.5, avgEntry: 80, kiStop: { level: 76, newsId: 'n' } });
    expect(splitAnwenden({ ...p, ...eins }, { symbol: 'A', faktor: 1.253, exTag: '2027-01-11' })).toBeNull();
  });
  it('glatterSplit: echte Verhältnisse ja, Abspaltungen nein', () => {
    for (const [a, b] of [[10, 1], [3, 2], [5, 4], [1, 50], [2000, 1000]]) expect(glatterSplit(a!, b!), `${a}:${b}`).toBe(true);
    for (const [a, b] of [[1253, 1000], [1196, 1000], [1061, 1000], [21, 20], [1.5, 1], [0, 1]]) expect(glatterSplit(a!, b!), `${a}:${b}`).toBe(false);
  });
  it('Kursruhe: nur am Ex-Tag und nur von 09:20 bis 09:40 New York, Sommer wie Winter', () => {
    const f = [{ symbol: 'NFLX', faktor: 10, exTag: '2027-01-11' }, { symbol: 'X', faktor: 2, exTag: '2027-07-12' }, null];
    expect(splitRuheSymbole(f, new Date('2027-01-11T14:39:59Z'))).toEqual(['NFLX']);
    expect(splitRuheSymbole(f, new Date('2027-01-11T14:40:00Z'))).toEqual([]);
    expect(splitRuheSymbole(f, new Date('2027-01-12T14:30:00Z'))).toEqual([]);
    expect(splitRuheSymbole(f, new Date('2027-07-12T13:35:00Z'))).toEqual(['X']);
    expect(splitRuheSymbole(undefined, new Date('2027-01-11T14:30:00Z'))).toEqual([]);
  });
  it('Short: den Kauf-Stop passt der Broker nicht an — der alte Stand bleibt, damit die Schutz-Runde ihn ersetzt', () => {
    const p = { symbol: 'A', side: 'short', qty: 10, avgEntry: 1000, stopLoss: 1150, takeProfit: null, openedAt: '2027-01-04T15:00:00Z', schutz: { orderId: 's', stopPreis: 1150, qty: 10 } } as Position;
    const neu = splitAnwenden(p, { symbol: 'A', faktor: 10, exTag: '2027-01-11' })!;
    expect(neu).toMatchObject({ qty: 100, stopLoss: 115 });
    expect(neu.schutz).toBeUndefined();
  });
  it('leseSplits verwirft Unbrauchbares', () => {
    const f = (x: D) => leseSplits({ corporate_actions: { forward_splits: [{ symbol: 'A', ex_date: '2027-01-11', new_rate: 2, old_rate: 1, ...x }] } });
    expect(f({})).toEqual([{ symbol: 'A', faktor: 2, exTag: '2027-01-11' }]);
    for (const x of [{ old_rate: 0 }, { new_rate: 1 }, { new_rate: 'x' }, { symbol: null }, { ex_date: undefined }, { new_rate: 5_000 }]) expect(f(x)).toEqual([]);
    for (const x of [null, {}, { corporate_actions: null }, { corporate_actions: { forward_splits: {} } }]) expect(leseSplits(x)).toEqual([]);
  });
  it('brokerUmgestellt entscheidet nach dem näheren Stand, auch bei 3:2 und kleinen Mengen', () => {
    expect(brokerUmgestellt(1, 1.5, 1)).toBe(false);
    expect(brokerUmgestellt(1, 1.5, 1.5)).toBe(true);
    expect(brokerUmgestellt(2.5, 1 / 50, 0)).toBe(true);
    expect(brokerUmgestellt(100, 10, 100)).toBe(false);
  });
  it('ein Short wird genauso umgestellt', () => {
    const p = { symbol: 'A', qty: 5, avgEntry: 300, side: 'short', lowWater: 280, stopLoss: 330, takeProfit: null, openedAt: '2027-01-04T15:00:00Z' } as Position;
    expect(splitAnwenden(p, { symbol: 'A', faktor: 3, exTag: '2027-01-11' })).toMatchObject({ qty: 15, avgEntry: 100, lowWater: 93.333333, stopLoss: 110 });
  });
});
