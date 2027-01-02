/**
 * Tests des Order-Routings (M13) — die Schicht, an der aus einer Entscheidung
 * eine echte Order wird.
 *
 * Der Schwerpunkt liegt auf den Fällen, in denen ein Fehler nicht auffällt:
 *
 *   - Eine Order, die NICHT gefüllt wurde, darf niemals als Trade gebucht
 *     werden. Ein Buch, das Positionen führt, die es nicht gibt, ist
 *     schlimmer als eines mit einer Lücke — die Lücke fällt beim Abgleich
 *     auf, die Erfindung nicht.
 *   - Eine TEILausführung muss mit der ausgeführten Menge gebucht werden,
 *     nicht mit der geplanten.
 *   - Die geplante Menge muss dieselbe Regel benutzen wie die Buchung —
 *     zwei Fassungen derselben Mengenlogik driften garantiert auseinander.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_STRATEGY, type Position, type Strategy } from '../../shared/src/index.js';
import {
  abgleich,
  alpacaAsset,
  alpacaOrdersGeschlossen,
  alpacaOrdersOffen,
  warteAufFill,
} from '../src/core/alpacaBroker.js';
import { planeMenge, type TradeRequest } from '../src/core/broker.js';
import {
  assetAuskunft,
  assetStand,
  brokerVorpruefung,
  brokerVerbindung,
  brokerVerbindungLesend,
  routeOrder,
  SCHLIESSEND_STORNO_FRIST_MS,
  SCHLIESSEND_STORNO_NACHFRAGEN,
  SCHREIBWEISE_V,
  vergissAssets,
  vergissKillSwitch,
  vergissVerbindung,
} from '../src/core/orderRouting.js';

/* Firestore-Attrappe für den Verbindungs-Cache. Sie muss vor den Importen
 * greifen — deshalb `vi.hoisted`, sonst liefe `holt` erst nach dem Mock. */
const { holt, setzt, statsHolt, equityAnzahl } = vi.hoisted(() => ({
  holt: vi.fn(),
  setzt: vi.fn(async () => undefined),
  /** users/{uid}/stats/main — Grundlage der Live-Reife (Audit K-1). */
  statsHolt: vi.fn(async () => ({ exists: false, get: () => undefined, data: () => ({}) })),
  /** Länge der Equity-Serie für die Reife-Messstrecke. */
  equityAnzahl: { wert: 0 },
}));
/** Letzter Equity-Stand gegen die Basis von 100.000 $ — offene Verluste zählen zur Reife. */
const equityStand = { wert: 101_000 };
vi.mock('firebase-admin/firestore', () => ({
  getFirestore: () => ({
    doc: () => ({ get: holt, set: setzt }),
    // Nur für `reifeFuerKonto` (liveGate): users/{uid}/stats/main lesen und
    // die Equity-Serie zählen. Alles andere läuft über `doc` oben.
    collection: () => ({
      doc: () => ({
        get: async () => ({ get: (f: string) => (f === 'wallet.baseCapital' ? 100_000 : undefined) }),
        collection: (name: string) =>
          name === 'equity'
            ? {
                orderBy: () => ({ limit: () => ({ get: async () => ({ docs: [{ get: () => equityStand.wert }] }) }) }),
                count: () => ({
                  get: async () => ({ data: () => ({ count: equityAnzahl.wert }) }),
                }),
              }
            : { doc: () => ({ get: statsHolt }) },
      }),
    }),
  }),
  FieldPath: class {},
  FieldValue: { increment: () => 0, delete: () => 0 },
  Timestamp: { now: () => 0 },
}));
/**
 * Doc-Attrappe: `get(feldname)` wie bei Firestore, nicht als Objekt.
 *
 * `data()` kam am 11.08. dazu, als der Asset-Cache auf Shards umgestellt
 * wurde (ein Dokument je Symbol-Block statt eines für alle). Der Leser
 * übernimmt jetzt den ganzen Block in die Prozess-Map, statt nur das eine
 * gesuchte Feld — deshalb braucht er das vollständige Dokument.
 */
const feld = (daten: Record<string, unknown>) => ({
  exists: Object.keys(daten).length > 0,
  get: (k: string) => daten[k],
  data: () => daten,
});

const SCHLUESSEL = { keyId: 'PKTEST0000000001', secret: 'GEHEIM0000000001' };
/** Ohne Pause und mit wenigen Versuchen — der Test misst Logik, nicht Geduld. */
const SCHNELL = { versuche: 2, pauseMs: 0 };

/** Antwort-Attrappe: liefert der Reihe nach die übergebenen Körper. */
const antworten = (...koerper: unknown[]): ReturnType<typeof vi.fn> => {
  let i = 0;
  return vi.fn(async () => {
    const b = koerper[Math.min(i++, koerper.length - 1)];
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(b),
    } as unknown as Response;
  });
};

describe('warteAufFill', () => {
  it('nimmt einen vollständigen Fill an', async () => {
    const f = antworten({ id: 'o1', status: 'filled', filled_qty: '10', filled_avg_price: '101.5' });
    const fill = await warteAufFill('paper', 'o1', SCHLUESSEL, { versuche: 2, pauseMs: 0 }, f);
    expect(fill?.ausfuehrungskurs).toBe(101.5);
    expect(fill?.qty).toBe(10);
    expect(fill?.status).toBe('filled');
  });

  it('nimmt eine TEILausführung an — mit der tatsächlichen Menge', async () => {
    const f = antworten({
      id: 'o1',
      status: 'partially_filled',
      filled_qty: '4',
      filled_avg_price: '99.25',
    });
    const fill = await warteAufFill('paper', 'o1', SCHLUESSEL, { versuche: 2, pauseMs: 0 }, f);
    expect(fill?.qty).toBe(4);
    expect(fill?.ausfuehrungskurs).toBe(99.25);
  });

  it('gibt bei abgelehnter Order sofort auf (kein Warten auf ein Wunder)', async () => {
    const f = antworten({ id: 'o1', status: 'rejected' });
    const fill = await warteAufFill('paper', 'o1', SCHLUESSEL, { versuche: 5, pauseMs: 0 }, f);
    expect(fill).toBeNull();
    // Ein einziger Abruf: Der Endzustand ist erreicht, weitere Versuche
    // wären reine Wartezeit im Scan.
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('gibt nach den Versuchen auf, wenn die Order offen bleibt', async () => {
    const f = antworten({ id: 'o1', status: 'new' });
    const fill = await warteAufFill('paper', 'o1', SCHLUESSEL, { versuche: 3, pauseMs: 0 }, f);
    expect(fill).toBeNull();
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('wertet einen Fill ohne Kurs NICHT als Ausführung', async () => {
    // Der gefährliche Fall: status sagt „filled", aber der Kurs fehlt. Mit
    // Kurs 0 gebucht wäre der Einstand null und jeder spätere P&L absurd.
    const f = antworten({ id: 'o1', status: 'filled', filled_qty: '10', filled_avg_price: '0' });
    const fill = await warteAufFill('paper', 'o1', SCHLUESSEL, { versuche: 1, pauseMs: 0 }, f);
    expect(fill).toBeNull();
  });
});

describe('routeOrder', () => {
  const auftrag = { uid: 'u1', symbol: 'AAPL', side: 'buy' as const, qty: 5, laufId: 'scan-1' };

  it('meldet Ausführung mit echtem Kurs und Order-Kennung', async () => {
    const f = antworten(
      { id: 'ord-42', status: 'accepted' },
      { id: 'ord-42', status: 'filled', filled_qty: '5', filled_avg_price: '190.12' },
    );
    const r = await routeOrder({ mode: 'paper', schluessel: SCHLUESSEL }, auftrag, f, SCHNELL);
    expect(r).toEqual({
      ausgefuehrt: true,
      fillPreis: 190.12,
      fillMenge: 5,
      brokerOrderId: 'ord-42',
    });
  });

  it('gibt bei Teilausführung die AUSGEFÜHRTE Menge zurück', async () => {
    const f = antworten(
      { id: 'ord-43', status: 'accepted' },
      { id: 'ord-43', status: 'partially_filled', filled_qty: '2', filled_avg_price: '190' },
    );
    const r = await routeOrder({ mode: 'paper', schluessel: SCHLUESSEL }, auftrag, f, SCHNELL);
    expect(r.fillMenge).toBe(2);
  });

  it('meldet NICHT ausgeführt, wenn kein Fill kommt', async () => {
    const f = antworten({ id: 'ord-44', status: 'accepted' }, { id: 'ord-44', status: 'new' });
    const r = await routeOrder({ mode: 'paper', schluessel: SCHLUESSEL }, auftrag, f, SCHNELL);
    expect(r.ausgefuehrt).toBe(false);
    expect(r.grund).toBe('kein_fill');
    expect(r.fillPreis).toBeUndefined();
  });

  it('meldet NICHT ausgeführt, wenn der Broker einen Fehler liefert', async () => {
    const f = vi.fn(
      async () =>
        ({
          ok: false,
          status: 403,
          text: async () => 'forbidden',
        }) as unknown as Response,
    );
    const r = await routeOrder({ mode: 'paper', schluessel: SCHLUESSEL }, auftrag, f, SCHNELL);
    expect(r.ausgefuehrt).toBe(false);
    expect(r.grund).toBe('broker_fehler');
  });

  it('sendet gar nicht erst bei Menge 0', async () => {
    const f = antworten({});
    const r = await routeOrder(
      { mode: 'paper', schluessel: SCHLUESSEL },
      { ...auftrag, qty: 0 },
      f,
      SCHNELL,
    );
    expect(r).toEqual({ ausgefuehrt: false, grund: 'menge_null' });
    expect(f).not.toHaveBeenCalled();
  });
});

describe('planeMenge', () => {
  const strat = (): Strategy => {
    const s = structuredClone(DEFAULT_STRATEGY);
    s.broker.initialCapital = 10_000;
    s.engine.maxPositionPct = 10;
    return s;
  };
  const req = (over: Partial<TradeRequest> = {}): TradeRequest => ({
    uid: 'u1',
    symbol: 'AAPL',
    side: 'buy',
    price: 100,
    source: 'engine',
    ...over,
  });
  const pos = (over: Partial<Position> = {}): Position => ({
    symbol: 'AAPL',
    qty: 7,
    avgEntry: 100,
    stopLoss: null,
    takeProfit: null,
    openedAt: '2026-08-05T10:00:00.000Z',
    ...over,
  });

  it('schließt IMMER die volle Position — nie mehr, nie weniger', () => {
    const m = planeMenge(req({ side: 'sell' }), strat(), {
      balance: 10_000,
      position: pos(),
      effPreis: 100,
      fractional: false,
    });
    expect(m).toBe(7);
  });

  it('deckt einen Short mit der offenen Menge ein', () => {
    const m = planeMenge(req({ side: 'buy' }), strat(), {
      balance: 10_000,
      position: pos({ side: 'short', qty: 3 }),
      effPreis: 100,
      fractional: false,
    });
    expect(m).toBe(3);
  });

  it('nimmt eine ausdrücklich gewünschte Menge unverändert', () => {
    const m = planeMenge(req({ qty: 2 }), strat(), {
      balance: 10_000,
      position: null,
      effPreis: 100,
      fractional: false,
    });
    expect(m).toBe(2);
  });

  it('rechnet die Einstiegsgröße wie sizeOrder — 10 % von 10.000 zu 100', () => {
    const m = planeMenge(req(), strat(), {
      balance: 10_000,
      position: null,
      effPreis: 100,
      fractional: false,
    });
    expect(m).toBe(10);
  });
});

/* ── Verbindungs-Cache (M13) ───────────────────────────────────────────────
 *
 * Der Cache spart je Konto und Scan bis zu zehn identische Firestore-Reads.
 * Geprüft wird nicht das Sparen, sondern die zwei Richtungen, in denen er
 * Schaden anrichten könnte.
 */
describe('brokerVerbindung — Cache', () => {
  afterEach(() => {
    holt.mockClear();
    for (const uid of ['u-mit', 'u-ohne', 'u-fehler']) vergissVerbindung(uid);
  });

  it('liest innerhalb der Minute nur EINMAL — der Kern der Ersparnis', async () => {
    holt.mockResolvedValue(feld({ keyId: 'PK1', secretKey: 'S1', mode: 'paper' }));
    const a = await brokerVerbindung('u-mit', 1_000);
    const b = await brokerVerbindung('u-mit', 40_000);
    expect(a).toEqual({ mode: 'paper', schluessel: { keyId: 'PK1', secret: 'S1' } });
    expect(b).toEqual(a);
    expect(holt).toHaveBeenCalledTimes(1);
  });

  it('liest nach Ablauf des TTL wieder', async () => {
    holt.mockResolvedValue(feld({ keyId: 'PK1', secretKey: 'S1', mode: 'paper' }));
    await brokerVerbindung('u-mit', 1_000);
    await brokerVerbindung('u-mit', 62_000);
    expect(holt).toHaveBeenCalledTimes(2);
  });

  it('merkt sich auch „kein Broker" — der Normalfall darf nicht der teuerste sein', async () => {
    holt.mockResolvedValue(feld({}));
    expect(await brokerVerbindung('u-ohne', 1_000)).toBeNull();
    expect(await brokerVerbindung('u-ohne', 2_000)).toBeNull();
    expect(holt).toHaveBeenCalledTimes(1);
  });

  it('cacht einen FEHLER nicht — sonst wäre das Routing eine Minute lang still', async () => {
    holt.mockRejectedValue(new Error('Firestore weg'));
    expect(await brokerVerbindung('u-fehler', 1_000)).toBeNull();
    expect(await brokerVerbindung('u-fehler', 1_500)).toBeNull();
    expect(holt).toHaveBeenCalledTimes(2);
  });

  it('vergisst auf Zuruf — ein Trennen darf den Cache nicht überdauern', async () => {
    holt.mockResolvedValue(feld({ keyId: 'PK1', secretKey: 'S1', mode: 'paper' }));
    await brokerVerbindung('u-mit', 1_000);
    vergissVerbindung('u-mit');
    await brokerVerbindung('u-mit', 1_100);
    expect(holt).toHaveBeenCalledTimes(2);
  });
});

/* ── Echtgeld-Verriegelung (05.08.) ────────────────────────────────────────
 *
 * Seit Echtgeld-Schlüssel in der App hinterlegt werden dürfen, gibt es einen
 * Weg, den es vorher nicht gab: Ein `AK…` im Dokument ergibt `mode: 'live'`,
 * und ohne Sperre schickte `routeOrder` die nächste Order an den
 * Echtgeld-Endpunkt — ohne dass jemand etwas scharf geschaltet hätte.
 *
 * Das ist der teuerste denkbare Fehler dieser Codebasis. Entsprechend wird
 * er von beiden Seiten geprüft: Das Order-Routing muss schweigen, der
 * lesende Abgleich muss trotzdem funktionieren.
 */
describe('Echtgeld-Schlüssel und Order-Routing', () => {
  afterEach(() => {
    holt.mockClear();
    delete process.env.ALPACA_ALLOW_LIVE;
    // Der Kill-Switch-Cache ist modul-global — liegen lassen hieße, dass
    // ein späterer Test den Zustand DIESES Tests erbt.
    vergissKillSwitch();
    for (const uid of ['u-live', 'u-paper']) vergissVerbindung(uid);
    equityAnzahl.wert = 0;
  });

  it('gibt für ORDERS nichts zurück, solange Echtgeld nicht freigegeben ist', async () => {
    holt.mockResolvedValue(feld({ keyId: 'AK1', secretKey: 'S1', mode: 'live' }));
    expect(await brokerVerbindung('u-live', 1_000)).toBeNull();
  });

  it('gibt dieselbe Verbindung zum LESEN heraus — dafür ist sie hinterlegt', async () => {
    holt.mockResolvedValue(feld({ keyId: 'AK1', secretKey: 'S1', mode: 'live' }));
    const v = await brokerVerbindungLesend('u-live', 1_000);
    expect(v).toEqual({ mode: 'live', schluessel: { keyId: 'AK1', secret: 'S1' } });
  });

  it('Env-Flag + AK-Schlüssel allein schalten NICHTS scharf (Audit K-1)', async () => {
    // Der alte Vertrag dieses Tests WAR der Audit-Befund: Betreiber-Freigabe
    // plus Schlüssel-Präfix genügten für Live-Routing — ohne Nutzer-Schalter,
    // ohne Reife. Jetzt bleibt die Order im Buch, solange der Schalter des
    // Nutzers nicht ausdrücklich auf live steht.
    process.env.ALPACA_ALLOW_LIVE = '1';
    holt
      .mockResolvedValueOnce(feld({ keyId: 'AK1', secretKey: 'S1', mode: 'live' }))
      .mockResolvedValueOnce(feld({ killSwitch: false }))
      .mockResolvedValueOnce(feld({})); // User-Doc ohne live-Schalter
    expect(await brokerVerbindung('u-live', 1_000)).toBeNull();
  });

  it('routet erst, wenn die GANZE Drei-Guard-Kette ja sagt', async () => {
    process.env.ALPACA_ALLOW_LIVE = '1';
    holt
      .mockResolvedValueOnce(feld({ keyId: 'AK1', secretKey: 'S1', mode: 'live' }))
      .mockResolvedValueOnce(feld({ killSwitch: false }))
      .mockResolvedValueOnce(feld({ 'settings.strategy.broker.mode': 'live' }));
    // Reife bestanden: 250 Trades, PF 1,6, FeeShare 2 %, 40 Tage Strecke.
    statsHolt.mockResolvedValueOnce(
      feld({ trades: 250, profitFactor: 1.6, costs: { fees: 100, grossPnl: 5_000 } }),
    );
    equityAnzahl.wert = 40;
    const v = await brokerVerbindung('u-live', 1_000);
    expect(v?.mode).toBe('live');
  });

  it('Schalter live, aber Reife fehlt → Order bleibt im Buch', async () => {
    process.env.ALPACA_ALLOW_LIVE = '1';
    holt
      .mockResolvedValueOnce(feld({ keyId: 'AK1', secretKey: 'S1', mode: 'live' }))
      .mockResolvedValueOnce(feld({ killSwitch: false }))
      .mockResolvedValueOnce(feld({ 'settings.strategy.broker.mode': 'live' }));
    statsHolt.mockResolvedValueOnce(feld({ trades: 3 })); // weit unter der Reife
    equityAnzahl.wert = 2;
    expect(await brokerVerbindung('u-live', 1_000)).toBeNull();
  });

  it('lässt Papierkonten davon unberührt', async () => {
    holt.mockResolvedValue(feld({ keyId: 'PK1', secretKey: 'S1', mode: 'paper' }));
    expect((await brokerVerbindung('u-paper', 1_000))?.mode).toBe('paper');
  });

  it('liefert nichts, wenn das Geheimnis nicht entschlüsselbar ist', async () => {
    // Kaputtes Chiffrat heißt: falscher Hauptschlüssel oder manipulierte
    // Daten. Beides darf NICHT als Zugangsdaten an einen Broker gehen —
    // lieber keine Verbindung als eine mit geratenem Inhalt.
    holt.mockResolvedValue(feld({ keyId: 'PK1', secretKey: 'v1:a:b:c', mode: 'paper' }));
    expect(await brokerVerbindungLesend('u-paper', 1_000)).toBeNull();
  });
});

/* ── Richtung der Drift entscheidet über die Sperre (Live-Fund 05.08.) ──────
 *
 * Der erste Betriebstag hat gezeigt, dass „jede Abweichung sperrt" zu grob
 * ist: Ein Konto mit leerem Buch und Beständen beim Broker wurde dauerhaft
 * gesperrt, obwohl die Engine mit diesen Beständen nichts zu tun hat.
 *
 * Diese Tests halten die Asymmetrie fest. Sie ist die gleiche Regel wie
 * überall in der Risiko-Hülle: die gefährliche Richtung hart, die harmlose
 * sichtbar.
 */
describe('abgleich — Vorzeichen der Differenz', () => {
  it('meldet Fehlbestand positiv: Buch hat mehr als der Broker', () => {
    const d = abgleich([{ symbol: 'AAPL', qty: 10 }], []);
    expect(d).toHaveLength(1);
    expect(d[0]!.differenz).toBeGreaterThan(0);
  });

  it('meldet Fremdbestand negativ: nur beim Broker vorhanden', () => {
    const d = abgleich([], [{ symbol: 'AAPL', qty: 10, seite: 'long', einstand: 100 }]);
    expect(d).toHaveLength(1);
    expect(d[0]!.differenz).toBeLessThan(0);
  });

  it('unterscheidet Long und Short bei gleicher Menge', () => {
    // Ein Long von 10 und ein Short von 10 sind nicht dasselbe. Ohne
    // Vorzeichen sähe das wie Übereinstimmung aus — und die Engine hielte
    // ein Depot für abgeglichen, das in die Gegenrichtung zeigt.
    const d = abgleich(
      [{ symbol: 'AAPL', qty: 10, side: 'short' }],
      [{ symbol: 'AAPL', qty: 10, seite: 'long', einstand: 100 }],
    );
    expect(d).toHaveLength(1);
    expect(d[0]!.differenz).toBe(-20);
  });

  it('meldet nichts, wenn beide Seiten übereinstimmen', () => {
    expect(
      abgleich(
        [{ symbol: 'AAPL', qty: 10 }],
        [{ symbol: 'AAPL', qty: 10, seite: 'long', einstand: 100 }],
      ),
    ).toHaveLength(0);
  });
});

/* ── Order-Historie für die Depot-Übernahme (Vorfall 05.08.) ────────────────
 *
 * Am 05.08. hat die Engine real beim Broker gekauft, und das Buch wurde per
 * Reset geleert. Die geschlossenen Orders sind die einzige Quelle, aus der
 * sich die Historie zurückgewinnen lässt — entsprechend darf das Parsing
 * weder stornierte Orders als Trades erfinden noch echte Fills verlieren.
 */
describe('alpacaOrdersGeschlossen', () => {
  it('liefert nur Orders MIT Ausführung', async () => {
    const f = antworten([
      { id: 'a', client_order_id: 'u1-AAPL-buy-5-scan-1', symbol: 'AAPL', side: 'buy',
        filled_qty: '5', filled_avg_price: '190.5', filled_at: '2026-08-05T13:30:22Z' },
      // Storniert ohne Fill: für Buch und Steuer ein Nicht-Ereignis.
      { id: 'b', client_order_id: 'u1-TAN-buy-9-scan-1', symbol: 'TAN', side: 'buy',
        filled_qty: '0', filled_avg_price: null, filled_at: null, status: 'canceled' },
    ]);
    const r = await alpacaOrdersGeschlossen('paper', SCHLUESSEL, '2026-08-05T00:00:00Z', f);
    expect(r).toHaveLength(1);
    expect(r[0]).toEqual({
      id: 'a', clientOrderId: 'u1-AAPL-buy-5-scan-1', symbol: 'AAPL', side: 'buy',
      qty: 5, kurs: 190.5, filledAt: '2026-08-05T13:30:22Z',
    });
  });

  it('erkennt Verkäufe als Verkäufe — sonst würde die Übernahme Bestände erfinden', async () => {
    const f = antworten([
      { id: 'c', client_order_id: 'u1-SMH-sell-3-scan-2', symbol: 'SMH', side: 'sell',
        filled_qty: '3', filled_avg_price: '576.9', filled_at: '2026-08-05T14:00:00Z' },
    ]);
    const r = await alpacaOrdersGeschlossen('paper', SCHLUESSEL, '2026-08-05T00:00:00Z', f);
    expect(r[0]?.side).toBe('sell');
  });

  it('gibt bei kaputter Antwort eine leere Liste zurück, keinen Absturz', async () => {
    const f = antworten({ nicht: 'eine liste' });
    expect(await alpacaOrdersGeschlossen('paper', SCHLUESSEL, '2026-08-05T00:00:00Z', f)).toEqual([]);
  });

  /* Audit 06.08.: Alpaca deckelt bei 500 Orders je Antwort — und „closed"
   * enthält auch Stornos, die gegen den Deckel zählen, obwohl sie unten
   * rausfallen. Ohne Pagination verlor die Depot-Übernahme still Historie
   * (Steuer-/FIFO-Lücken), sobald 14 Tage mehr als 500 Orders trugen. */
  it('holt weitere Seiten, wenn die erste voll ist — Fills hinter dem Deckel gehen nicht verloren', async () => {
    const pad = (n: number): string => String(n).padStart(3, '0');
    const seite1 = Array.from({ length: 500 }, (_, i) => ({
      id: `a${i}`,
      client_order_id: `u1-AAPL-buy-1-scan-${i}`,
      symbol: 'AAPL',
      side: 'buy',
      // Fast alles Stornos ohne Fill — genau das Muster, das den Deckel füllt.
      filled_qty: i === 0 ? '1' : '0',
      filled_avg_price: i === 0 ? '100' : null,
      filled_at: i === 0 ? '2026-08-05T13:30:00Z' : null,
      submitted_at: `2026-08-05T13:30:00.${pad(i)}Z`,
    }));
    const seite2 = [
      {
        id: 'b1', client_order_id: 'u1-SMH-sell-2-scan-501', symbol: 'SMH', side: 'sell',
        filled_qty: '2', filled_avg_price: '570', filled_at: '2026-08-05T14:00:00Z',
        submitted_at: '2026-08-05T13:59:00.000Z',
      },
    ];
    const f = antworten(seite1, seite2);
    const r = await alpacaOrdersGeschlossen('paper', SCHLUESSEL, '2026-08-05T00:00:00Z', f);
    expect(f).toHaveBeenCalledTimes(2);
    // Cursor der zweiten Seite = submitted_at der letzten Zeile von Seite 1
    expect(String(f.mock.calls[1]![0])).toContain(encodeURIComponent('2026-08-05T13:30:00.499Z'));
    expect(r.map((o) => o.id)).toEqual(['a0', 'b1']); // chronologisch nach Fill
  });

  it('eine nicht volle Seite beendet die Schleife nach einem Abruf', async () => {
    const f = antworten([
      { id: 'a', client_order_id: 'u1-AAPL-buy-5-scan-1', symbol: 'AAPL', side: 'buy',
        filled_qty: '5', filled_avg_price: '190.5', filled_at: '2026-08-05T13:30:22Z',
        submitted_at: '2026-08-05T13:30:00Z' },
    ]);
    await alpacaOrdersGeschlossen('paper', SCHLUESSEL, '2026-08-05T00:00:00Z', f);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

/* ── Offene Orders (Audit 06.08.): Die Depot-Übernahme muss wissen, welche
 * Schutz-Stops schon beim Broker liegen — sonst werden sie zu Waisen, die
 * die Stücke reservieren und jeden Exit blockieren. ── */
describe('alpacaOrdersOffen', () => {
  it('liest offene Stop-Orders mit Typ und Auslösekurs', async () => {
    const f = antworten([
      { id: 's1', client_order_id: 'u1-AAPL-sell-5-scan-9-schutz', symbol: 'AAPL', side: 'sell',
        type: 'stop', qty: '5', stop_price: '180.55' },
      { id: 'm1', client_order_id: 'u1-TAN-buy-3-scan-9', symbol: 'TAN', side: 'buy',
        type: 'market', qty: '3', stop_price: null },
      // Krypto-Schutz ist `stop_limit` — Limit muss mitkommen, sonst kann
      // weder adoptBroker noch das Nachziehen es je wieder herstellen.
      { id: 'sl1', client_order_id: 'u1-BTC-USD-sell-1-scan-9-schutz', symbol: 'BTC/USD',
        side: 'sell', type: 'stop_limit', qty: '1', stop_price: '42100', limit_price: '42000.5' },
    ]);
    const r = await alpacaOrdersOffen('paper', SCHLUESSEL, f);
    expect(r).toHaveLength(3);
    expect(r[0]).toEqual({
      id: 's1', clientOrderId: 'u1-AAPL-sell-5-scan-9-schutz', symbol: 'AAPL',
      side: 'sell', typ: 'stop', qty: 5, stopPreis: 180.55, limitPreis: 0,
    });
    expect(r[1]?.typ).toBe('market');
    expect(r[1]?.stopPreis).toBe(0);
    expect(r[2]?.typ).toBe('stop_limit');
    expect(r[2]?.limitPreis).toBe(42000.5);
  });

  it('gibt bei kaputter Antwort eine leere Liste zurück', async () => {
    const f = antworten({ nicht: 'eine liste' });
    expect(await alpacaOrdersOffen('paper', SCHLUESSEL, f)).toEqual([]);
  });
});

describe('alpacaAsset — Eigenschaften vom Broker statt geraten', () => {
  it('liest fractionable/shortable/tradable aus der Antwort', async () => {
    const f = antworten({
      symbol: 'AAPL',
      tradable: true,
      fractionable: true,
      shortable: true,
      easy_to_borrow: true,
      marginable: true,
    });
    const a = await alpacaAsset('paper', 'AAPL', SCHLUESSEL, f);
    expect(a).toEqual({
      symbol: 'AAPL',
      tradable: true,
      fractionable: true,
      shortable: true,
      easyToBorrow: true,
      marginable: true,
    });
  });

  /* ── Der Live-Bug saß in der URL, nicht im Rückgabewert (10.08.) ────────
   *
   * Der Katalog führt Berkshire B als `BRK-B` (Yahoo-Konvention, dort kommen
   * die Kurse her), Alpaca als `BRK.B`. Gefragt wurde `/v2/assets/BRK-B` —
   * 404. Die Vorprüfung machte daraus korrekt „kennt Alpaca nicht" und
   * blockierte jeden Einstieg. Für ein Papier, das dort ganz normal
   * handelbar ist: ein stiller Totalausfall, sichtbar nur als Symbol, das
   * nie handelt.
   *
   * Deshalb prüft dieser Test die ANGEFRAGTE URL. Ein Test auf den
   * Rückgabewert hätte den Fehler nicht gefunden — die Antwort war ja
   * korrekt verarbeitet, nur die Frage war falsch gestellt. */
  it('fragt Anteilsklassen in der Alpaca-Schreibweise ab', async () => {
    const f = antworten({ symbol: 'BRK.B', tradable: true, shortable: true });
    const a = await alpacaAsset('paper', 'BRK-B', SCHLUESSEL, f as unknown as typeof fetch);
    const url = String((f.mock.calls[0] as unknown[])[0]);
    expect(url).toContain('/v2/assets/BRK.B');
    expect(url).not.toContain('BRK-B');
    // …und der Rückweg landet wieder in unserer Schreibweise, sonst stünden
    // zwei Namen für dasselbe Papier im Bestand.
    expect(a?.symbol).toBe('BRK-B');
  });

  it('404 heißt „kennt Alpaca nicht" — null, kein Fehler', async () => {
    // Der halbe Katalog (Indizes, Forex, Futures) existiert bei Alpaca nicht.
    const f = vi.fn(async () => ({
      ok: false,
      status: 404,
      text: async () => '{"message":"asset not found"}',
    })) as unknown as typeof fetch;
    expect(await alpacaAsset('paper', '^GSPC', SCHLUESSEL, f)).toBeNull();
  });

  it('andere Fehler werfen weiter — Netzprobleme sind kein „gibt es nicht"', async () => {
    const f = vi.fn(async () => ({
      ok: false,
      status: 500,
      text: async () => 'kaputt',
    })) as unknown as typeof fetch;
    await expect(alpacaAsset('paper', 'AAPL', SCHLUESSEL, f)).rejects.toThrow('HTTP 500');
  });

  it('fehlende Felder werden konservativ als false gelesen', async () => {
    const a = await alpacaAsset('paper', 'X', SCHLUESSEL, antworten({ symbol: 'X' }));
    expect(a?.fractionable).toBe(false);
    expect(a?.shortable).toBe(false);
    expect(a?.tradable).toBe(false);
  });
});

describe('assetAuskunft — Zwei-Stufen-Cache', () => {
  const VERB = { mode: 'paper' as const, schluessel: SCHLUESSEL };

  afterEach(() => {
    vergissAssets();
    holt.mockReset();
    setzt.mockClear();
  });

  it('holt live, merkt sich das Ergebnis und persistiert es', async () => {
    holt.mockResolvedValue(feld({})); // Firestore-Cache leer
    const f = antworten({ symbol: 'NVDA', tradable: true, fractionable: true, shortable: true });
    const t0 = 1_000_000;

    const a1 = await assetAuskunft(VERB, 'NVDA', f as unknown as typeof fetch, t0);
    expect(a1?.fractionable).toBe(true);
    // Zweiter Aufruf: Prozess-Cache, kein weiterer HTTP-Aufruf.
    const a2 = await assetAuskunft(VERB, 'NVDA', f as unknown as typeof fetch, t0 + 1000);
    expect(a2?.shortable).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    // Persistiert mit bekannt: true.
    expect(setzt).toHaveBeenCalledWith(
      expect.objectContaining({ NVDA: expect.objectContaining({ bekannt: true, fractionable: true }) }),
      { merge: true },
    );
  });

  it('bedient sich aus dem Firestore-Cache, ohne den Broker zu fragen', async () => {
    const t0 = Date.parse('2026-08-05T12:00:00Z');
    holt.mockResolvedValue(
      feld({
        MSFT: {
          bekannt: true,
          tradable: true,
          fractionable: true,
          shortable: false,
          at: new Date(t0 - 3_600_000).toISOString(), // 1 h alt — frisch genug
        },
      }),
    );
    const f = vi.fn();
    const a = await assetAuskunft(VERB, 'MSFT', f as unknown as typeof fetch, t0);
    expect(a?.fractionable).toBe(true);
    expect(a?.shortable).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it('auch „kennt Alpaca nicht" wird gemerkt — sonst fragt jeder Tag neu', async () => {
    const t0 = Date.parse('2026-08-05T12:00:00Z');
    holt.mockResolvedValue(
      // `v` gehört seit dem 10.08. dazu: Eine Absage gilt nur für die
      // Schreibweise, unter der sie entstand (s. SCHREIBWEISE_V).
      feld({
        '^GSPC': { bekannt: false, at: new Date(t0 - 60_000).toISOString(), v: SCHREIBWEISE_V },
      }),
    );
    const f = vi.fn();
    expect(await assetAuskunft(VERB, '^GSPC', f as unknown as typeof fetch, t0)).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it('ein abgelaufener Eintrag wird live erneuert', async () => {
    const t0 = Date.parse('2026-08-05T12:00:00Z');
    holt.mockResolvedValue(
      feld({
        AMD: { bekannt: true, tradable: true, at: new Date(t0 - 25 * 3_600_000).toISOString() },
      }),
    );
    const f = antworten({ symbol: 'AMD', tradable: true, shortable: true });
    const a = await assetAuskunft(VERB, 'AMD', f as unknown as typeof fetch, t0);
    expect(a?.shortable).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('Fehler liefert null und wird NICHT persistiert', async () => {
    holt.mockResolvedValue(feld({}));
    const f = vi.fn(async () => ({
      ok: false,
      status: 500,
      text: async () => 'kaputt',
    }));
    expect(await assetAuskunft(VERB, 'TSLA', f as unknown as typeof fetch, 1_000)).toBeNull();
    expect(setzt).not.toHaveBeenCalled();
  });
});

/**
 * Die Vorprüfung — der Riegel, der eine zwecklose Order gar nicht erst sendet.
 *
 * Sie steht als reine Funktion da und nicht inline im Broker, weil genau das
 * beim ersten Anlauf schiefging: Die Bedingung war eingebaut, aber von keinem
 * Test berührt — die Sabotage-Probe („Riegel durch `if (false)` ersetzen")
 * lief glatt durch. Ein Sicherheitsriegel ohne Test ist eine Absichtserklärung.
 */
describe('brokerVorpruefung', () => {
  const bekannt = (o: Partial<{ tradable: boolean; shortable: boolean }> = {}) =>
    ({
      art: 'bekannt' as const,
      asset: {
        symbol: 'X',
        tradable: o.tradable ?? true,
        fractionable: true,
        shortable: o.shortable ?? true,
        easyToBorrow: true,
        marginable: true,
      },
    });

  it('blockt die ERÖFFNUNG, wenn Alpaca das Symbol nicht kennt', () => {
    const r = brokerVorpruefung({ art: 'fehlt' }, { eroeffnet: true, wirdShort: false });
    expect(r).toEqual({ ok: false, grund: 'broker_kennt_symbol_nicht' });
  });

  it('lässt das SCHLIESSEN durch — sonst säße man in einem Delisting fest', () => {
    expect(brokerVorpruefung({ art: 'fehlt' }, { eroeffnet: false, wirdShort: true }).ok).toBe(true);
  });

  it('bei „unklar" entscheidet der Handel, nicht die Metadaten', () => {
    // Regel vom 05.08.: Metadaten dürfen den Handel verbessern, nie
    // verhindern. Ein Netzfehler ist kein Grund, nicht zu handeln.
    expect(brokerVorpruefung({ art: 'unklar' }, { eroeffnet: true, wirdShort: false }).ok).toBe(true);
  });

  it('nicht handelbares Papier wird abgelehnt', () => {
    const r = brokerVorpruefung(bekannt({ tradable: false }), { eroeffnet: true, wirdShort: false });
    expect(r).toEqual({ ok: false, grund: 'broker_nicht_handelbar' });
  });

  it('nicht leihbares Papier wird nur beim SHORT abgelehnt', () => {
    const nichtLeihbar = bekannt({ shortable: false });
    expect(brokerVorpruefung(nichtLeihbar, { eroeffnet: true, wirdShort: true })).toEqual({
      ok: false,
      grund: 'broker_nicht_shortbar',
    });
    expect(brokerVorpruefung(nichtLeihbar, { eroeffnet: true, wirdShort: false }).ok).toBe(true);
  });

  it('ein sauberes Papier geht durch', () => {
    expect(brokerVorpruefung(bekannt(), { eroeffnet: true, wirdShort: true }).ok).toBe(true);
  });
});

/**
 * „Kennt Alpaca nicht" ist etwas anderes als „konnte nicht fragen".
 *
 * Der Modulkopf trennt beides seit dem 05.08., der Cache auch — nur die
 * RÜCKGABE tat es nicht: `assetAuskunft` lieferte für beide Fälle `null`.
 * Der Aufrufer fiel damit bei einem 404 genauso auf Schätzungen zurück wie
 * bei einem Netzfehler und schickte eine Eröffnungs-Order für ein Symbol
 * los, von dem er schon wusste, dass es der Broker nicht führt. Genau das
 * wäre bei jedem Krypto-Symbol passiert, solange die Schreibweise nicht
 * übersetzt wurde.
 */
describe('assetStand — drei Zustände statt zwei', () => {
  const VERB2 = { mode: 'paper' as const, schluessel: SCHLUESSEL };

  afterEach(() => {
    vergissAssets();
    holt.mockReset();
    setzt.mockClear();
  });

  it('bekanntes Papier: art „bekannt" mit Eigenschaften', async () => {
    holt.mockResolvedValue(feld({}));
    const f = antworten({ symbol: 'NVDA', tradable: true, shortable: true });
    const st = await assetStand(VERB2, 'NVDA', f as unknown as typeof fetch, 1_000);
    expect(st.art).toBe('bekannt');
    expect(st.art === 'bekannt' && st.asset.shortable).toBe(true);
  });

  it('404 vom Broker: art „fehlt" — eine Aussage, kein fehlendes Wissen', async () => {
    holt.mockResolvedValue(feld({}));
    const f = vi.fn(async () => ({ ok: false, status: 404, text: async () => 'not found' }));
    const st = await assetStand(VERB2, 'BTC-USD', f as unknown as typeof fetch, 1_000);
    expect(st.art).toBe('fehlt');
  });

  it('Netzfehler: art „unklar" — und NICHT persistiert', async () => {
    holt.mockResolvedValue(feld({}));
    const f = vi.fn(async () => ({ ok: false, status: 500, text: async () => 'kaputt' }));
    const st = await assetStand(VERB2, 'TSLA', f as unknown as typeof fetch, 1_000);
    expect(st.art).toBe('unklar');
    expect(setzt).not.toHaveBeenCalled();
  });

  it('ein gemerktes „bekannt: false" aus Firestore ist ebenfalls „fehlt"', async () => {
    const t0 = Date.parse('2026-08-05T12:00:00Z');
    holt.mockResolvedValue(
      feld({
        '^GSPC': {
          bekannt: false,
          at: new Date(t0 - 60_000).toISOString(),
          v: SCHREIBWEISE_V,
        },
      }),
    );
    const f = vi.fn();
    const st = await assetStand(VERB2, '^GSPC', f as unknown as typeof fetch, t0);
    expect(st.art).toBe('fehlt');
    expect(f).not.toHaveBeenCalled();
  });

  /* ── Eine Absage kann ablaufen, ohne alt zu sein (10.08.) ───────────────
   *
   * `bekannt: false` heißt „auf DIESE Frage kam 404". Als die Übersetzung
   * `BRK-B → BRK.B` dazulernte, änderte sich die Frage — der Eintrag von
   * vorher hätte den Fix sonst bis zu 24 Stunden ausgehebelt: Der Einstieg
   * bliebe blockiert, obwohl die neue Anfrage Erfolg hätte. */
  it('eine Absage aus ÄLTERER Schreibweise wird neu gefragt', async () => {
    const t0 = Date.parse('2026-08-10T12:00:00Z');
    holt.mockResolvedValue(
      // Kein `v` — so sehen alle Einträge aus, die vor dem Marker entstanden.
      feld({ 'BRK-B': { bekannt: false, at: new Date(t0 - 60_000).toISOString() } }),
    );
    const f = antworten({ symbol: 'BRK.B', tradable: true });
    const st = await assetStand(VERB2, 'BRK-B', f as unknown as typeof fetch, t0);
    expect(f).toHaveBeenCalled();
    expect(st.art).toBe('bekannt');
  });

  it('eine ZUSAGE aus älterer Schreibweise bleibt gültig', async () => {
    // Was Alpaca einmal kannte, kennt es weiter — nur Absagen hängen an der
    // Fragestellung. Sonst würde jede Marker-Erhöhung den halben Katalog
    // ohne Not neu abfragen.
    const t0 = Date.parse('2026-08-10T12:00:00Z');
    holt.mockResolvedValue(
      feld({ AAPL: { bekannt: true, tradable: true, at: new Date(t0 - 60_000).toISOString() } }),
    );
    const f = vi.fn();
    const st = await assetStand(VERB2, 'AAPL', f as unknown as typeof fetch, t0);
    expect(st.art).toBe('bekannt');
    expect(f).not.toHaveBeenCalled();
  });

  it('die Altschnittstelle bleibt: „fehlt" und „unklar" ergeben beide null', async () => {
    holt.mockResolvedValue(feld({}));
    const f404 = vi.fn(async () => ({ ok: false, status: 404, text: async () => '' }));
    expect(await assetAuskunft(VERB2, 'AAA', f404 as unknown as typeof fetch, 1_000)).toBeNull();
    vergissAssets();
    const f500 = vi.fn(async () => ({ ok: false, status: 500, text: async () => '' }));
    expect(await assetAuskunft(VERB2, 'BBB', f500 as unknown as typeof fetch, 1_000)).toBeNull();
  });
});

/* ── Owner-Kill-Switch (M14) ────────────────────────────────────────────────
 *
 * Der Not-Aus muss zwei Dinge gleichzeitig können: Echtgeld SOFORT stoppen
 * und alles andere in Ruhe lassen. Ein Not-Aus, der auch Paper-Konten
 * anhält, würde im Ernstfall zögern lassen — und einer, der bei einem
 * Firestore-Schluckauf still offen bleibt, wäre keiner.
 */
describe('Kill-Switch — Not-Aus für Echtgeld-Order-Pfade', () => {
  beforeEach(() => {
    // Reihenfolge-unabhängig: Cache-Reste anderer Describe-Blöcke verwerfen.
    vergissKillSwitch();
    for (const uid of ['u-live', 'u-paper']) vergissVerbindung(uid);
    equityAnzahl.wert = 0;
  });
  afterEach(() => {
    holt.mockReset();
    delete process.env.ALPACA_ALLOW_LIVE;
    vergissKillSwitch();
    for (const uid of ['u-live', 'u-paper']) vergissVerbindung(uid);
    equityAnzahl.wert = 0;
  });

  it('ausgelöst → keine Live-Verbindung fürs Order-Routing', async () => {
    process.env.ALPACA_ALLOW_LIVE = '1';
    // Erster Read: private/broker. Zweiter Read: meta/live.
    holt
      .mockResolvedValueOnce(feld({ keyId: 'AK1', secretKey: 'S1', mode: 'live' }))
      .mockResolvedValueOnce(feld({ killSwitch: true }));
    expect(await brokerVerbindung('u-live', 1_000)).toBeNull();
  });

  it('nicht ausgelöst → Live-Routing läuft (volle Kette, Audit K-1)', async () => {
    process.env.ALPACA_ALLOW_LIVE = '1';
    holt
      .mockResolvedValueOnce(feld({ keyId: 'AK1', secretKey: 'S1', mode: 'live' }))
      .mockResolvedValueOnce(feld({ killSwitch: false }))
      // Seit K-1 gehören Nutzer-Schalter und Reife zur Kette — auch hier.
      .mockResolvedValueOnce(feld({ 'settings.strategy.broker.mode': 'live' }));
    statsHolt.mockResolvedValueOnce(
      feld({ trades: 250, profitFactor: 1.6, costs: { fees: 100, grossPnl: 5_000 } }),
    );
    equityAnzahl.wert = 40;
    expect((await brokerVerbindung('u-live', 1_000))?.mode).toBe('live');
  });

  it('lässt Paper-Routing unberührt — der Not-Aus gilt NUR für Echtgeld', async () => {
    holt.mockResolvedValue(feld({ keyId: 'PK1', secretKey: 'S1', mode: 'paper' }));
    // Kein zweiter Read: Für Paper wird meta/live gar nicht erst gelesen.
    expect((await brokerVerbindung('u-paper', 1_000))?.mode).toBe('paper');
    expect(holt).toHaveBeenCalledTimes(1);
  });

  it('Schalter nicht lesbar → Echtgeld angehalten (fail-closed)', async () => {
    process.env.ALPACA_ALLOW_LIVE = '1';
    holt
      .mockResolvedValueOnce(feld({ keyId: 'AK1', secretKey: 'S1', mode: 'live' }))
      .mockRejectedValueOnce(new Error('firestore down'));
    // Wer den Not-Aus nicht lesen kann, darf nicht behaupten, er sei aus.
    expect(await brokerVerbindung('u-live', 1_000)).toBeNull();
  });

  it('der LESENDE Abgleich bleibt auch bei ausgelöstem Schalter möglich', async () => {
    // Depot-Überwachung ist gerade im Ernstfall wichtig — der Not-Aus stoppt
    // Orders, nicht die Sicht auf das Depot.
    holt.mockResolvedValue(feld({ keyId: 'AK1', secretKey: 'S1', mode: 'live' }));
    const v = await brokerVerbindungLesend('u-live', 1_000);
    expect(v?.mode).toBe('live');
  });
});

/* ── K-2 (Audit 13.08.): kein_fill-Storno und Duplicate-Nachschlag ──────────
 *
 * Der Wiederholungskauf-Loop hatte zwei Öffnungen: Eine ungefüllte
 * Kauf-Order arbeitete beim Broker weiter und füllte, während der nächste
 * Scan erneut kaufte; und ein Exit mit positionsstabiler Kennung blieb
 * nach 422 „duplicate" für immer verklemmt, weil niemand die Ur-Order
 * nachschlug.
 */
const antwortFolge = (
  ...schritte: Array<{ ok?: boolean; status?: number; body?: unknown }>
): ReturnType<typeof vi.fn> => {
  let i = 0;
  return vi.fn(async () => {
    const s = schritte[Math.min(i++, schritte.length - 1)]!;
    return {
      ok: s.ok ?? true,
      status: s.status ?? 200,
      text: async () => (typeof s.body === 'string' ? s.body : JSON.stringify(s.body ?? {})),
    } as unknown as Response;
  });
};

describe('K-2 — routeOrder: Storno bei kein_fill, Nachschlag bei duplicate', () => {
  const verbindung = { mode: 'paper' as const, schluessel: SCHLUESSEL };
  const oeffnend = {
    uid: 'u1',
    symbol: 'AAPL',
    side: 'buy' as const,
    qty: 5,
    laufId: 'scan-9',
    stornoBeiKeinFill: true,
  };

  it('storniert eine ungefüllte ERÖFFNENDE Order statt sie arbeiten zu lassen', async () => {
    const f = antwortFolge(
      { body: { id: 'o9', status: 'accepted' } },
      { body: { id: 'o9', status: 'new' } },
      { body: { id: 'o9', status: 'new' } },
      { body: {} }, // DELETE /v2/orders/o9
      { body: { id: 'o9', status: 'canceled', filled_qty: '0', filled_avg_price: null } },
    );
    const r = await routeOrder(verbindung, oeffnend, f, SCHNELL);
    expect(r.ausgefuehrt).toBe(false);
    expect(r.grund).toBe('kein_fill');
    // Der vierte Aufruf IST der Storno — ohne ihn bliebe die Order stehen
    // und füllte Minuten später parallel zum nächsten Scan-Kauf. Der fünfte
    // ist die Nachfrage bis zum Endzustand (Prüfbefund 05.10.).
    const methoden = f.mock.calls.map((c) => (c[1] as RequestInit | undefined)?.method ?? 'GET');
    expect(methoden).toEqual(['POST', 'GET', 'GET', 'DELETE', 'GET']);
  });

  it('Storno angenommen, aber im Zustand pending_cancel noch gefüllt → der Fill wird gebucht, kein Waise', async () => {
    const f = antwortFolge(
      { body: { id: 'o9', status: 'accepted' } },
      { body: { id: 'o9', status: 'new' } },
      { body: { id: 'o9', status: 'new' } },
      { body: {} }, // DELETE angenommen
      { body: { id: 'o9', status: 'pending_cancel', filled_qty: '5', filled_avg_price: '101' } },
      { body: { id: 'o9', status: 'filled', filled_qty: '5', filled_avg_price: '101' } },
    );
    const r = await routeOrder(verbindung, oeffnend, f, SCHNELL);
    expect(r).toEqual({ ausgefuehrt: true, fillPreis: 101, fillMenge: 5, brokerOrderId: 'o9' });
  });

  it('bucht den Fill, wenn der Storno zu spät kommt — die Order füllte doch', async () => {
    const f = antwortFolge(
      { body: { id: 'o9', status: 'accepted' } },
      { body: { id: 'o9', status: 'new' } },
      { body: { id: 'o9', status: 'new' } },
      { ok: false, status: 422, body: 'order is not cancelable' },
      { body: { id: 'o9', status: 'filled', filled_qty: '5', filled_avg_price: '101' } },
    );
    const r = await routeOrder(verbindung, oeffnend, f, SCHNELL);
    expect(r).toEqual({ ausgefuehrt: true, fillPreis: 101, fillMenge: 5, brokerOrderId: 'o9' });
  });

  it('lässt eine SCHLIESSENDE Order stehen — kein Storno', async () => {
    // Ein später Exit-Fill ist erwünscht (die Stücke sind dann weg); der
    // nächste Lauf findet ihn über die positionsstabile Kennung wieder.
    const f = antwortFolge(
      { body: { id: 'o9', status: 'accepted' } },
      { body: { id: 'o9', status: 'new' } },
      { body: { id: 'o9', status: 'new' } },
    );
    const r = await routeOrder(verbindung, { ...oeffnend, stornoBeiKeinFill: false }, f, SCHNELL);
    expect(r.grund).toBe('kein_fill');
    expect(f).toHaveBeenCalledTimes(3);
  });

  it('422 unique: findet die Ur-Order und übernimmt ihren Fill (Exit-Verklemmung)', async () => {
    const f = antwortFolge(
      { ok: false, status: 422, body: 'client_order_id must be unique' },
      { body: { id: 'alt1', status: 'filled', filled_qty: '3', filled_avg_price: '55.5' } },
    );
    const r = await routeOrder(verbindung, { ...oeffnend, stornoBeiKeinFill: false }, f, SCHNELL);
    expect(r).toEqual({ ausgefuehrt: true, fillPreis: 55.5, fillMenge: 3, brokerOrderId: 'alt1' });
  });

  it('422 unique bei toter Ur-Order ohne Fill → ehrlicher Grund statt broker_fehler', async () => {
    const f = antwortFolge(
      { ok: false, status: 422, body: 'client_order_id must be unique' },
      { body: { id: 'alt1', status: 'canceled', filled_qty: '0', filled_avg_price: '0' } },
    );
    const r = await routeOrder(verbindung, { ...oeffnend, stornoBeiKeinFill: false }, f, SCHNELL);
    expect(r.ausgefuehrt).toBe(false);
    expect(r.grund).toBe('duplicate_ohne_fill');
  });

  describe('tote AUSSTIEGS-Order ohne Fill', () => {
    const belegt = { ok: false, status: 422, body: 'client_order_id must be unique' };
    const tot = (vorMin: number) => ({ body: { id: 'alt', status: 'canceled', filled_qty: '0', filled_avg_price: '0', updated_at: new Date(Date.now() - vorMin * 60_000).toISOString() } });
    const long = { body: { qty: '3', qty_available: '3', side: 'long' } };
    const exit = { ...oeffnend, side: 'sell' as const, stornoBeiKeinFill: false, schliessend: true, laufId: 'exit-X-q3' };
    const gesendet = (f: ReturnType<typeof antwortFolge>): string[] =>
      (f.mock.calls as unknown as Array<[string, { body?: string }?]>)
        .flatMap(([, x]) => (x?.body ? [(JSON.parse(x.body) as { client_order_id: string }).client_order_id] : []));

    it('blockiert keinen weiteren Ausstieg: neue Nummer je Tag, gleiche Order', async () => {
      const f = antwortFolge(belegt, tot(1), long, belegt, tot(6), long,
        { body: { id: 'neu', status: 'accepted' } },
        { body: { id: 'neu', status: 'filled', filled_qty: '3', filled_avg_price: '55' } });
      expect(await routeOrder(verbindung, exit, f, SCHNELL)).toMatchObject({ ausgefuehrt: true, brokerOrderId: 'neu' });
      const ids = gesendet(f);
      const tag = new Date().toISOString().slice(0, 10).replaceAll('-', '');
      expect(ids).toEqual([ids[0], `${ids[0]}-n${tag}-1`, `${ids[0]}-n${tag}-2`]);
    });
    it.each([
      ['der Inhaber hat selbst verkauft (kein Bestand)', { ok: false, status: 404, body: 'position does not exist' }],
      ['der Broker hält die Gegenseite', { body: { qty: '-3', qty_available: '3', side: 'short' } }],
      ['der Bestand ist nicht lesbar', { ok: false, status: 500, body: 'x' }],
    ])('sendet NICHT neu: %s', async (_n, antwort) => {
      const f = antwortFolge(belegt, tot(1), antwort as never);
      expect((await routeOrder(verbindung, exit, f, SCHNELL)).ausgefuehrt).toBe(false);
      expect(gesendet(f)).toHaveLength(1);
    });
    it('wartet zwischen den Versuchen, statt jede Minute eine neue Order zu senden', async () => {
      const f = antwortFolge(belegt, tot(60), long, belegt, tot(2));
      expect((await routeOrder(verbindung, exit, f, SCHNELL)).grund).toBe('duplicate_ohne_fill');
      expect(gesendet(f)).toHaveLength(2);
    });
  });

  it.each(['replaced', 'pending_cancel', 'suspended'])('… und nie, solange „%s" etwas offen lässt', async (status) => {
    const f = antwortFolge(
      { ok: false, status: 422, body: 'client_order_id must be unique' },
      { body: { id: 'alt1', status, filled_qty: '0', filled_avg_price: '0' } },
      { body: { qty: '3', qty_available: '3', side: 'long' } },
      { body: { id: 'neu', status: 'filled', filled_qty: '3', filled_avg_price: '55' } },
    );
    const r = await routeOrder(verbindung, { ...oeffnend, side: 'sell', stornoBeiKeinFill: false, schliessend: true }, f, SCHNELL);
    expect(r.ausgefuehrt).toBe(false);
    expect((f.mock.calls as unknown as Array<[string, { method?: string }?]>).filter(([, i]) => i?.method === 'POST')).toHaveLength(1);
  });

  it('422 unique, ERÖFFNENDE Ur-Order noch teilgefüllt → Fenster, Rest-Storno, Endstand gebucht (kein CCG-Muster)', async () => {
    const f = antwortFolge(
      { ok: false, status: 422, body: 'client_order_id must be unique' },
      { body: { id: 'alt1', status: 'partially_filled', filled_qty: '53', filled_avg_price: '6.52' } }, // Nachschlag
      { body: { id: 'alt1', status: 'partially_filled', filled_qty: '53', filled_avg_price: '6.52' } }, // Fenster 1
      { body: { id: 'alt1', status: 'partially_filled', filled_qty: '60', filled_avg_price: '6.53' } }, // Fenster 2
      { body: {} }, // DELETE
      { body: { id: 'alt1', status: 'canceled', filled_qty: '61', filled_avg_price: '6.53' } },
    );
    const r = await routeOrder(verbindung, { ...oeffnend, symbol: 'CCG', qty: 1433 }, f, SCHNELL);
    expect(r).toEqual({ ausgefuehrt: true, fillPreis: 6.53, fillMenge: 61, brokerOrderId: 'alt1' });
    const methoden = f.mock.calls.map((c) => (c[1] as RequestInit | undefined)?.method ?? 'GET');
    expect(methoden).toContain('DELETE');
  });

  it('422 unique, ERÖFFNENDE Ur-Order füllt im Fenster ganz → kein Storno', async () => {
    const f = antwortFolge(
      { ok: false, status: 422, body: 'client_order_id must be unique' },
      { body: { id: 'alt1', status: 'new', filled_qty: '0', filled_avg_price: null } },
      { body: { id: 'alt1', status: 'filled', filled_qty: '5', filled_avg_price: '101' } },
    );
    const r = await routeOrder(verbindung, oeffnend, f, SCHNELL);
    expect(r).toEqual({ ausgefuehrt: true, fillPreis: 101, fillMenge: 5, brokerOrderId: 'alt1' });
    const methoden = f.mock.calls.map((c) => (c[1] as RequestInit | undefined)?.method ?? 'GET');
    expect(methoden).not.toContain('DELETE');
  });

  it('anderes 422 (kein unique) bleibt ein broker_fehler', async () => {
    const f = antwortFolge({ ok: false, status: 422, body: 'insufficient buying power' });
    const r = await routeOrder(verbindung, oeffnend, f, SCHNELL);
    expect(r.grund).toBe('broker_fehler');
  });
});

/**
 * Root-Cause-Fix der wiederkehrenden Broker-Buch-Drift (24.08., Owner-
 * Meldung: „jedesmal wenn ich depot vom broker komplett neu übernehme wird
 * mein reife-Zustand zurückgesetzt").
 *
 * Vorher wurde JEDE Teilausführung — auch bei einer schließenden Order —
 * blind wie eine volle behandelt: Der Aufrufer bucht die volle Position,
 * während der unausgeführte Rest der Verkaufsorder beim Broker
 * unbeaufsichtigt weiterlief. Blieb er offen, hielt der Broker Stücke, von
 * denen das Buch nichts mehr wusste — „Position nur beim Broker", genau das
 * Muster, das jeden manuellen „Depot übernehmen"-Klick zur Reife-Zäsur
 * machte.
 *
 * Diese Tests prüfen NUR den neuen Zweig — die bestehende Sicherung aus
 * #436 (`schlussMenge` verkleinert NUR mit expliziter Zusicherung) bleibt
 * unverändert in `functions/test/teilSchluss.test.ts` gepinnt.
 */
describe('Root-Cause-Fix: Teilausführung einer SCHLIESSENDEN Order', () => {
  const verbindung = { mode: 'paper' as const, schluessel: SCHLUESSEL };
  const schliessend = {
    uid: 'u1',
    symbol: 'NVDA',
    side: 'sell' as const,
    qty: 25,
    laufId: 'scan-9',
    schliessend: true,
  };

  it('verifizierter Storno gelingt → restStorniert:true, gefüllte Menge gebucht', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      { body: { id: 'o1', status: 'partially_filled', filled_qty: '21', filled_avg_price: '101' } },
      { body: {} }, // DELETE /v2/orders/o1 — 200 mit JSON-Body = erfolgreich storniert
      { body: { id: 'o1', status: 'canceled', filled_qty: '21', filled_avg_price: '101' } }, // Nachverifikation
    );
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r).toEqual({
      ausgefuehrt: true,
      fillPreis: 101,
      fillMenge: 21,
      brokerOrderId: 'o1',
      restStorniert: true,
    });
    // Der vierte Aufruf IST die Nachverifikation nach dem Storno — ohne ihn
    // bliebe die vor dem Storno eingefrorene Menge ungeprüft (s. u.).
    expect(f).toHaveBeenCalledTimes(4);
  });

  it('Storno gelingt, aber zwischen Poll und Storno-Antwort lief noch ein Teilfill nach (Race) → verifizierte Menge gebucht, nicht die eingefrorene', async () => {
    // Red-Team-Befund 24.08.: `fill.qty` (21) stammt aus dem Poll VOR dem
    // Storno-Versuch. Läuft im Netzwerk-Roundtrip bis zur Storno-Antwort
    // noch ein weiterer Teilfill nach (hier: 23 von 25), gilt der Storno
    // trotzdem als erfolgreich — der ECHTE Rest von 2 Stück ist tot. Ohne
    // Nachverifikation würde 21 statt 23 gebucht: Buch größer als Broker,
    // dieselbe gefährliche Richtung wie #436, nur enger.
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      { body: { id: 'o1', status: 'partially_filled', filled_qty: '21', filled_avg_price: '101' } },
      { body: {} }, // DELETE — 200 = erfolgreich storniert (Rest von 2 ist tot)
      { body: { id: 'o1', status: 'canceled', filled_qty: '23', filled_avg_price: '101.05' } },
    );
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r).toEqual({
      ausgefuehrt: true,
      fillPreis: 101.05,
      fillMenge: 23,
      brokerOrderId: 'o1',
      restStorniert: true,
    });
  });

  it('Storno gelingt, Nachverifikation liefert nichts Verwertbares (404) → sicherer Fallback, KEINE Zusicherung', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      { body: { id: 'o1', status: 'partially_filled', filled_qty: '21', filled_avg_price: '101' } },
      { body: {} }, // DELETE — erfolgreich storniert
      { ok: false, status: 404, body: '' }, // Order danach nicht mehr auffindbar
    );
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r.ausgefuehrt).toBe(true);
    expect(r.fillMenge).toBe(21);
    expect(r.restStorniert).toBeUndefined();
  });

  it('Storno gelingt, aber die Nachverifikation SELBST wirft (Netzwerkfehler) → sicherer Fallback, kein Crash', async () => {
    // Lückenbefund der Delta-Prüfung 24.08.: Der neue alpacaOrderAbfragen-
    // Aufruf nach bestätigtem Storno kann selbst scheitern (Timeout, 5xx,
    // Nicht-404). Derselbe try/catch, der schon den Storno-Aufruf selbst
    // absichert, muss das auffangen — kein Crash, kein geratenes
    // restStorniert:true, die eingefrorene Menge von vor dem Storno gilt.
    let calls = 0;
    const f = vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'o1', status: 'accepted' }) } as unknown as Response;
      }
      if (calls === 2) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: 'o1', status: 'partially_filled', filled_qty: '21', filled_avg_price: '101' }),
        } as unknown as Response;
      }
      if (calls === 3 && init?.method === 'DELETE') {
        return { ok: true, status: 200, text: async () => '{}' } as unknown as Response;
      }
      throw new TypeError('fetch failed'); // 4. Aufruf: die Nachverifikation
    });
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r.ausgefuehrt).toBe(true);
    expect(r.fillMenge).toBe(21);
    expect(r.restStorniert).toBeUndefined();
    expect(calls).toBe(4);
  });

  it('Storno kommt zu spät (422), Order war zwischenzeitlich GANZ gefüllt → volle Menge, restStorniert:true', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      { body: { id: 'o1', status: 'partially_filled', filled_qty: '21', filled_avg_price: '101' } },
      { ok: false, status: 422, body: 'order is not cancelable' },
      { body: { id: 'o1', status: 'filled', filled_qty: '25', filled_avg_price: '101.2' } },
    );
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r).toEqual({
      ausgefuehrt: true,
      fillPreis: 101.2,
      fillMenge: 25,
      brokerOrderId: 'o1',
      restStorniert: true,
    });
  });

  it('Storno kommt zu spät (422), Order bleibt WEITER nur teilgefüllt → sicherer Fallback, KEINE Zusicherung', async () => {
    // Der Kern von #436: Ohne bestätigten Storno und ohne Vollfüllung darf
    // restStorniert NIE gesetzt werden — schlussMenge schließt dann die
    // GANZE Position (Fehler in den Zahlen ist der sichere Fehler, eine
    // ungedeckte Rest-Position der gefährliche).
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      { body: { id: 'o1', status: 'partially_filled', filled_qty: '21', filled_avg_price: '101' } },
      { ok: false, status: 422, body: 'order is not cancelable' },
      { body: { id: 'o1', status: 'partially_filled', filled_qty: '22', filled_avg_price: '101.1' } },
    );
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r.ausgefuehrt).toBe(true);
    expect(r.fillMenge).toBe(21);
    expect(r.restStorniert).toBeUndefined();
  });

  it('Storno-Aufruf wirft (Netzwerkfehler) → sicherer Fallback, kein Crash', async () => {
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') throw new TypeError('fetch failed');
      const schritte = [
        { id: 'o1', status: 'accepted' },
        { id: 'o1', status: 'partially_filled', filled_qty: '21', filled_avg_price: '101' },
      ];
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(schritte[Math.min(f.mock.calls.length, schritte.length - 1)]),
      } as unknown as Response;
    });
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r.ausgefuehrt).toBe(true);
    expect(r.fillMenge).toBe(21);
    expect(r.restStorniert).toBeUndefined();
  });

  it('volle Ausführung (status filled) löst KEINEN Storno-Versuch aus', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      { body: { id: 'o1', status: 'filled', filled_qty: '25', filled_avg_price: '101' } },
    );
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r.restStorniert).toBeUndefined();
    expect(f).toHaveBeenCalledTimes(2); // kein dritter (DELETE-)Aufruf
  });

  it('ohne beide Schalter (kein Produktionspfad): Teilfill wird NICHT storniert', async () => {
    // broker.ts setzt immer GENAU einen der beiden Schalter. Einstiege laufen
    // mit `stornoBeiKeinFill` und stornieren ihren Rest seit 05.10. ebenfalls
    // — siehe „Befund 05.10." unten.
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      { body: { id: 'o1', status: 'partially_filled', filled_qty: '2', filled_avg_price: '190' } },
    );
    const r = await routeOrder(
      verbindung,
      { uid: 'u1', symbol: 'AAPL', side: 'buy', qty: 5, laufId: 'scan-9' },
      f,
      SCHNELL,
    );
    expect(r.fillMenge).toBe(2);
    expect(r.restStorniert).toBeUndefined();
    expect(f).toHaveBeenCalledTimes(2);
  });
});

/* ── Befund 05.10. (CCG): Teilausführung einer ERÖFFNENDEN Order ────────────
 *
 * Der erste Poll meldete 53 von 1.433 Stück, gebucht wurden 53 — und die
 * Market-Order füllte danach weiter, bis 1.380 Stück ohne Buch beim Broker
 * lagen. Seitdem schöpft routeOrder bei Einstiegen das Wartefenster aus,
 * storniert erst DANN den Rest und fragt bis zum Endzustand nach.
 * SCHNELL = 2 Polls im Fenster, ohne Pause.
 */
describe('Befund 05.10.: Teilausführung einer ERÖFFNENDEN Order', () => {
  const verbindung = { mode: 'paper' as const, schluessel: SCHLUESSEL };
  const einstieg = {
    uid: 'u1',
    symbol: 'CCG',
    side: 'buy' as const,
    qty: 1433,
    laufId: 'scan-ccg',
    stornoBeiKeinFill: true,
  };
  const teil = (q: string, preis = '6.52', status = 'partially_filled') => ({
    body: { id: 'o1', status, filled_qty: q, filled_avg_price: preis },
  });
  const methoden = (f: ReturnType<typeof vi.fn>): string[] =>
    f.mock.calls.map((c) => (c[1] as RequestInit | undefined)?.method ?? 'GET');

  it('füllt die Order im Fenster doch noch GANZ → volle Menge, kein Storno (Einstiege bleiben groß)', async () => {
    const f = antwortFolge({ body: { id: 'o1', status: 'accepted' } }, teil('53'), teil('1433', '6.52', 'filled'));
    const r = await routeOrder(verbindung, einstieg, f, SCHNELL);
    expect(r).toEqual({ ausgefuehrt: true, fillPreis: 6.52, fillMenge: 1433, brokerOrderId: 'o1' });
    expect(methoden(f)).toEqual(['POST', 'GET', 'GET']);
  });

  it('der CCG-Fall: nach dem Fenster noch teilgefüllt → Rest storniert, Endzustand gebucht', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      teil('53'),
      teil('55'),
      { body: {} }, // DELETE — angenommen
      teil('60', '6.53', 'canceled'),
    );
    const r = await routeOrder(verbindung, einstieg, f, SCHNELL);
    expect(r).toEqual({ ausgefuehrt: true, fillPreis: 6.53, fillMenge: 60, brokerOrderId: 'o1' });
    expect(methoden(f)).toEqual(['POST', 'GET', 'GET', 'DELETE', 'GET']);
  });

  it('Storno asynchron: pending_cancel füllt noch nach → es wird bis zum Endzustand nachgefragt', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      teil('53'),
      teil('53'),
      { body: {} },
      teil('60', '6.53', 'pending_cancel'),
      teil('75', '6.54', 'canceled'),
    );
    const r = await routeOrder(verbindung, einstieg, f, SCHNELL);
    expect(r.fillMenge).toBe(75);
    expect(methoden(f)).toEqual(['POST', 'GET', 'GET', 'DELETE', 'GET', 'GET']);
  });

  it('bleibt auch nach drei Nachfragen ohne Endzustand → zuletzt gemeldete Menge, kein Crash', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      teil('53'),
      teil('53'),
      { body: {} },
      teil('60', '6.53', 'pending_cancel'),
      teil('61', '6.53', 'pending_cancel'),
      teil('62', '6.53', 'pending_cancel'),
    );
    const r = await routeOrder(verbindung, einstieg, f, SCHNELL);
    expect(r.fillMenge).toBe(62);
    expect(methoden(f).filter((m) => m === 'GET')).toHaveLength(5); // 2 Fenster + 3 Nachfragen
  });

  it('Storno zu spät (422), Order inzwischen GANZ gefüllt → die ganze Menge wird gebucht', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      teil('53'),
      teil('53'),
      { ok: false, status: 422, body: 'order is not cancelable' },
      teil('1433', '6.52', 'filled'),
    );
    const r = await routeOrder(verbindung, einstieg, f, SCHNELL);
    expect(r.fillMenge).toBe(1433);
  });

  it('Storno wirft → genau ein zweiter Versuch, danach Nachfrage', async () => {
    let deletes = 0;
    const folge = [
      { id: 'o1', status: 'accepted' },
      { id: 'o1', status: 'partially_filled', filled_qty: '53', filled_avg_price: '6.52' },
      { id: 'o1', status: 'partially_filled', filled_qty: '53', filled_avg_price: '6.52' },
      { id: 'o1', status: 'canceled', filled_qty: '80', filled_avg_price: '6.55' },
    ];
    let gets = 0;
    const f = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        deletes += 1;
        if (deletes === 1) throw new TypeError('fetch failed');
        return { ok: true, status: 200, text: async () => '{}' } as unknown as Response;
      }
      const b = folge[Math.min(gets++, folge.length - 1)];
      return { ok: true, status: 200, text: async () => JSON.stringify(b) } as unknown as Response;
    });
    const r = await routeOrder(verbindung, einstieg, f, SCHNELL);
    expect(deletes).toBe(2);
    expect(r.fillMenge).toBe(80);
  });

  it('Storno UND Nachfrage werfen → die Menge aus dem Fenster gilt, kein Crash', async () => {
    let gets = 0;
    const f = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') throw new TypeError('fetch failed');
      gets += 1;
      if (gets > 3) throw new TypeError('fetch failed');
      const b = gets === 1
        ? { id: 'o1', status: 'accepted' }
        : { id: 'o1', status: 'partially_filled', filled_qty: '53', filled_avg_price: '6.52' };
      return { ok: true, status: 200, text: async () => JSON.stringify(b) } as unknown as Response;
    });
    const r = await routeOrder(verbindung, einstieg, f, SCHNELL);
    expect(r).toMatchObject({ ausgefuehrt: true, fillPreis: 6.52, fillMenge: 53, brokerOrderId: 'o1' });
    // Drift-Paket 08.10.: Der Verbleib ist unbekannt — die Order wird als
    // offen vorgemerkt, der nächste Scan fragt nach.
    expect(r.offen).toMatchObject({ art: 'einstieg_rest', orderId: 'o1' });
  });

  it('Nachfrage liefert 404 → die Menge aus dem Fenster gilt', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      teil('53'),
      teil('53'),
      { body: {} },
      { ok: false, status: 404, body: '' },
    );
    const r = await routeOrder(verbindung, einstieg, f, SCHNELL);
    expect(r.fillMenge).toBe(53);
  });

  it('eröffnender SHORT (side sell) folgt derselben Regel', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      teil('10', '50'),
      teil('10', '50'),
      { body: {} },
      teil('12', '50', 'canceled'),
    );
    const r = await routeOrder(verbindung, { ...einstieg, side: 'sell' as const, qty: 40 }, f, SCHNELL);
    expect(r.fillMenge).toBe(12);
  });

  it('SCHLIESSENDE Order wartet NICHT ab — Exits behalten die sofortige Rückkehr', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      teil('21', '101'),
      { body: {} },
      teil('21', '101', 'canceled'),
    );
    const r = await routeOrder(
      verbindung,
      { uid: 'u1', symbol: 'NVDA', side: 'sell', qty: 25, laufId: 'scan-9', schliessend: true },
      f,
      SCHNELL,
    );
    expect(r.restStorniert).toBe(true);
    expect(methoden(f)).toEqual(['POST', 'GET', 'DELETE', 'GET']);
  });

  it('Quelltext-Wächter: der Buchungspfad routet JEDEN Einstieg mit stornoBeiKeinFill', () => {
    // Der neue Zweig hängt an diesem Schalter. Fiele er im Buchungspfad weg,
    // wäre der CCG-Fall still zurück — kein Unit-Test von routeOrder sähe es.
    const quelle = readFileSync(join(import.meta.dirname, '..', 'src', 'core', 'broker.ts'), 'utf8');
    expect(quelle).toContain('stornoBeiKeinFill: eroeffnet,');
  });
});

describe('warteAufFill — teilfillAbwarten', () => {
  const teilBody = { id: 'o1', status: 'partially_filled', filled_qty: '5', filled_avg_price: '10' };

  it('Teilfill, dann voll → das volle Ergebnis', async () => {
    const f = antworten(teilBody, { ...teilBody, status: 'filled', filled_qty: '9' });
    const r = await warteAufFill('paper', 'o1', SCHLUESSEL, { ...SCHNELL, teilfillAbwarten: true }, f);
    expect(r?.qty).toBe(9);
    expect(r?.status).toBe('filled');
  });

  it('Teilfill bis zum Fensterende → der letzte Teilfill', async () => {
    const f = antworten(teilBody, { ...teilBody, filled_qty: '6' });
    const r = await warteAufFill('paper', 'o1', SCHLUESSEL, { ...SCHNELL, teilfillAbwarten: true }, f);
    expect(r?.qty).toBe(6);
    expect(r?.status).toBe('partially_filled');
  });

  it('Teilfill, dann storniert → der Teilfill bleibt gültig (was ausgeführt ist, ist ausgeführt)', async () => {
    const f = antworten(teilBody, { id: 'o1', status: 'canceled', filled_qty: '5', filled_avg_price: '10' });
    const r = await warteAufFill('paper', 'o1', SCHLUESSEL, { versuche: 3, pauseMs: 0, teilfillAbwarten: true }, f);
    expect(r?.qty).toBe(5);
  });

  it('ohne die Option kehrt ein Teilfill sofort zurück (Exits)', async () => {
    const f = antworten(teilBody, { ...teilBody, status: 'filled', filled_qty: '9' });
    const r = await warteAufFill('paper', 'o1', SCHLUESSEL, SCHNELL, f);
    expect(r?.qty).toBe(5);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

/**
 * Befund 25.12. (Messung #590, Vorfall 22.12.): Der Storno einer teilgefüllten
 * SCHLIESSENDEN Order wird von Alpaca zuerst nur bestätigt (`pending_cancel`) —
 * der Rest füllt dann oft noch. AGL (13 von 15) und CLYM (6 von 33) wurden mit
 * der Zwischenmenge UND der Zusicherung „Rest tot" gebucht; beim Broker füllte
 * der Rest danach, das Buch behielt 2 bzw. 27 Stück: drei Tage Abgleich-Sperre.
 * Die Zusicherung gilt jetzt erst im ENDZUSTAND, und die Endmenge wird gebucht.
 */
describe('Befund 25.12.: Rest-Storno einer SCHLIESSENDEN Order — Zusicherung erst im Endzustand', () => {
  const verbindung = { mode: 'paper' as const, schluessel: SCHLUESSEL };
  const schliessend = {
    uid: 'u1',
    symbol: 'CLYM',
    side: 'sell' as const,
    qty: 33,
    laufId: 'momentum-9',
    schliessend: true,
  };
  const teil = (status: string, q: string) => ({
    body: { id: 'o1', status, filled_qty: q, filled_avg_price: '11.5' },
  });

  it('pending_cancel füllt noch nach → die ENDMENGE wird gebucht, nicht die Zwischenmenge', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      teil('partially_filled', '6'), // Poll im Wartefenster
      { body: {} }, // DELETE angenommen
      teil('pending_cancel', '6'), // erste Nachfrage: Rest lebt noch
      teil('pending_cancel', '6'),
      teil('canceled', '33'), // Endzustand: der Rest hat vor dem Storno gefüllt
    );
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r).toEqual({
      ausgefuehrt: true,
      fillPreis: 11.5,
      fillMenge: 33,
      brokerOrderId: 'o1',
      restStorniert: true,
    });
  });

  it('Endzustand mit echter Teilmenge → Zusicherung gilt weiter (der Rest ist wirklich tot)', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      teil('partially_filled', '6'),
      { body: {} },
      teil('pending_cancel', '6'),
      teil('canceled', '9'),
    );
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r.fillMenge).toBe(9);
    expect(r.restStorniert).toBe(true);
  });

  it('Order bleibt auch nach allen Nachfragen lebendig → KEINE Zusicherung (ganze Position wird geschlossen)', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      teil('partially_filled', '6'),
      { body: {} },
      teil('pending_cancel', '6'), // bleibt bis zum Schluss
    );
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r.ausgefuehrt).toBe(true);
    expect(r.fillMenge).toBe(6);
    expect(r.restStorniert).toBeUndefined();
    // POST + Poll-Fenster (versuche 2 → 1 GET reicht für partially) + DELETE
    // + genau SCHLIESSEND_STORNO_NACHFRAGEN Nachfragen — nicht unbegrenzt.
    const gets = f.mock.calls.filter((c) => ((c[1] as RequestInit | undefined)?.method ?? 'GET') === 'GET').length;
    // 1 Poll im Fenster + 1 erste Nachfrage + (N − 1) weitere = N + 1 — es wird
    // wirklich bis zur Grenze gefragt (Untergrenze), und nicht darüber.
    expect(gets).toBe(1 + SCHLIESSEND_STORNO_NACHFRAGEN);
  });

  it('Nachfrage hängt (Broker antwortet nicht) → Gesamtfrist auf der Wanduhr, Exit wird nicht minutenlang aufgehalten', async () => {
    vi.useFakeTimers();
    try {
      let get = 0;
      const f = vi.fn(async (_url: string, init?: RequestInit) => {
        const antwort = (b: unknown): Response =>
          ({ ok: true, status: 200, text: async () => JSON.stringify(b) }) as unknown as Response;
        if (init?.method === 'DELETE') return antwort({});
        if (init?.method === 'POST') return antwort({ id: 'o1', status: 'accepted' });
        get += 1;
        if (get === 1) return antwort({ id: 'o1', status: 'partially_filled', filled_qty: '6', filled_avg_price: '11.5' });
        if (get <= 3) return antwort({ id: 'o1', status: 'pending_cancel', filled_qty: '6', filled_avg_price: '11.5' });
        return new Promise<Response>(() => undefined); // hängt für immer (ab der 3. Nachfrage der Schleife)
      });
      const p = routeOrder(verbindung, schliessend, f, { versuche: 2, pauseMs: 300 });
      await vi.advanceTimersByTimeAsync(SCHLIESSEND_STORNO_FRIST_MS + 2000);
      const r = await p;
      expect(get).toBe(4); // die hängende Nachfrage wurde wirklich erreicht
      expect(r.fillMenge).toBe(6);
      expect(r.restStorniert).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Nachfrage wirft mittendrin → es wird weiter gefragt, der Endzustand zählt', async () => {
    let get = 0;
    const f = vi.fn(async (_url: string, init?: RequestInit) => {
      const methode = init?.method ?? 'GET';
      const antwort = (b: unknown): Response =>
        ({ ok: true, status: 200, text: async () => JSON.stringify(b) }) as unknown as Response;
      if (init?.method === 'DELETE') return antwort({});
      if (methode === 'POST') return antwort({ id: 'o1', status: 'accepted' });
      get += 1; // nur GET-Nachfragen
      if (get === 1) return antwort({ id: 'o1', status: 'partially_filled', filled_qty: '6', filled_avg_price: '11.5' });
      if (get === 2) return antwort({ id: 'o1', status: 'pending_cancel', filled_qty: '6', filled_avg_price: '11.5' });
      if (get === 3) throw new TypeError('fetch failed');
      return antwort({ id: 'o1', status: 'canceled', filled_qty: '33', filled_avg_price: '11.5' });
    });
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r.fillMenge).toBe(33);
    expect(r.restStorniert).toBe(true);
  });

  it('Order wird während des Wartens unauffindbar (404) → sicherer Fallback, keine Zusicherung', async () => {
    const f = antwortFolge(
      { body: { id: 'o1', status: 'accepted' } },
      teil('partially_filled', '6'),
      { body: {} },
      teil('pending_cancel', '6'),
      { ok: false, status: 404, body: '' },
    );
    const r = await routeOrder(verbindung, schliessend, f, SCHNELL);
    expect(r.fillMenge).toBe(6);
    expect(r.restStorniert).toBeUndefined();
  });
});
