/**
 * Broker-Schicht — Port von reference/scripts/broker.py auf Firestore.
 *
 * Paper-Ausführung läuft als Firestore-TRANSAKTION über users/{uid}:
 * wallet-Feld (Cash), positions/{symbol}, trades/{tradeId} — alles Felder,
 * die Clients per Rules NICHT schreiben können (ARCHITECTURE §5).
 *
 * SICHERHEIT (Port der Python-Guards, niemals lockern):
 * - Default ist immer Paper.
 * - Echtgeld erfordert DREIERLEI: strategy.broker.mode === 'live', env
 *   ALPACA_ALLOW_LIVE === '1' UND eine bestandene Live-Reife-Prüfung
 *   (Owner-Maxime 04.08., siehe shared/src/liveReadiness.ts) — sonst
 *   automatischer Downgrade auf Paper. `resolveBrokerMode()` ist die einzige
 *   Stelle, die über den Modus entscheidet; der Alpaca-Adapter hängt daran.
 * - Keys nur aus env/Secret Manager, nie geloggt.
 */

import { FieldPath, FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import {
  DEFAULT_MARGIN_RATE,
  KRYPTO_LIMIT_PUFFER,
  classify,
  currencyForSymbol,
  effectivePriceForClass,
  effectivePriceFromFill,
  feePartsForClass,
  marginInterest,
  einstiegsQuelle,
  laufMitWeg,
  quelleAusLauf,
  resolveRisk,
  risikoFuer,
  riskBasedQty,
  sicheresKapital,
  sizeWithMargin,
} from '../../../shared/src/index.js';
import type {
  Position,
  RiskConfig,
  Strategy,
  Trade,
} from '../../../shared/src/index.js';
import { fxFelder } from './fx.js';
import {
  alpacaOrderAbfragen,
  alpacaOrderPerClientId,
  alpacaOrderStornieren,
  alpacaBestand,
  alpacaPosition,
  rundeLimitPreis,
  warteAufFill,
} from './alpacaBroker.js';
import {
  ORDER_ENDZUSTAENDE,
  assetStand,
  brokerVerbindung,
  brokerVorpruefung,
  eigeneOffeneOrder,
  brokerVerbindungLesend,
  routeOrder,
  type BrokerVerbindung,
  type OffeneOrderVermerk,
  verbindungUnlesbar,
} from './orderRouting.js';
import { schutzAnlegen, schutzAufheben } from './schutzStop.js';
import { clampStrategyRisk } from './rulesTrading.js';

/**
 * Margin-Budget, das der AUFRUFER mitbringt (Scan bzw. Puls).
 *
 * Warum nicht im Broker selbst gerechnet: Die Nachschuss-Mathematik braucht
 * den MARKTWERT aller offenen Positionen, und den kennt nur der Scan — er hat
 * die Kurse gerade geholt. Der Broker läuft in einer Transaktion über GENAU
 * EIN Positions-Dokument; er müsste alle anderen nachladen und hätte trotzdem
 * keine Kurse dazu, sondern nur Einstände. Mit Einständen gerechnet wäre das
 * Budget aber systematisch zu groß, sobald das Depot im Minus steht — also
 * genau dann, wenn es darauf ankommt.
 *
 * FEHLT das Feld, handelt der Broker bar gedeckt wie bisher. Das ist kein
 * Fallback, sondern der Normalfall: Ohne Hebel gibt es nichts zu rechnen.
 */
export interface MarginBudget {
  /** Eigenkapital (Cash + Marktwert der Positionen) — Basis der Tranche. */
  equity: number;
  /** Verbleibende Kaufkraft unter dem für DIESE Order geltenden Hebel. */
  buyingPower: number;
  /**
   * Der für DIESE Order geltende Hebel. Er gehört mit ins Budget, weil die
   * Tranche mit ihm skaliert — ohne ihn käme trotz voller Kaufkraft immer
   * nur eine bar gedeckte Positionsgröße heraus, und der Hebel bliebe
   * folgenlos (siehe `sizeWithMargin`).
   */
  leverage: number;
}

/* `resolveBrokerMode`/`BrokerMode` sind am 13.08. nach `core/liveGate.ts`
 * gezogen (Audit K-1): Die Order-Routing-Schicht braucht dieselbe
 * Drei-Guard-Kette, und sie darf `broker.ts` nicht importieren (Zyklus —
 * broker.ts importiert orderRouting). Der Re-Export hier hält alle
 * bestehenden Aufrufer unverändert. */
export { resolveBrokerMode } from './liveGate.js';
export type { BrokerMode } from './liveGate.js';

/**
 * Ist die Menge zu klein, um sie zu buchen?
 *
 * ── Der Audit-Befund vom 11.08. ───────────────────────────────────────────
 *
 * Die Untergrenze stand zweimal im Code, mit verschiedenen Antworten:
 *
 *   `executeTrade` (Routing)   `asset?.fractionable ?? (klasse === 'crypto')`
 *   `executePaperTrade` (Buch) `cls === 'crypto'`
 *
 * Seit dem Alpaca-Assets-Sync kennt die routende Schicht echte Bruchstücke
 * auch bei Aktien. Die buchende nicht. Die Folge war kein abgelehnter Trade,
 * sondern ein AUSGEFÜHRTER, der nicht ankam: Die Order über 0,25 NVDA ging
 * raus und wurde gefüllt — rund 200 $ real investiert —, danach lehnte die
 * Buchung sie mit `qty_unter_1` ab, weil sie NVDA für unteilbar hielt.
 *
 * Übrig blieben ein `unbookedFills`-Dokument und ein `logger.error`. Keine
 * Position, kein Cash-Abzug, kein Schutz-Stop. Und weil der Cooldown nur bei
 * Erfolg gesetzt wird und keine Position entsteht, wiederholte der
 * 5-Minuten-Scan denselben Vorgang, solange das Kaufsignal stand.
 *
 * ── Warum ein bestätigter Fill die Grenze nicht mehr passieren muss ───────
 *
 * Weil die Frage dann falsch gestellt ist. „Ist die Menge zu klein zum
 * Kaufen?" entscheidet, ob eine Order rausgeht — sie ist aber schon raus und
 * ausgeführt. Die Buchung abzulehnen ließe den Kauf real bestehen und nur das
 * Buch dahinter zurückfallen. Exakt dieselbe Begründung trägt die
 * Cash-Prüfung ein paar Zeilen weiter unten seit dem 05.08.
 *
 * Geprüft wird dann nur noch, dass überhaupt etwas gefüllt wurde: Eine
 * Position über null Stück ist keine Position.
 */
/**
 * Unter welcher Lauf-Kennung dieser Auftrag beim Broker ankommt.
 *
 * ── Der Audit-Befund vom 11.08. ───────────────────────────────────────────
 *
 * Die Idempotenz beim Broker hängt an der `clientOrderId`, und die enthält
 * die Kennung des LAUFS. Für einen Risiko-Exit ist der Lauf aber die falsche
 * Bezugsgröße, denn zwei verschiedene Läufe stoßen denselben Exit an:
 *
 *   riskPulse    jede Minute      `puls-2026-08-11T10:03Z`
 *   scanMarket   alle 5 Minuten   `2026-08-11T10:03Z`
 *
 * Sie überlappen sich also zwangsläufig alle fünf Minuten, und weil die
 * Kennungen verschieden sind, sieht Alpaca zwei verschiedene Orders.
 *
 * Die Abfolge, die das auslöst:
 *
 *   10:03:00  Der Puls liest `positions/AAPL`, `riskExitReason` feuert,
 *             `routeOrder` geht raus. `warteAufFill` pollt bis zu 6 × 700 ms
 *             — die Position steht in Firestore also noch rund vier Sekunden.
 *   10:03:02  Der laufende Scan erreicht dieselbe Position, liest sie als
 *             offen, `riskExitReason` feuert ebenfalls, zweite echte Order.
 *   danach    Beide Fills laufen: 10 Stück verkauft, 10 weitere LEERverkauft.
 *             Der Puls bucht, der Scan bekommt `keine_position` und schreibt
 *             nur `unbookedFills`.
 *
 * Übrig bleibt ein echter Short über −10 Stück beim Broker, ohne Stop und
 * ohne Buchung. Und der Abgleich stuft ihn als harmlos ein: Bei eigener
 * Menge 0 ist er weder Fehl- noch Doppelbestand, landet also in
 * `fremdbestand` und löst keine Sperre aus. Nichts hält ihn auf.
 *
 * Genau das Risiko, das `executeTrade` ein paar Zeilen weiter oben für den
 * anderen Fall beschreibt: „aus einem gewollten Ausstieg würde ein
 * ungewollter Einstieg in die Gegenrichtung, mit echtem Risiko und ohne
 * Stop".
 *
 * ── Warum die Position die richtige Bezugsgröße ist ───────────────────────
 *
 * Ein Risiko-Exit ist durch die POSITION bestimmt, nicht durch den Lauf, der
 * ihn zufällig zuerst bemerkt. `openedAt` ist über das ganze Leben einer
 * Position stabil und bei einer neu eröffneten eine andere Zeit — dieselbe
 * Position wird also unter derselben Kennung geschlossen, egal wer den Exit
 * auslöst, und ein späterer Wiedereinstieg bekommt trotzdem eine neue.
 *
 * Alles andere behält die Lauf-Kennung: Ein Einstieg IST an seinen Lauf
 * gebunden — zwei Scans, die dasselbe Symbol kaufen wollen, sind zwei
 * Entscheidungen, keine Wiederholung derselben.
 *
 * Fehlt `openedAt` (Altbestand), bleibt es beim bisherigen Verhalten.
 */
export function auftragsLauf(
  req: { riskExit?: string | undefined },
  position: { openedAt?: string | undefined; qty?: number | undefined } | null,
  laufId: string,
  /**
   * Schließt dieser Auftrag die Position? Seit dem Drift-Paket 08.10. gilt
   * die positionsstabile Kennung für JEDEN Exit, nicht nur den Risiko-Exit:
   * Auch ein Signal-Exit, dessen Order ohne Fill stehen blieb, darf im
   * nächsten Lauf nicht unter neuer Kennung ein zweites Mal verkaufen.
   */
  schliesst = false,
): string {
  const exit = (typeof req.riskExit === 'string' && req.riskExit !== '') || schliesst;
  if (!exit) return laufId;
  const auf = position?.openedAt;
  if (typeof auf !== 'string' || auf === '') return laufId;
  /* Die MENGE gehört in die Kennung: Nach einem Teilschluss lebt die
   * Position mit derselben `openedAt` weiter. Dieselbe Kennung fände beim
   * Broker die alte, teilgefüllte Order — und der Duplicate-Pfad buchte
   * deren Fill ein zweites Mal, statt den Rest zu verkaufen; der Rest läge
   * dann für immer beim Broker. Eine neue Menge ist eine neue Order. */
  const qty = position?.qty;
  const stufe = typeof qty === 'number' && Number.isFinite(qty) && qty > 0
    ? `-q${Math.round(qty * 1e6) / 1e6}`
    : '';
  return `exit-${auf}${stufe}`;
}

/**
 * Ist dieser Broker-Fill schon im Buch (Drift-Paket 08.10.)?
 *
 * Eine Order wird höchstens EINMAL gebucht — egal, über welchen Weg ihr
 * Fill entdeckt wird (Routing, Duplicate-Nachschlag, Schutz-Order, Nachlauf).
 * Ohne diese Sperre buchte der Duplicate-Pfad einen längst verbuchten
 * Teilfill ein zweites Mal. Nicht lesbar ⇒ `false`: Lieber ein doppelt
 * gebuchter Fill, den der Abgleich meldet, als ein Exit, der nicht
 * stattfindet.
 */
/** Verbrauchte Schutz-Order von der Position lösen (Red-Team 08.10., H1). */
export async function schutzVerknuepfungLoesen(uid: string, symbol: string): Promise<void> {
  await getFirestore()
    .collection('users')
    .doc(uid)
    .collection('positions')
    .doc(symbol)
    .update({ schutz: null })
    .catch(() => undefined);
}

/**
 * Gebuchte Menge UND gebuchter Wert (Σ Menge × Broker-Kurs) je Order, als
 * Summe über alle Trades mit dieser Kennung (Red-Team 08.10., M3) — der
 * Wert erlaubt dem Ereigniskanal die exakte Tranchen-Preisformel
 * (Nachprüfung 08.10., N1): Der Preis einer fehlenden Tranche ist
 * (Gesamtmenge × Order-Durchschnitt − gebuchter Wert) / fehlende Menge, nicht
 * der Order-Durchschnitt, der den schon gebuchten Teil ein zweites Mal
 * mittelt. Preisquelle je Trade: der Broker-Kurs, sonst der Rohkurs.
 */
export async function gebuchtJeOrder(uid: string, brokerOrderId: string): Promise<{ menge: number; wert: number }> {
  const userRef = getFirestore().collection('users').doc(uid);
  // Auch das ARCHIV (Red-Team 08.10., M1): Ein Reset verschiebt die Trades
  // nach `tradesArchive`; ohne diesen Blick stünde ein längst gebuchter
  // Fill wieder als „fehlend" da und landete im frisch zurückgesetzten Buch.
  const [aktiv, archiv] = await Promise.all([
    userRef.collection('trades').where('brokerOrderId', '==', brokerOrderId).get().catch(() => null),
    userRef.collection('tradesArchive').where('brokerOrderId', '==', brokerOrderId).get().catch(() => null),
  ]);
  const zahl = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  const out = { menge: 0, wert: 0 };
  for (const snap of [aktiv, archiv]) {
    if (!snap) continue;
    for (const d of snap.docs) {
      const q = zahl(d.get('qty'));
      const kurs = zahl(d.get('brokerFillPrice')) || zahl(d.get('rawPrice')) || zahl(d.get('price'));
      out.menge += q;
      out.wert += q * kurs;
    }
  }
  return out;
}

/**
 * Preis der fehlenden Tranche (Nachprüfung 08.10., N1) — pur. Enthält das
 * Fenster genau den fehlenden Teil, gilt sein gewichteter Preis. Sonst die
 * exakte Formel aus dem Order-Durchschnitt: (gesamt × Ø − gebuchter Wert) /
 * fehlt — der Order-Durchschnitt allein mittelte den schon gebuchten Teil ein
 * zweites Mal (5 @ 100 gebucht, 5 @ 110 folgen: Ø 105 ergäbe 102,5 im Buch).
 * Unbrauchbare Zwischenwerte fallen auf den Fensterpreis zurück.
 */
export function tranchenPreis(
  fenster: { menge: number; preis: number },
  gesamt: number,
  orderAvg: number,
  schon: number,
  gebuchtWert: number,
  fehlt: number,
): number {
  if (Math.abs(fenster.menge - fehlt) < 1e-9 || !(orderAvg > 0) || !(fehlt > 0)) return fenster.preis;
  if (!(schon > 0) || !(gebuchtWert > 0)) return orderAvg;
  const p = (gesamt * orderAvg - gebuchtWert) / fehlt;
  return Number.isFinite(p) && p > 0 ? Math.round(p * 10_000) / 10_000 : fenster.preis;
}

export async function fillSchonGebucht(uid: string, brokerOrderId: string | null | undefined): Promise<boolean> {
  if (!brokerOrderId) return false;
  const schon = await getFirestore()
    .collection('users')
    .doc(uid)
    .collection('trades')
    .where('brokerOrderId', '==', brokerOrderId)
    .limit(1)
    .get()
    .catch(() => null);
  return schon !== null && !schon.empty;
}

/**
 * Schließt diese Order einen BRUCHSTÜCK-Bestand (pur)?
 *
 * Dann sind Bruchstücke immer erlaubt — unabhängig davon, was die
 * Asset-Metadaten sagen oder ob sie erreichbar sind. Sonst gälte für den
 * Ausstieg `fractional = (asset?.fractionable ?? istKrypto)`: Bei fehlenden
 * Metadaten wäre 0,4 Stück „unter 1" und der Verkauf würde mit
 * `qty_unter_1` abgewiesen — ein Ausstieg, der an einer Prüfung scheitert
 * (Regel: Ausstiege werden nie verhindert).
 */
export function schliesstBruchstueck(schliesst: boolean, positionsMenge: number | null | undefined): boolean {
  return schliesst && typeof positionsMenge === 'number' && Number.isFinite(positionsMenge) && positionsMenge > 0 && positionsMenge % 1 !== 0;
}

/**
 * Deckt der Broker-Bestand einen Ausstieg (pur)? MESSUNG, kein Tor (07.12.).
 *
 * Am 07.12. standen beim Broker vier Positionen, die das Buch nicht führt
 * (PFE −1 als Short, SNDK +14, BOTZ +2, dazu TXG −48). Die Spur von PFE
 * führt zu einem Ausstieg, der mehr verkaufte, als der Broker hielt: Ein
 * Exit liest nirgends den Bestand, sondern verkauft die BUCH-Menge. Wo die
 * Lücke entsteht, ist ohne Daten offen (Teilfill einer schließenden Order,
 * der Rest füllt nach dem Storno noch; fillSync kann den Rest nicht buchen).
 * Bevor am Ausstieg etwas verändert wird — Exits werden nie verhindert —,
 * wird er gemessen: `executeTrade` vergleicht vor dem Senden und meldet.
 *
 * `ok`: Bestand deckt die Buchmenge (0,5 % Luft für Gebührenabzug).
 * `weniger`: Broker hält weniger als das Buch. `keiner`: Broker hält nichts.
 * `gegenseite`: Broker führt die andere Richtung (der Exit würde sie
 * vergrößern).
 */
export function exitDeckung(
  buchMenge: number,
  buchSeite: 'long' | 'short',
  bestand: { qty: number; seite: 'long' | 'short' } | null,
): 'ok' | 'weniger' | 'keiner' | 'gegenseite' {
  if (bestand === null || !(bestand.qty > 0)) return 'keiner';
  if (bestand.seite !== buchSeite) return 'gegenseite';
  return bestand.qty >= buchMenge * 0.995 ? 'ok' : 'weniger';
}

export function mengeZuKlein(qty: number, fractional: boolean, echterFill: boolean): boolean {
  if (echterFill) return !(qty > 0);
  return !(qty >= (fractional ? 1e-6 : 1));
}

/**
 * Ganze Stücke für eröffnende Aktien-Orders, wo möglich (05.10.).
 *
 * Alpaca nimmt Stop-Orders nur für ganze Stücke. Der Schutz-Stop deckt
 * deshalb nur den ganzzahligen Teil einer Position (`planeSchutzStop` rundet
 * ab) — bei 1.433,11 CCG blieben 0,11 Stück ohne Netz, bei 0,57 AAPL die
 * ganze Position. Der Neubau kaufte deshalb nur ganze Stücke.
 *
 * Übernommen nur dort, wo es kaum etwas kostet: Abgerundet wird nur, wenn
 * dabei mindestens 90 % der geplanten Menge bleiben (ab ~10 Stück, oder
 * knapp über einer ganzen Zahl). 1,9 Stück werden NICHT zu 1 — das hätte die
 * Position fast halbiert (Prüfbefund 05.10.); dort deckt der Stop eben den
 * ganzzahligen Teil. Unter einem Stück bleibt es ohnehin bei der
 * Bruchstück-Order, damit kleine Konten weiter handeln.
 * Krypto (Stops dort als `stop_limit` mit Bruchstücken) und schließende
 * Orders (sie bewegen exakt die offene Menge) bleiben unberührt.
 */
export function ganzeStueckeWoMoeglich(qty: number, klasse: string | null, eroeffnet: boolean): number {
  if (!eroeffnet || klasse === 'crypto' || !(qty >= 1)) return qty;
  const ganz = Math.floor(qty);
  return ganz / qty >= 0.9 ? ganz : qty;
}

/**
 * Doppelkauf-Sperre (Prüfbefund 05.10.) — die Regel pur, Begründung an der
 * Aufrufstelle in `executeTrade`: Ein Engine-Kauf in eine bestehende
 * Position nur mit ausdrücklicher Aufstockung und nur beim selben Besitzer.
 */
export function doppelkaufGesperrt(
  req: Pick<TradeRequest, 'source' | 'side' | 'aufstockung' | 'core'>,
  position: Pick<Position, 'core'> | null,
  schliesst: boolean,
): boolean {
  if (req.source !== 'engine' || req.side !== 'buy' || schliesst || position === null) return false;
  return req.aufstockung !== true || (position.core === true) !== (req.core === true);
}

/** Geldbeträge auf Cent runden — Float-Drift hat im Kontostand nichts zu suchen. */
function roundCents(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Wie lange der letzte Konto-Abgleich als Kapital-Deckel nachwirkt.
 *
 * Der Abgleich läuft mit jedem Scan (Minuten-Takt); 24 Stunden überbrücken
 * Wochenenden und Ausfälle der Broker-API, ohne dass eine uralte Zahl ewig
 * weiterklemmt. Nach Ablauf gilt wieder das Buch allein — zusammen mit dem
 * Totmann-Wächter, der stehende Scans ohnehin meldet.
 */
export const KAPITAL_DECKEL_STD = 24;

/**
 * Womit ein EINSTIEG rechnen darf (Audit 13.08., Hochbefund 1).
 *
 * `kontoAbgleich` berechnet seit dem 12.08. das `sicheresCash` — das Minimum
 * aus Buch- und Broker-Cash — und legt es im Vermerk `risk.abgleich` ab. Bis
 * heute LAS es dort niemand: `sizeOrder` und die Deckungsprüfung rechneten
 * weiter allein mit `wallet.paperBalance`. Genau das war der Anlassfall vom
 * 12.08.: Buch +39 311 $, Broker −45 286 $ — das Buch gab munter weitere
 * Käufe frei, real lief jeder davon auf Kredit.
 *
 * Der Deckel wirkt nur auf Einstiege (Sizing + Deckungsprüfung). Exits und
 * die Wallet-Arithmetik rechnen weiter mit dem echten Buchstand: Ein Stop,
 * der wegen einer Buchungsdifferenz nicht auslöst, wäre gefährlicher als die
 * Differenz selbst — und eine Buchung mit geklemmter Zahl machte das Buch
 * zum Lügner.
 */
export function kapitalDeckel(
  vermerk: unknown,
  buchCash: number,
  jetztIso: string,
): number {
  if (typeof vermerk !== 'object' || vermerk === null) return buchCash;
  const v = vermerk as { at?: unknown; konto?: { sicheresCash?: unknown } };
  const cash = v.konto?.sicheresCash;
  if (typeof cash !== 'number' || !Number.isFinite(cash)) return buchCash;
  if (typeof v.at !== 'string') return buchCash;
  const alter = Date.parse(jetztIso) - Date.parse(v.at);
  // Zukunfts-Stempel oder unlesbares Datum ⇒ dem Vermerk nicht trauen,
  // aber in die KONSERVATIVE Richtung: Der Deckel gilt dann trotzdem.
  if (Number.isFinite(alter) && alter > KAPITAL_DECKEL_STD * 3_600_000) return buchCash;
  return sicheresKapital(buchCash, cash);
}

/**
 * Positionsgröße eines Kaufs (pure, testbar) — MA-Audit 26.07.:
 * Basis ist per Default der VERFÜGBARE Cash ('balance'), nicht mehr das
 * Startkapital. Grund (Owner-Feedback): Mit fixen Startkapital-Tranchen
 * scheiterte jeder Kauf still an 'zu_wenig_cash', sobald der Rest-Cash die
 * Tranche nicht mehr deckte — das Wallet stand dann groß im Depot, aber der
 * Auto-Trader handelte nicht mehr. Cash-Basis kann IMMER kaufen, solange
 * floor(cash·pct/price) ≥ 1 Stück ergibt. 'initial' bleibt als bewusste
 * Option für fixe Tranchen (Referenz-Verhalten).
 */
export function sizeOrder(
  strategy: Strategy,
  balance: number,
  effPrice: number,
  fractional = false,
  margin?: MarginBudget,
  stopDistancePct?: number,
  sizeFactor = 1,
): number {
  // Überzeugungs-Sizing (01.08.): Der Faktor wirkt auf den PROZENTSATZ der
  // Tranche und wird gemeinsam mit ihm bei 25 % gedeckelt — die
  // Klumpengrenze der Risiko-Hülle bleibt die letzte Instanz.
  const f = Number.isFinite(sizeFactor) && sizeFactor > 0 ? Math.min(1.5, Math.max(0.25, sizeFactor)) : 1;
  const pctCap = (pct: number): number => Math.min(25, pct * f);
  // Risiko-Sizing hat Vorrang, wenn es eingeschaltet IST und der Stop-Abstand
  // bekannt ist (28.07.): Dann bestimmt nicht mehr der Depotanteil die
  // Stückzahl, sondern der Betrag, der im Stop-Fall verloren gehen darf —
  // für jede Position derselbe. Fehlt der Stop-Abstand, fällt es bewusst auf
  // den alten Weg zurück statt auf einer unbekannten Zahl zu rechnen.
  const risikoPct = strategy.engine.riskPerTradePct ?? 0;
  if (risikoPct > 0 && typeof stopDistancePct === 'number' && stopDistancePct > 0) {
    const eigenkapital = margin ? margin.equity : Math.max(0, balance);
    const q = riskBasedQty({
      equity: eigenkapital,
      riskPerTradePct: risikoPct * f,
      stopDistancePct,
      effPrice,
      maxPositionPct: pctCap(strategy.engine.maxPositionPct),
      ...(margin ? { buyingPower: margin.buyingPower } : {}),
      fractional,
    });
    if (q > 0) return q;
  }
  // Mit Hebel entscheidet nicht mehr der Cash, sondern das EIGENKAPITAL über
  // die Tranche — sonst schrumpfte sie mit jedem Kauf gegen null und der
  // Hebel wäre nach der ersten Handvoll Positionen wirkungslos, obwohl noch
  // Kaufkraft da ist. Die Kaufkraft deckelt zusätzlich (sizeWithMargin).
  if (margin) {
    return sizeWithMargin(margin, pctCap(strategy.engine.maxPositionPct), effPrice, fractional, margin.leverage);
  }
  const base = strategy.broker.sizingBase ?? 'balance';
  const capital = base === 'initial' ? strategy.broker.initialCapital : Math.max(0, balance);
  const raw = (capital * pctCap(strategy.engine.maxPositionPct)) / 100 / effPrice;
  // Krypto handelt real in BRUCHTEILEN (MA-Fund 26.07.): floor auf ganze
  // Stücke ergab bei BTC (~64 000 $) mit einer 2 500-$-Tranche IMMER 0 —
  // die Engine konnte teure Coins schlicht nie kaufen ('qty_unter_1').
  // µ-Einheiten (6 Nachkommastellen) sind Kauf-Standard der Krypto-Börsen.
  if (fractional) return Math.floor(raw * 1e6) / 1e6;
  return Math.floor(raw);
}

export interface TradeResult {
  executed: boolean;
  reason?: string;
  trade?: Trade & { id: string };
}

/**
 * Puffer des Grenzpreises für Krypto-Einstiege der Kurzfrist-Umkehr (27.10.).
 *
 * Gemessen: Von 6 Umkehr-Krypto-Einstiegen am 27.10. füllten 5 NICHT
 * (`broker_kein_fill`). Ursache ist im Wesentlichen die Kursquelle, nicht
 * der Markt (Red-Team 27.10.): Entschieden wird auf dem Yahoo-Kurs,
 * gehandelt an Alpacas Ask, Wartefenster 12 s — ein Limit exakt am
 * Yahoo-Kurs füllt nur, wenn Alpaca gerade darunter liegt. Ohne Fills
 * bekommt die Umkehr-Krypto-Messung keine Stichprobe; das ist der Grund
 * für den Puffer. Er deckelt das Abrutschen hart; füllt selbst das nicht,
 * storniert K-2c wie bisher.
 *
 * Ehrlich zu den Kosten: Die Rückrechnung setzte 0,25 % je Seite pauschal
 * an. Live kommen der Abstand Alpaca-Ask ↔ Yahoo (bis zum Puffer) und beim
 * Ausstieg der Market-Spread dazu. Deshalb misst der Kryptolauf das
 * Abrutschen je Einstieg (meta/umkehr.krypto.abrutschen); ob Krypto in der
 * Umkehr bleibt, entscheidet weiter die Messung je Klasse (quellen7t,
 * Klassen-Regler) — nicht dieser Puffer. Saubere Fortsetzung: Grenzpreis
 * aus Alpacas eigenem Ask statt aus Yahoo.
 */
export const UMKEHR_KRYPTO_LIMIT_PUFFER = KRYPTO_LIMIT_PUFFER;

/**
 * Wartefenster für MARKET-Einstiege der Kurzfrist-Umkehr (10.11.).
 *
 * Gemessen: Der Morgenlauf kauft um 09:35 ET — und Alpaca füllte dort
 * Market-Orders liquider Standardwerte (CVX, PM, XOM am 10.11.; 4 Fälle am
 * 06.11.) nicht innerhalb der üblichen ~4 s. Der K-2c-Storno räumte sie
 * ab, der Kauf fiel aus (`broker_kein_fill`) — jeden Morgen ein Teil der
 * geplanten Einstiege. Die Umkehr kauft je Plan genau EINMAL; ein
 * verpasster Einstieg wird nicht nachgeholt.
 *
 * Mehr Geduld kostet nur dann Laufzeit, wenn die Order wirklich nicht
 * füllt (zurückgekehrt wird beim ersten vollständigen Fill). Der Storno
 * danach bleibt, wie er ist. Nur ERÖFFNENDE Market-Orders der Umkehr —
 * Ausstiege und alle anderen Wege behalten ihr Fenster; Limit-Einstiege
 * haben ihr eigenes.
 */
export const UMKEHR_MARKET_WARTE = { versuche: 12, pauseMs: 1000 } as const;

/** Wartefenster-Vorgabe für das Routing (pur): nur Umkehr-Market-Einstiege bekommen mehr Geduld. */
export function einstiegsWarteFenster(
  eroeffnet: boolean,
  quelle: string | null,
  limit: boolean,
): { versuche?: number; pauseMs?: number } {
  return eroeffnet && quelle === 'umkehr' && !limit ? { ...UMKEHR_MARKET_WARTE } : {};
}

/**
 * Darf ein Einstieg, der im Wartefenster gar nicht gefüllt hat, beim
 * Broker stehen bleiben (pur)?
 *
 * Nur eröffnende MARKET-Orders der Kurzfrist-Umkehr: Sie kauft je Plan
 * genau einmal (Tagesstempel), der Scan eröffnet für Umkehr-Konten nichts
 * (`umkehr_modus`) — die Doppelposition, vor der der K-2c-Storno schützt,
 * kann dort nicht entstehen. Limit-Einstiege (Krypto) behalten ihren
 * Storno: Ein Limit, das nicht füllt, soll nicht stundenlang im Buch
 * liegen. Alle anderen Wege unverändert.
 */
export function umkehrEinstiegBleibtStehen(eroeffnet: boolean, quelle: string | null, limit: boolean): boolean {
  return eroeffnet && quelle === 'umkehr' && !limit;
}

/**
 * So lange lässt der Nachlauf einen stehengelassenen, noch UNGEFÜLLTEN
 * Umkehr-Einstieg arbeiten, bevor er ihn storniert. Zehn Minuten sind zwei
 * Scan-Takte; weil der Nachlauf nur im 5-Minuten-Scan läuft, sind es
 * wirksam 10–15 Minuten. Läuft der Scan für das Konto nicht (Engine aus),
 * arbeitet die Day-Order bis zum Fill oder Börsenschluss; gebucht wird
 * dann, sobald der Scan wieder läuft.
 */
export const UMKEHR_EINSTIEG_GEDULD_MS = 10 * 60_000;

/**
 * Darf der Nachlauf eine eröffnende Order noch arbeiten lassen (pur)?
 *
 * Drei Bedingungen, alle nötig: Der Vermerk trägt das Merkmal des bewusst
 * unterlassenen Stornos (nicht bloß die Quelle — die tragen auch Krypto-
 * Limits mit hängendem Storno und Netzfehler-Vermerke); die Order ist noch
 * UNGEFÜLLT (ab dem ersten Stück wird der Rest storniert, s.
 * `restStehenLassen`); und die Geduld ist nicht abgelaufen. Ein fehlender
 * oder kaputter Zeitstempel zählt als abgelaufen.
 */
export function nachlaufLaesstArbeiten(stehenGelassen: unknown, alterMs: number, filledQty: number): boolean {
  return (
    stehenGelassen === true &&
    !(filledQty > 0) &&
    Number.isFinite(alterMs) && alterMs >= 0 && alterMs < UMKEHR_EINSTIEG_GEDULD_MS
  );
}

/**
 * Bekommt eine per Nachlauf fertig gewordene eröffnende Order jetzt ihren
 * Schutz-Stop (pur)? Erst im ENDZUSTAND — solange die Kauf-Order lebt,
 * weist Alpaca jeden Verkaufs-Stop als Wash-Trade ab — und nur, wenn sie
 * überhaupt gefüllt hat.
 */
export function nachlaufSchutzFaellig(eroeffnend: boolean, endzustand: boolean, filledQty: number): boolean {
  return eroeffnend && endzustand && filledQty > 0;
}

/**
 * So lange sperrt ein stehengelassener Einstieg weitere Einstiege in sein
 * Symbol — das Dreifache der Geduld. Danach ist der Vermerk entweder
 * abgearbeitet oder er hängt (Konto ohne Scan); ein hängender Vermerk soll
 * ein Symbol nicht auf Dauer sperren.
 */
export const EINSTIEG_SPERRE_MAX_MS = 3 * UMKEHR_EINSTIEG_GEDULD_MS;

/** Sperrt dieser Vermerk einen weiteren Einstieg ins selbe Symbol (pur)? */
export function vermerkSperrtEinstieg(
  v: { art?: unknown; stehenGelassen?: unknown; at?: unknown },
  jetztMs: number,
): boolean {
  if (v.art === 'exit_offen' || v.stehenGelassen !== true) return false;
  const alter = jetztMs - Date.parse(String(v.at ?? ''));
  return Number.isFinite(alter) && alter >= 0 && alter < EINSTIEG_SPERRE_MAX_MS;
}

/**
 * Arbeitet zu diesem Symbol noch eine bewusst stehengelassene Einstiegs-
 * Order? Lesefehler → nein: Scheitert Firestore hier, scheitert auch die
 * Buchung danach; die Prüfung soll keinen eigenen Ausfallgrund schaffen.
 */
export async function stehengelassenerEinstieg(uid: string, symbol: string): Promise<boolean> {
  try {
    const snap = await getFirestore()
      .collection('users').doc(uid).collection('offeneOrders')
      .where('symbol', '==', symbol)
      .limit(10)
      .get();
    const jetzt = Date.now();
    return snap.docs.some((d) => vermerkSperrtEinstieg(d.data() as Record<string, unknown>, jetzt));
  } catch {
    return false;
  }
}

/**
 * Den Vermerk für diesen Lauf beanspruchen (Red-Team 23.11., Runde 2, M3).
 *
 * Der Nachlauf liest die schon gebuchte Menge AUSSERHALB der Buchungs-
 * Transaktion, und `aufstockung` umgeht dort die Doppelbuchungs-Sperre.
 * Zwei gleichzeitige Nachläufe (doppelte Scheduler-Zustellung) buchten
 * dieselbe Differenz zweimal. Das war schon so, betraf aber nur seltene
 * Storno-Reste — seit dem Stehenlassen läuft jeder späte Umkehr-Fill über
 * diesen Weg. Wer den Vermerk nicht bekommt, überspringt ihn; der Anspruch
 * verfällt nach `NACHLAUF_ANSPRUCH_MS` von selbst (abgestürzter Lauf).
 */
export const NACHLAUF_ANSPRUCH_MS = 180_000;

/** Ist der Vermerk gerade von einem anderen Lauf beansprucht (pur)? */
export function vermerkBeansprucht(inArbeitBis: unknown, jetztMs: number): boolean {
  const bis = Date.parse(String(inArbeitBis ?? ''));
  return Number.isFinite(bis) && bis > jetztMs;
}

async function beanspruchVermerk(ref: FirebaseFirestore.DocumentReference): Promise<boolean> {
  return getFirestore()
    .runTransaction(async (tx) => {
      const v = await tx.get(ref);
      if (!v.exists) return false;
      const jetzt = Date.now();
      if (vermerkBeansprucht(v.get('inArbeitBis'), jetzt)) return false;
      tx.update(ref, { inArbeitBis: new Date(jetzt + NACHLAUF_ANSPRUCH_MS).toISOString() });
      return true;
    })
    .catch(() => false);
}

/**
 * Symbole, zu denen ein Konto noch einen eröffnenden Order-Vermerk führt —
 * dort kann beim Broker eine Kauf-Order arbeiten oder gefüllt sein, die das
 * Buch noch nicht kennt. Wer kauft und nur das Buch fragt, übersieht sie
 * (Red-Team 23.11., M1: Der Sockel-Lauf um 09:45 ET hätte dasselbe Symbol
 * in eine laufende Umkehr-Order gekauft; der Nachlauf hätte den Umkehr-Fill
 * dann in die Sockel-Position gebucht). Lesefehler → leere Menge: Dieser
 * Helfer darf keinen Lauf anhalten.
 */
export async function offeneEinstiegsSymbole(uid: string): Promise<Set<string>> {
  const symbole = new Set<string>();
  try {
    const snap = await getFirestore()
      .collection('users').doc(uid).collection('offeneOrders')
      .limit(50)
      .get();
    for (const d of snap.docs) {
      const art = d.get('art') as unknown;
      const symbol = d.get('symbol') as unknown;
      if (art !== 'exit_offen' && typeof symbol === 'string' && symbol) symbole.add(symbol);
    }
  } catch {
    // leer — s. o.
  }
  return symbole;
}

/**
 * Grenzpreis eines Krypto-EINSTIEGS (pur). Umkehr und Handkauf: Kurs +
 * Puffer (sofort ausführbar, gedeckelt). Alle anderen Wege: Maker-Limit am
 * Kurs (Hebel 1b, unverändert). Ausstiege erreichen diese Funktion nie (nur
 * `eroeffnet`).
 *
 * Handkauf (Owner-Meldung 02.01.): Zwei ETH-Käufe endeten mit
 * `broker_kein_fill` — das Limit lag exakt am Yahoo-Kurs, und ob Alpacas
 * Briefkurs gerade darunter liegt, ist Zufall. Wer „Kaufen" bestätigt, will
 * die Position und nicht 0,1 % Maker-Ersparnis.
 */
export function kryptoEinstiegsLimit(preis: number, side: 'buy' | 'sell', quelle: string | null): number {
  if ((quelle === 'umkehr' || quelle === 'hand') && side === 'buy') {
    if (!Number.isFinite(preis) || preis <= 0) return 0;
    // Nie UNTER dem Kurs (Red-Team H1): Der Kauf rundet auf den Tick ab — im
    // Band 1–2 $ verschwand der Puffer so ganz, bei 1,001 → 1,00 lag das
    // Limit sogar darunter. Mindestens der aufgerundete Kurs, höchstens
    // Kurs × (1 + Puffer) abgerundet.
    return Math.max(rundeLimitPreis(preis, 'sell'), rundeLimitPreis(preis * (1 + UMKEHR_KRYPTO_LIMIT_PUFFER), 'buy'));
  }
  return rundeLimitPreis(preis, side);
}

/** Einstiegs-ATR nur stempeln, wenn er eine echte positive Zahl ist. */
export function atrStempel(v: number | null | undefined): { einstiegAtrPct?: number } {
  return typeof v === 'number' && Number.isFinite(v) && v > 0
    ? { einstiegAtrPct: Math.round(v * 1000) / 1000 }
    : {};
}

/**
 * Anschaffungsbezug für einen SCHLIESSENDEN Trade (04.08.).
 *
 * Der Grund, warum das hier stehen muss und nicht später nachgerüstet werden
 * kann: Das Positions-Doc wird in derselben Transaktion gelöscht. Danach ist
 * Einstand und Eröffnungszeitpunkt nur noch dadurch rekonstruierbar, dass man
 * Käufe und Verkäufe je Symbol chronologisch paart — und das funktioniert NUR,
 * solange Nachkauf verboten und jeder Verkauf ganz ist. Genau diese beiden
 * Bedingungen fallen, sobald es Teilverkäufe gibt.
 */
function anschaffung(pos: Position, jetzt: string): Partial<Trade> {
  const auf = Date.parse(pos.openedAt);
  const zu = Date.parse(jetzt);
  /* Der Extremkurs seit Einstieg gehört aus DEMSELBEN Grund hierher wie der
   * Einstand: Er lebt am Positions-Doc, und das ist gleich gelöscht.
   *
   * Ohne ihn ist eine Frage grundsätzlich unbeantwortbar — nicht schwer,
   * sondern unmöglich: Hat ein nachziehender Stop einen Gewinn GESICHERT oder
   * einen Aufschwung ABGESCHNITTEN? Beides sieht im Trade-Log identisch aus.
   * Am 23.08. ist genau daran eine Auswertung gescheitert: Der
   * `trailing_stop`-Eimer stand mit −2.253 $ auf neun Trades da, und es gab
   * keinen Weg festzustellen, wie weit diese neun Positionen vorher gelaufen
   * waren. Ohne den Peak bleibt jede Trailing-Bewertung Meinung.
   *
   * Rein beschreibend: Kein Buchungspfad liest diese Felder, und keine
   * Handelsentscheidung hängt an ihnen. */
  /* NUR wenn die Position beobachtbar über den Einstand gelaufen ist.
   *
   * Ein Peak GLEICH dem Einstand sagt nichts: Er entsteht beim Öffnen (dort
   * wird `highWater` auf den Einstandskurs gesetzt) und ebenso bei
   * `adoptBroker`, das die Wasserstandsmarke auf den übernommenen Einstand
   * zurücksetzt. Beides als Zahl zu schreiben ergäbe Trades der Form
   * „40 Tage gehalten, nie einen Cent im Plus" — eine Aussage, die die Daten
   * nicht hergeben. Das Feld wegzulassen ist ehrlicher: Sein Fehlen heißt
   * genau „kein Anstieg beobachtet", und das stimmt in beiden Fällen. */
  const roh = pos.side === 'short' ? pos.lowWater : pos.highWater;
  const peak =
    typeof roh === 'number' && Number.isFinite(roh) && roh > 0 &&
    (pos.side === 'short' ? roh < pos.avgEntry : roh > pos.avgEntry)
      ? roh
      : null;
  return {
    entryPrice: pos.avgEntry,
    acquiredAt: pos.openedAt,
    ...atrStempel(pos.einstiegAtrPct),
    ...(peak !== null ? { peakPrice: peak } : {}),
    ...(Number.isFinite(auf) && Number.isFinite(zu)
      ? { holdingDays: Math.round(((zu - auf) / 86_400_000) * 100) / 100 }
      : {}),
  };
}

/**
 * Momentaufnahme des Signals, die ans Trade-Journal geht (M12).
 *
 * Rein beschreibende Daten — bewusst OHNE Kurs-Bars: Die ≤-60-Bars-Idee aus
 * dem Milestone würde jedes Journal-Doc um ein Vielfaches aufblähen, und der
 * spätere Tagesfilm rekonstruiert denselben Ausschnitt ohnehin aus den
 * `ohlc`-Chunks (Datum + Symbol reichen als Schlüssel).
 */
export interface SignalKontext {
  /** Entscheidungspfad: konfluenz | regelbaum | momentum | manuell. */
  typ: string;
  /** Indikator-Stimmen des Scans (rsi/macd/bollinger → buy/sell/hold). */
  votes?: Record<string, string>;
  /** Konfluenz der gewählten Richtung inkl. Prognose-Stimme. */
  konfluenz?: number;
  /** Erforderliche Konfluenz laut Einstellung — macht „knapp" sichtbar. */
  minKonfluenz?: number;
  /** Prognose-Stimme, falls sie mitgestimmt hat. */
  forecast?: { dir: string; weight: number };
  /** Regime-Zustand zum Zeitpunkt der Entscheidung. */
  regime?: string;
  /**
   * Kam dieser Einstieg NUR durch die ampel-gedeckte Trendstimme zustande?
   * (Owner 18.08.)
   *
   * Die Regel ist seit dem 17.08. scharf und hat die Signalzahl von 0 auf
   * 23 je Scan gehoben — in den ersten 31 Stunden 18 neue Trades, und der
   * Gebührenanteil stieg von 57 % auf 68 %. Ob das gute oder teure Trades
   * sind, kann niemand aus der Summe lesen: Sie stehen im Buch neben
   * Positionen, die Tage vorher aus einer anderen Logik entstanden.
   *
   * Mit diesem Etikett lässt sich die Frage in zwei Wochen beantworten
   * statt diskutieren — dieselbe Disziplin, mit der der Schatten seine
   * Varianten trennt. Ein Feature, dessen Ertrag man nicht isolieren kann,
   * kann man auch nicht verantworten.
   */
  soloTrend?: boolean;
  /**
   * KI-Kaskade Stufe 2b (06.10.): Das gegengeprüfte KI-Urteil, das an
   * dieser Entscheidung mitgewirkt hat — an Einstiegen als Stimme, an
   * `ki_news`-Ausstiegen als Grund. `probe` = der Einstieg kam NUR durch die
   * KI zustande und handelt in Probegröße. Stufe 3 misst genau diese
   * Kohorte gegen den Markt; ohne Etikett wäre sie unbeurteilbar (dieselbe
   * Disziplin wie `soloTrend`). `konfluenz` oben bleibt die Zahl OHNE KI.
   */
  ki?: { newsId: string; richtung: string; gewicht: number; staerke: number; eingepreist: string | null; probe: boolean };
  /** Lexikon-Rückfall bei erschöpftem KI-Budget (halbes Gewicht). */
  lexikon?: { dir: string; weight: number; probe: boolean };
}

export interface TradeRequest {
  uid: string;
  symbol: string;
  side: 'buy' | 'sell';
  price: number;
  /** Stückzahl; ohne Angabe beim Kauf: Positionsgröße aus maxPositionPct. */
  qty?: number;
  source: 'engine' | 'manual';
  /** Risiko-Exit-Grund (stop_loss/take_profit/trailing_stop/max_hold). */
  riskExit?: string;
  /**
   * Eingefrorener Signal-Kontext für das Trade-Journal (M12).
   *
   * Warum EINFRIEREN statt nachschlagen: Votes, Konfluenz und Regime sind
   * eine Momentaufnahme des Scans — fünf Minuten später stehen dieselben
   * Indikatoren anders, und aus den Trade-Records allein ist nicht mehr
   * rekonstruierbar, WARUM die Engine gehandelt hat. Optional und rein
   * beschreibend: Kein Buchungspfad liest dieses Feld.
   */
  signalContext?: SignalKontext;
  /** Asset-Klasse für klassen-spezifische Risiko-Level (MA6). */
  assetClass?: string | null;
  /**
   * ECHTER Ausführungskurs vom Broker (M13) — ersetzt die Schätzung
   * `effectivePriceForClass`. Genau dafür gibt es das Routing: Die Schätzung
   * kennt weder Teilausführungen noch den tatsächlichen Spread, und bei einer
   * Kante von 0,143 % gegen 0,300 % Kosten entscheidet diese Größenordnung
   * darüber, ob das System trägt.
   */
  fillPreis?: number;
  /** Order-Kennung beim Broker — die Brücke zwischen Buch und Depot. */
  brokerOrderId?: string;
  /**
   * Der REST der schließenden Order ist nachweislich tot (23.08.).
   *
   * Nur mit dieser Zusicherung darf ein Teilfill die Position VERKLEINERN
   * statt sie zu schließen (`schlussMenge`). Ohne sie wäre die Restmenge im
   * Buch eine geladene Waffe: Eine schließende Order bleibt bei ausbleibendem
   * Fill BEWUSST stehen (`orderRouting.ts`, „ein später Fill ist erwünscht").
   * Füllt sie danach doch noch durch, liegen beim Broker null Stücke — und
   * der nächste Puls sähe im Buch einen Rest, für den er eine ZWEITE
   * Verkaufsorder losschickt. Genau davor warnt `schutzAufheben` weiter
   * unten: Aus einem gewollten Ausstieg würde ein ungewollter Leerverkauf in
   * die Gegenrichtung, ohne Stop.
   *
   * Wahr ist die Zusicherung an ZWEI Stellen (seit 24.08.): `pflegeSchutz`
   * storniert den Rest der Stop-Order selbst, bevor es den gefüllten Teil
   * meldet — und `routeOrder` (`orderRouting.ts`) storniert seit dem
   * Root-Cause-Fix der wiederkehrenden Broker-Buch-Drift den Rest einer
   * teilgefüllten SCHLIESSENDEN Order selbst, bevor `executeTrade` hier
   * bucht (`RoutingErgebnis.restStorniert`). Beidesmal gilt: nur bei
   * BESTÄTIGTEM Storno, nie geraten. `schutzAufheben` gehört NICHT dazu —
   * dort ist der Stornoversuch ja gerade fehlgeschlagen (`nicht_stornierbar`),
   * die Order lebt weiter.
   *
   * Fehlend = wie bisher ganz schließen. Das ist die konservative Antwort:
   * Eine zu große Buchung ist ein Fehler in den Zahlen, eine ungedeckte
   * Rest-Position ein Fehler mit Richtung.
   */
  restStorniert?: boolean;
  /**
   * REST einer schließenden Order, von der schon eine Tranche gebucht ist
   * (24.12.): die Menge, die laut Aufrufer zu dieser Order bereits im Buch
   * steht. `qty` ist dann die Differenz zur kumulierten Broker-Menge. Die
   * Transaktion prüft den Stand selbst nach und bucht nur, wenn er noch
   * stimmt — so bleibt auch ein paralleler Lauf ohne Doppelbuchung.
   */
  restNach?: number;
  /**
   * Leerverkauf erlauben (Owner 26.07.): sell OHNE Position eröffnet dann
   * einen Short statt mit 'keine_position' abzulehnen. Buy auf eine
   * Short-Position deckt IMMER ein (kein Flag nötig — die Position sagt es).
   */
  openShort?: boolean;
  /**
   * Kaufkraft unter Hebel (Owner-Wunsch 28.07.). Ohne dieses Feld ist der
   * Trade strikt BAR gedeckt — exakt das Verhalten von vorher. Der Aufrufer
   * setzt es nur, wenn `broker.leverage > 1` UND das Signal überzeugend
   * genug ist (`effectiveLeverage`).
   */
  margin?: MarginBudget;
  /**
   * Steckbrief des Einstiegs (Trade-Filter 31.07.) — nur bei ÖFFNENDEN
   * Trades gesetzt; landet am Positions-Doc und beim Schließen mit dem
   * realisierten P&L in der globalen Lernstatistik (meta/tradeFilter).
   */
  bucket?: string;
  /**
   * SOCKEL-Kauf des Kern-Satelliten (04.08.): stempelt `core: true` auf die
   * Position. Der 5-Minuten-Scan fasst solche Positionen dann nicht mehr an —
   * siehe Position.core. Nur der Momentum-Lauf setzt dieses Flag.
   */
  core?: boolean;
  /**
   * EINSTIEGSWEG (Task 18) — nur bei ÖFFNENDEN Trades; fehlt er, liest die
   * Buchung ihn aus `bucket`/`source` (`einstiegsQuelle`). Landet als
   * `Position.quelle` und beim Schließen am Trade. Reines Etikett.
   */
  quelle?: string;
  /**
   * AUSDRÜCKLICHE Aufstockung einer bestehenden Long-Position (Sockel-
   * Nachschub #345, Red-Team-Befund 20.08.): erlaubt dem Buchungspfad das
   * Einmischen in die Position, das seit dem Vorfall 05.08. sonst nur
   * echten Fills offensteht. Gesetzt vom wöchentlichen Momentum-/Sockel-
   * Lauf und (seit 02.01.2027) vom bestätigten Nachkauf von Hand in eine
   * Buch-Position; der Scan setzt es nie — sein Wiederholungskauf-Schutz
   * bleibt unverändert. Ohne echten Fill zahlt die Aufstockung
   * strikt aus dem Cash (zu_wenig_cash statt Kredit).
   */
  aufstockung?: boolean;
  /**
   * NUR schließen (Echtgeld-Paket 02.01.2027): Ist die Position beim Ausführen
   * schon weg (der Puls war schneller), passiert nichts — statt dass aus
   * „Short eindecken" ein neuer Kauf wird. Für Aufträge mit `riskExit` gilt
   * dasselbe ohne dieses Feld.
   */
  nurSchliessen?: boolean;
  /**
   * Bruchstücke beim Kauf erlaubt, auch für Aktien/ETFs (Umkehr, 04.12.).
   * Gilt NUR für die Papier-Buchung eines Kontos ohne Broker: Beim Broker
   * entscheidet `asset.fractionable`, und ein echter Fill wird ohnehin
   * gebucht. Ohne das Flag lehnt die Buchung 0,4 Stück mit `qty_unter_1`
   * ab. Setzt nur, wer die Stückzahl selbst plant und kennt.
   */
  bruchstueckErlaubt?: boolean;
  /**
   * Ausführungszeit laut Broker (Drift-Paket 2, 08.10.) — für Trades, die der
   * Ereigniskanal nachbucht. Ohne Angabe gilt die Buchungszeit. Der Trade
   * und eine neu eröffnete Position tragen dann den echten Zeitpunkt (FIFO,
   * Haltedauer), nicht den Moment, in dem das Buch davon erfuhr.
   */
  ausgefuehrtAt?: string;
  /**
   * Überzeugungs-Faktor der Positionsgröße (Owner-Direktive 01.08.): skaliert
   * die Tranche mit messbarer Überzeugung (convictionFactor, 0,25–1,5).
   * Fehlt er, gilt exakt die bisherige Größe. Die Klumpengrenze (25 %)
   * deckelt IMMER zusätzlich — der Faktor kann sie nie aushebeln.
   */
  sizeFactor?: number;
  /**
   * Abstand vom Einstieg bis zum Stop in % — Basis des Risiko-Sizings.
   * Der Aufrufer löst ihn auf (ATR-Vielfaches vor festem Prozentwert),
   * damit die Position mit demselben Abstand DIMENSIONIERT wird, mit dem
   * sie später GESTOPPT wird.
   */
  stopDistancePct?: number;
  /** Tages-ATR % beim Einstieg — nur Messung (Position.einstiegAtrPct). */
  einstiegAtrPct?: number | null | undefined;
}

/**
 * Paper-Trade transaktional ausführen (Port von _execute_trade):
 * - buy: nie nachkaufen (Position existiert → no-op); Größe via sizeOrder()
 *   (maxPositionPct vom Cash bzw. Startkapital) oder explizite qty;
 *   Cash-Deckung nötig.
 * - sell: nur mit Position; realisiert P&L in den Trade-Record.
 */
/**
 * Wie viele Stück würde dieser Auftrag bewegen? (M13)
 *
 * VORAB gerechnet, außerhalb der Transaktion — das Order-Routing muss die
 * Menge kennen, bevor es eine Order senden kann, und ein HTTP-Aufruf hat in
 * einer Firestore-Transaktion nichts verloren (sie wird bei Konflikt
 * wiederholt).
 *
 * Bewusst als eigene, PURE Funktion und nicht als zweite Kopie der Regel:
 * Die Transaktion unten ruft dieselbe Funktion auf. Zwei Fassungen derselben
 * Mengenlogik wären zwei Gelegenheiten, eine davon zu vergessen — und die
 * Abweichung fiele erst auf, wenn Buch und Depot auseinanderlaufen.
 *
 * Schließende Aufträge übernehmen die Positionsmenge, öffnende gehen durch
 * `sizeOrder`. `req.qty` schlägt beides, weil ein Aufrufer, der die Menge
 * kennt (Handeingabe, geroutete Order), sie nicht neu ausrechnen lassen darf.
 */
export function planeMenge(
  req: TradeRequest,
  strategy: Strategy,
  kontext: { balance: number; position: Position | null; effPreis: number; fractional: boolean },
): number {
  const pos = kontext.position;
  // Schließen: Buy auf Short (Eindecken) oder Sell auf Long — beides bewegt
  // exakt die offene Menge, nie mehr.
  if (pos && ((req.side === 'buy' && pos.side === 'short') || (req.side === 'sell' && pos.side !== 'short'))) {
    return pos.qty;
  }
  if (req.qty !== undefined) return req.qty;
  return sizeOrder(
    strategy,
    kontext.balance,
    kontext.effPreis,
    kontext.fractional,
    req.margin,
    req.stopDistancePct,
    req.sizeFactor,
  );
}

/**
 * Was ein abgeschlossener Trade an die Steckbrief-Statistik meldet — oder
 * nichts (23.08.).
 *
 * Rein, damit die Regel prüfbar ist statt nur behauptet: Der Buchungspfad
 * selbst braucht Firestore, diese Entscheidung nicht.
 *
 * EINE Entscheidung, EIN Eintrag. Ein Teilschluss meldet nichts — er sammelt
 * auf `Position.teilPnl`. Erst der volle Schluss zählt, mit der Summe über
 * alle Tranchen (`filterPnl`).
 *
 * Ohne diese Trennung zählte eine Position, die in zwei Stücken zuging,
 * doppelt. `n` meinte dann Buchungen statt Entscheidungen — und dieselbe
 * Zahl trägt nicht nur den Block (`FILTER_MIN_SAMPLES`), sondern auch das
 * HEBEL-Tor (`LEV_MIN_SAMPLES` 30) und die Größen-Verstärkung
 * (`CONVICTION_MIN_SAMPLES` 15). Eine verdoppelte `n` öffnet den Hebel bei
 * der halben Evidenz; das ist die teure Richtung, nicht die konservative.
 */
export function statistikBeitrag(
  t:
    | { bucket?: string; pnl?: number; teilSchluss?: true; filterPnl?: number }
    | null
    | undefined,
): { bucket: string; pnl: number } | null {
  if (!t?.bucket || typeof t.pnl !== 'number' || !Number.isFinite(t.pnl)) return null;
  if (t.teilSchluss === true) return null;
  /* `filterPnl` ist die Summe inklusive früherer Tranchen. Fehlt sie, gab es
   * keine — dann ist der eigene P&L die ganze Wahrheit. */
  const summe = typeof t.filterPnl === 'number' && Number.isFinite(t.filterPnl) ? t.filterPnl : t.pnl;
  return { bucket: t.bucket, pnl: summe };
}

/**
 * Wie viel eine SCHLIESSENDE Buchung wirklich bewegt — und was übrig bleibt.
 *
 * `planeMenge` fordert beim Schließen immer die volle Position an; der Broker
 * muss sie aber nicht am Stück füllen. `executeTrade` reicht die tatsächlich
 * ausgeführte Menge als `req.qty` weiter (`routing.fillMenge`), und der
 * Schutz-Stop tut dasselbe mit `fillQty` — dort ausdrücklich, denn er
 * STORNIERT den Rest der Stop-Order (`schutzStop.ts`, „Teilausführung wird
 * wie eine Ausführung behandelt"). Dieser Rest füllt also garantiert nie nach.
 *
 * Wer die Position trotzdem ganz ausbucht, richtet zweierlei Schaden an:
 *
 *   1. GELD. Erlös, realisierter P&L und Gebühr laufen über Stücke, die nie
 *      den Besitzer gewechselt haben. Beim Cover kommt die volle Margin
 *      zurück statt des gefüllten Anteils.
 *   2. AUFSICHT — das Schlimmere. Die verbliebenen Stücke liegen weiter beim
 *      Broker, stehen aber in keinem Buch mehr: kein Stop, kein Trailing,
 *      kein Signal-Exit, keine Sicht für den Risikolauf. Beim Short bleibt
 *      ein offener Leerverkauf ohne Absicherung zurück. Der Abgleich stuft
 *      so etwas als „Fremdbestand" ein — die HARMLOSE Kategorie, ohne Sperre.
 *
 * Die Position zu verkleinern statt zu löschen erschwert keinen Ausstieg: Der
 * gefüllte Teil IST ausgestiegen, und der Rest kommt überhaupt erst dadurch
 * wieder unter Aufsicht, dass er im Buch steht. Beim nächsten Scan stellt
 * `pflegeSchutz` ihm einen frischen Stop.
 *
 * Ohne verwertbare Wunschmenge bleibt es beim heutigen Verhalten (ganz
 * schließen) — eine fehlende Angabe darf nie zu einem Rest führen, den
 * niemand angefordert hat. Mehr als die offene Menge wird nie gebucht.
 *
 * UND: Verkleinert wird NUR, wenn der Aufrufer zusichert, dass der Rest der
 * schließenden Order tot ist (`restStorniert`). Diese Bedingung ist der Kern
 * der ganzen Funktion, nicht ein Zusatz. Eine schließende Order bleibt bei
 * ausbleibendem Fill bewusst stehen; füllt sie später doch durch, hält der
 * Broker null Stücke, während im Buch ein Rest steht. Der nächste Puls
 * schickte darauf eine zweite Verkaufsorder — und eröffnete damit einen
 * ungewollten Leerverkauf ohne Stop, exakt die Gefahr, vor der
 * `schutzAufheben` weiter unten warnt. Die bisherige Sicherung dagegen war,
 * dass das Buch beim Schließen löscht; wer sie aufgibt, braucht Ersatz.
 *
 * Ohne die Zusicherung bleibt es deshalb beim vollen Schluss — auch dann,
 * wenn dabei zu viel gebucht wird. Eine zu große Buchung ist ein Fehler in
 * den Zahlen; eine ungedeckte Rest-Position ist ein Fehler mit Richtung.
 */
export function schlussMenge(
  posQty: number,
  gewuenscht?: number,
  restStorniert?: boolean,
): { menge: number; rest: number; ganz: boolean } {
  const voll = { menge: posQty, rest: 0, ganz: true };
  if (restStorniert !== true) return voll;
  if (gewuenscht === undefined || !Number.isFinite(gewuenscht) || gewuenscht <= 0) return voll;
  if (gewuenscht >= posQty) return voll;
  const rest = posQty - gewuenscht;
  // Float-Rauschen ist kein Restbestand: 10 − 9.999999999 hinterlässt keine
  // handelbaren Stücke, wohl aber eine Geisterposition, die jeder Abgleich
  // ab da als Drift meldet.
  if (rest <= Math.abs(posQty) * 1e-9) return voll;
  return { menge: gewuenscht, rest, ganz: false };
}

/**
 * Ein bestätigter Broker-Fill, der nicht gebucht werden konnte, darf NIEMALS
 * stumm verschwinden (Vorfall 05.08.) — an KEINER der Stellen, an denen ein
 * Fill entdeckt werden kann: dem regulären Exit über `routeOrder`, einem
 * beim Aufheben der Schutz-Order entdeckten Fill (`schutzAufheben`) oder
 * einem von der laufenden Pflege entdeckten Broker-Stop (`pflegeSchutz`).
 * Er wird festgehalten — mit allem, was zum Nachbuchen nötig ist — und ein
 * Cooldown gestempelt, damit der nächste Lauf dasselbe Signal nicht sofort
 * ein zweites Mal kauft (NVDA-Loop-Vorfall 11.08.). `bucheUnverbuchteFills`
 * holt den Fill beim nächsten Lauf nach; scheitert das dauerhaft, wird er
 * zum Fall für die Depot-Übernahme (`adoptBroker`).
 *
 * Root-Cause-Befund 25.08.: Nur der `routeOrder`-Pfad hatte dieses Netz —
 * `schutzAufheben` und `pflegeSchutz` buchen ihren Fill direkt und ließen
 * ihn bei einer scheiternden Buchung folgenlos verschwinden. Genau das
 * erzeugte „Position fehlt beim Broker": Der Broker hatte längst verkauft,
 * das Buch erfuhr nie davon. Diese Funktion ist das gemeinsame Netz für
 * alle drei Stellen.
 *
 * `restStorniert` MUSS mit ins Dokument (Red-Team-Befund 25.08.): Ohne die
 * Zusicherung schließt `schlussMenge` beim Nachbuchen über
 * `bucheUnverbuchteFills` IMMER die GANZE Position (der sichere Fallback,
 * s. `teilSchluss.test.ts`). Für einen echten Teilfill — der Normalfall bei
 * `pflegeSchutz`, die den Rest der Stop-Order selbst storniert, bevor sie
 * den gefüllten Teil meldet — wäre das eine zu GROSSE Buchung: Die Wallet
 * würde für Stücke gutgeschrieben, die nie verkauft wurden, und der real
 * beim Broker verbliebene, jetzt ungeschützte Rest würde zu einem NEUEN
 * Fremdbestand — der Fehler, den dieser Fix gerade schließt.
 */
/**
 * Lauf-Kennung eines `unbookedFills`-Vermerks (Task 18) — nur als Rückfall
 * für Vermerke von vor dem Quellen-Stempel; neue tragen `quelle` direkt.
 */
export function laufKennungAusVermerk(d: Record<string, unknown>): string | undefined {
  return typeof d['laufId'] === 'string' ? d['laufId'] : undefined;
}

export async function merkeUnbookedFill(
  uid: string,
  symbol: string,
  side: 'buy' | 'sell',
  qty: number,
  fillPreis: number | null,
  brokerOrderId: string | null,
  laufId: string,
  grund: string,
  restStorniert?: boolean,
  quelle?: string | null,
): Promise<void> {
  logger.error(`FILL NICHT GEBUCHT ${uid} ${symbol} ${side} ${qty} @ ${fillPreis} — ${grund}`);
  const db = getFirestore();
  await db
    .collection('users')
    .doc(uid)
    .collection('unbookedFills')
    .doc()
    .set({
      symbol,
      side,
      qty,
      fillPreis: fillPreis ?? null,
      brokerOrderId: brokerOrderId ?? null,
      laufId,
      grund,
      at: new Date().toISOString(),
      ...(restStorniert === true ? { restStorniert: true } : {}),
      // Einstiegsweg (Task 18) — nur eröffnende Fills tragen ihn.
      ...(quelle ? { quelle } : {}),
    })
    .catch((err: unknown) => logger.error(`unbookedFills ${uid} nicht schreibbar`, err));
  // update()+FieldPath statt set(merge) (Befund 24.08.): sonst legte ein
  // gelöschtes Konto sich als Geister-Dok. ohne accessLevel neu an, und ein
  // Objekt-Literal unter `engineCooldowns` würde die Cooldowns ANDERER
  // Symbole löschen.
  await db
    .doc(`users/${uid}`)
    .update(new FieldPath('engineCooldowns', symbol), new Date().toISOString())
    .catch((err: unknown) => logger.warn(`Cooldown nach Fill-Panne ${uid}`, err));
}

/**
 * Trade ausführen — mit Order-Routing an den Broker, wenn eins hinterlegt ist.
 *
 * ── Die eine Stelle, an der geroutet wird ─────────────────────────────────
 *
 * Der Scan ruft `executePaperTrade` an neun Stellen auf (Kauf, Short,
 * Eindecken, vier Exit-Gründe, Regelbaum, Momentum). Das Routing dort je
 * einzeln einzubauen wären neun Gelegenheiten, eine zu vergessen — genau das
 * Muster, das `entrySperre` im Scan bewusst vermeidet. Deshalb diese Hülle:
 * Sie ersetzt den direkten Aufruf, und der Broker-Kern bleibt unangetastet.
 *
 * ── Reihenfolge: erst ausführen, dann buchen ──────────────────────────────
 *
 * Die Order geht raus, der Fill wird abgewartet, und ERST der bestätigte
 * Ausführungskurs wird gebucht. Umgekehrt stünde ein Trade im Buch, den es
 * beim Broker vielleicht nie gab.
 *
 * Bleibt der Fill aus, wird NICHTS gebucht. Die Order steht dann eventuell
 * weiter beim Broker und wird beim nächsten Abgleich sichtbar — als Position,
 * die nur dort existiert. Das ist der Fall, für den der Abgleich da ist.
 *
 * ── Ohne Verbindung ändert sich gar nichts ────────────────────────────────
 *
 * Kein Broker hinterlegt ⇒ direkter Durchgriff, kein zusätzlicher Read, kein
 * verändertes Verhalten. Das ist der Normalfall: Die meisten Konten handeln
 * im eigenen Buch, und ein Papierkonto ist Opt-in.
 */
/** Schließt ein Auftrag dieser Seite die Position (pur)? */
export function schliesstPosition(side: 'buy' | 'sell', p: Pick<Position, 'side'> | null | undefined): boolean {
  return !!p && (side === 'sell' ? p.side !== 'short' : p.side === 'short');
}

/** Sollte nur schließen, aber es ist nichts (mehr) da (pur)? Dann darf nichts Neues entstehen. */
export function nurSchliessenGeplatzt(req: Pick<TradeRequest, 'nurSchliessen' | 'riskExit'>, schliesst: boolean): boolean {
  return !schliesst && (req.nurSchliessen === true || (typeof req.riskExit === 'string' && req.riskExit !== ''));
}

/** Ein Verkauf mit echtem Geld musste warten — für den Wächter: nur der Zeitpunkt, kein Konto (`meta/**` ist öffentlich). */
async function echtgeldWartet(): Promise<void> {
  await getFirestore().doc('meta/health').set({ echtgeldWartet: { at: new Date().toISOString() } }, { merge: true }).catch(() => undefined);
}

/**
 * Kein Order-Weg, obwohl die Verbindung lesbar ist: kein Broker — oder ein
 * ECHTGELD-Schlüssel, für den der Handel gerade nicht frei ist
 * (Echtgeld-Paket 02.01.2027).
 *
 * Ein Ausstieg aus einer echten Position braucht keine Live-Reife, wohl aber
 * Freigabe, Kill-Switch und Nutzer-Schalter. Fehlt davon etwas, wird er
 * VERTAGT und laut gemeldet, nie nur im Buch gebucht: Dort wäre die Position
 * weg, beim Broker läge sie ohne Führung. Hält der Broker sie gar nicht
 * (alte Papier-Position), schließt das Buch sie wie eh und je.
 */
async function echtgeldWeg(
  req: TradeRequest,
): Promise<{ art: 'buch' } | { art: 'nein'; grund: string } | { art: 'broker'; verbindung: BrokerVerbindung }> {
  const lesend = await brokerVerbindungLesend(req.uid);
  if (lesend?.mode !== 'live') return { art: 'buch' };
  const positionen = getFirestore().doc(`users/${req.uid}`).collection('positions');
  const pos = (await positionen.doc(req.symbol).get()).data() as Position | undefined;
  if (!schliesstPosition(req.side, pos)) {
    /* Einstiege übt ein unreifes Live-Konto im Buch (`liveGate`) — aber nicht
     * NEBEN echten Positionen: Buch und Depot liefen auseinander. */
    if ((await positionen.where('broker', '==', true).limit(1).get()).empty) return { art: 'buch' };
    return { art: 'nein', grund: 'broker_gesperrt' };
  }
  if (pos!.broker !== true) return { art: 'buch' };
  const verbindung = await brokerVerbindung(req.uid, undefined, { ausstieg: true });
  if (verbindung) return { art: 'broker', verbindung };
  const bestand = await alpacaBestand(lesend.mode, req.symbol, lesend.schluessel).catch(() => undefined);
  if (bestand !== undefined) {
    const befund = exitDeckung(pos!.qty, pos!.side === 'short' ? 'short' : 'long', bestand);
    if (befund === 'keiner' || befund === 'gegenseite') return { art: 'buch' };
  }
  logger.error(`executeTrade ${req.uid} ${req.symbol}: Echtgeld-Handel gesperrt — Ausstieg vertagt, nichts gebucht`);
  await echtgeldWartet();
  return { art: 'nein', grund: 'broker_gesperrt' };
}

export async function executeTrade(
  req: TradeRequest,
  strategy: Strategy,
  laufId: string,
): Promise<TradeResult> {
  let gefunden = await brokerVerbindung(req.uid);
  if (!gefunden) {
    /* Nie nur im Buch handeln, wenn der Broker bloß gerade nicht LESBAR ist
     * (Prüfbefund 02.01.2027). Bis dahin buchte jedes `null` den Auftrag
     * direkt ins Buch: Ein Lesefehler im Stop-Moment schloss die Position im
     * Buch, beim Broker lag sie weiter — ohne Stop, ohne Exit, ohne dass es
     * jemand merkte.
     *
     * Der Ausstieg ist damit nicht gesperrt, sondern VERTAGT: Die Position
     * bleibt im Buch, Puls und Scan versuchen es im nächsten Lauf wieder,
     * und ein Schutz-Stop beim Broker steht weiter. */
    if (verbindungUnlesbar(req.uid)) {
      const pos = (await getFirestore().doc(`users/${req.uid}/positions/${req.symbol}`).get()).data() as Position | undefined;
      const schliesstBestand = schliesstPosition(req.side, pos);
      // Eine reine Buch-Position schließt das Buch weiterhin selbst.
      if (!schliesstBestand || pos?.broker === true) {
        logger.warn(
          `executeTrade ${req.uid} ${req.symbol}: Broker-Verbindung nicht lesbar — `
            + (schliesstBestand ? 'Ausstieg vertagt, nichts gebucht' : 'kein Einstieg'),
        );
        return { executed: false, reason: 'broker_nicht_erreichbar' };
      }
      return executePaperTrade(req, strategy);
    }
    const weg = await echtgeldWeg(req);
    if (weg.art === 'nein') return { executed: false, reason: weg.grund };
    if (weg.art === 'buch') return executePaperTrade(req, strategy);
    gefunden = weg.verbindung;
  }
  const verbindung = gefunden;

  const db = getFirestore();
  const userRef = db.doc(`users/${req.uid}`);
  const [userSnap, posSnap] = await Promise.all([
    userRef.get(),
    userRef.collection('positions').doc(req.symbol).get(),
  ]);
  const balance = (userSnap.get('wallet.paperBalance') as number | undefined) ?? 0;
  const position = posSnap.exists ? (posSnap.data() as Position) : null;

  /* Schließt dieser Auftrag eine Position, die der Broker gar nicht kennt?
   *
   * Der gefährlichste Einzelfall dieser ganzen Schicht. Wer sein Konto
   * verbindet, hat in aller Regel schon Positionen im eigenen Buch — die
   * sind dort nie angekommen. Ein Verkaufsauftrag für so eine Position würde
   * beim Broker keinen Bestand auflösen, sondern einen LEERVERKAUF eröffnen:
   * aus einem gewollten Ausstieg würde ein ungewollter Einstieg in die
   * Gegenrichtung, mit echtem Risiko und ohne Stop.
   *
   * Deshalb: Exits werden nur geroutet, wenn die Position beim Öffnen
   * tatsächlich über den Broker entstanden ist (`Position.broker`). Alles
   * andere bleibt reine Buchführung — genau wie vor dem Verbinden. */
  const schliesst =
    position !== null &&
    ((req.side === 'buy' && position.side === 'short') ||
      (req.side === 'sell' && position.side !== 'short'));
  if (nurSchliessenGeplatzt(req, schliesst)) return { executed: false, reason: 'keine_position' };
  /* HARTER RIEGEL (M14, Red-Team 02.01.2027): Mit echtem Geld wird hier nichts
   * eröffnet — gleich, wer ruft und was dessen eigene Prüfung ergab. Die Tore
   * der Aufrufer lesen die Reife getrennt von dieser Funktion; ein einzelner
   * Lesefehler dort hieß „kein Echtgeld", und der Kauf ging echt raus. */
  if (!schliesst && verbindung.mode === 'live') {
    logger.error(`executeTrade ${req.uid} ${req.symbol}: Einstieg mit echtem Geld abgewiesen — nicht freigeschaltet`);
    return { executed: false, reason: 'broker_gesperrt' };
  }
  if (schliesst && position.broker !== true) return executePaperTrade(req, strategy);

  /* Die Kennung, unter der dieser Auftrag beim Broker ankommt.
   *
   * EINMAL abgeleitet und ab hier überall benutzt — Order, Fehlerspur und
   * Schutz-Stop. Zwei Ableitungen wären zwei Gelegenheiten, sie verschieden
   * zu machen; die Begründung steht bei `auftragsLauf`. */
  /* Eröffnende Scan-Aufträge tragen den Einstiegsweg als Suffix (-kfl/-rgb/
   * -kip, 09.10.): Ein Scan-Zeitstempel allein ist mehrdeutig, und jede
   * Nachbuchung (fillSync, bucheOffeneOrders, adoptBroker) legte solche
   * Positionen ohne Herkunft an (Red-Team 09.10., H1). Exits behalten ihre
   * positionsstabile Kennung — `auftragsLauf` ignoriert den Lauf dort. */
  const einstiegFruh = schliesst ? null : einstiegsQuelle({ quelle: req.quelle, source: req.source, bucket: req.bucket });
  const lauf = auftragsLauf(req, position, laufMitWeg(laufId, einstiegFruh), schliesst);

  /* Ein Verkauf, der weder schließt noch ein AUSDRÜCKLICHER Leerverkauf auf
   * leerem Bestand ist, darf NIE zum Broker (Short-Audit 07.08.). Vorher
   * lief er durch: Das Buch lehnte zwar ab (keine_position bzw.
   * short_nachverkauf_verboten) — aber ERST NACH dem Routing. Beim Broker
   * war da längst ein echter Leerverkauf eröffnet (bzw. ein bestehender
   * Short verdoppelt), ungebucht, ohne Stop. Erreichbar über den manuellen
   * Verkaufs-Knopf; die Ablehnung muss deshalb VOR die Order. */
  if (req.side === 'sell' && !schliesst && !(req.openShort === true && position === null)) {
    return executePaperTrade(req, strategy);
  }

  /* Doppelkauf-Sperre vor dem Routing (Prüfbefund 05.10.).
   *
   * Seit der Sockel der Broker-Konten um 09:45 in der Handelszeit kauft,
   * laufen er und der 5-Minuten-Scan gleichzeitig — und der Scan beobachtet
   * genau die Momentum-Spitze, also das Sockel-Ziel. Beide prüfen „Symbol
   * schon gehalten?" mit einem Stand von vor dem Kauf des anderen. Die
   * Buchung übernähme den zweiten Fill dann als Nachkauf: doppelte
   * Positionsgröße, und Sockel- und Scan-Besitz liefen zu einer Position
   * zusammen.
   *
   * Ein Engine-Kauf in eine BESTEHENDE Position ist deshalb nur mit
   * ausdrücklicher Aufstockung erlaubt — und nur in eine Position desselben
   * Besitzers (Sockel bleibt Sockel). Der Scan kauft nie absichtlich nach;
   * Momentum und Sockel markieren ihre Aufstockungen. Handeingaben
   * (`manual`) bleiben frei. Gelesen wird der Stand von eben (`posSnap`),
   * das Fenster schrumpft damit von Minuten auf den Bruchteil einer Sekunde. */
  if (doppelkaufGesperrt(req, position, schliesst)) {
    return { executed: false, reason: 'position_existiert' };
  }
  /* Aufstocken einer Position, die NUR im Buch steht (Red-Team 02.01.2027):
   * Der Nachkauf läge beim Broker, der alte Teil nicht — das Buch machte
   * daraus eine Broker-Position über beides, und Stop wie Verkauf gingen über
   * Stücke, die es dort nicht gibt. */
  if (!schliesst && position !== null && position.broker !== true) {
    return { executed: false, reason: 'position_nur_im_buch' };
  }

  const klasse = req.assetClass ?? classify(req.symbol);

  /* Schutz-Stop aus dem Weg räumen (Bracket Stufe 1, 06.08.).
   *
   * Alpaca RESERVIERT die Stücke für die offene Stop-Order — ohne Storno
   * würde der eigene Exit mit „insufficient qty" abgelehnt. Und wenn der
   * Storno „nicht stornierbar" meldet, hat der Stop meist schon verkauft:
   * Dann wird DESSEN Fill gebucht (als Risk-Exit zum echten Stop-Kurs)
   * statt ein zweiter Verkauf versucht, der einen ungewollten Short
   * eröffnen würde. */
  const schutz = schliesst && position.broker === true ? (position.schutz ?? null) : null;
  /* Echtgeld: VOR dem Aufheben fragen, ob der Bestand überhaupt lesbar ist.
   * Ist er es nicht, wartet der Ausstieg (s. u.) — dann soll der Stop, der
   * beim Broker wacht, auch stehen bleiben. */
  if (schutz?.orderId && verbindung.mode === 'live') {
    try {
      await alpacaBestand(verbindung.mode, req.symbol, verbindung.schluessel);
    } catch {
      await echtgeldWartet();
      logger.warn(`executeTrade ${req.uid} ${req.symbol}: Bestand im echten Depot nicht lesbar — Ausstieg vertagt, Schutz-Stop bleibt`);
      return { executed: false, reason: 'broker_nicht_erreichbar' };
    }
  }
  if (schutz?.orderId) {
    const aufhebung = await schutzAufheben(verbindung, req.uid, req.symbol, schutz).catch(
      (err: unknown) => {
        logger.warn(`schutzAufheben ${req.uid} ${req.symbol} fehlgeschlagen`, err);
        return { stand: 'frei' } as const;
      },
    );
    /* Ist der Rest der Stop-Order tot, ist die Order VERBRAUCHT — die
     * Verknüpfung an der Position muss weg (Red-Team 08.10., H1): Sonst
     * sammelte der nächste Puls dieselbe gefüllte Order wieder ein, fand
     * ihren Fill schon gebucht — und kam nie bis zum Routing des Rests. Der
     * Rest wäre dauerhaft unverkäuflich gewesen. Gelöst wird NACH der
     * gelungenen Buchung (Nachprüfung M-B): Scheitert sie, soll der nächste
     * Lauf den Fill über den Link erneut finden und die Buchung wiederholen
     * — nicht den Rest mit der ungebuchten Menge verkaufen. */
    /* Der Stop hält die Stücke noch (24.11.): JETZT nicht verkaufen. Alpaca
     * wiese den Exit ab, solange der Stop lebt — und füllte der Stop in
     * diesem Moment, träfe der Exit auf Bestand 0 und eröffnete einen
     * Leerverkauf. Kein verhinderter Ausstieg, sondern ein vertagter: Der
     * nächste Puls/Scan (oder die Nachholrunde des Umkehr-Laufs) geht
     * wieder durch `schutzAufheben` und findet den Stop dann tot oder
     * gefüllt. */
    if (aufhebung.stand === 'offen') {
      logger.warn(`executeTrade ${req.uid} ${req.symbol}: Schutz-Stop noch nicht storniert — Exit wird im nächsten Lauf wiederholt`);
      return { executed: false, reason: 'broker_schutz_storno_offen' };
    }
    if (aufhebung.stand === 'gefuellt' && await fillSchonGebucht(req.uid, aufhebung.orderId)) {
      // Schon gebucht (vom Scan oder einem früheren Puls): nichts doppelt
      // buchen — aber NICHT aufhören. Der Rest der Position geht jetzt
      // regulär ins Routing, wie jeder andere Exit.
      if (aufhebung.restStorniert === true) await schutzVerknuepfungLoesen(req.uid, req.symbol);
      logger.info(`executeTrade ${req.uid} ${req.symbol}: Stop-Fill ${aufhebung.orderId} war schon gebucht — Rest wird regulär geschlossen`);
    } else if (aufhebung.stand === 'gefuellt') {
      const aufhebungsBuchung = await executePaperTrade(
        {
          ...req,
          qty: aufhebung.fillQty,
          fillPreis: aufhebung.fillPreis,
          brokerOrderId: aufhebung.orderId,
          /* Der Stop deckt nur GANZE Stücke (Drift-Paket 08.10.): Ist sein
           * Rest verifiziert tot, bleibt der Bruchstück-Rest im Buch und
           * der nächste Scan verkauft ihn regulär — statt ihn beim Broker
           * zu vergessen. Nur bei bestätigtem Endzustand; sonst gilt der
           * sichere volle Schluss wie bisher. */
          restStorniert: aufhebung.restStorniert === true,
          /* Derselbe Fill kann über `pflegeSchutz` ODER hier entdeckt
           * werden — das Etikett muss beidesmal dasselbe sein, sonst wäre die
           * Mischung nicht aufgelöst, sondern nur verkleinert (Befund 23.08.).
           * Ein ausdrücklich mitgegebener Grund schlägt weiterhin alles: Wer
           * einen Signal-Exit fährt und dabei die Schutz-Order einsammelt,
           * hat seinen eigenen Grund. */
          riskExit:
            req.riskExit ?? (aufhebung.quelle === 'trailing' ? 'trailing_stop_broker' : 'stop_loss'),
        },
        strategy,
      ).catch((err: unknown) => ({
        executed: false as const,
        reason: `buchung_exception: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200),
      }));
      // Root-Cause-Befund 25.08.: Dieser Fill wurde beim Aufheben der
      // Schutz-Order entdeckt, nicht über routeOrder — ohne dieses Netz
      // verschwand eine scheiternde Buchung hier folgenlos, während der
      // Broker längst verkauft hatte. Siehe `merkeUnbookedFill`.
      if (!aufhebungsBuchung.executed) {
        await merkeUnbookedFill(
          req.uid,
          req.symbol,
          req.side,
          aufhebung.fillQty,
          aufhebung.fillPreis,
          aufhebung.orderId,
          lauf,
          aufhebungsBuchung.reason ?? 'unbekannt',
          aufhebung.restStorniert === true,
        );
      } else if (aufhebung.restStorniert === true && aufhebungsBuchung.trade?.teilSchluss === true) {
        // Teilschluss gebucht: Die Stop-Order ist verbraucht, der Rest lebt
        // im Buch weiter — ohne Link, damit der nächste Lauf ihn regulär
        // schließt statt die alte Order wieder einzusammeln.
        await schutzVerknuepfungLoesen(req.uid, req.symbol);
      }
      return aufhebungsBuchung;
    }
  }

  /* Eigenschaften vom Broker statt geraten (Alpaca-Sync 05.08.).
   *
   * `fractionable`: Bisher hieß „Bruchstücke erlaubt" schlicht „Klasse ist
   * Krypto" — dabei erlaubt Alpaca sie für die meisten US-Aktien. Für ein
   * kleines Konto ist das der Unterschied zwischen „kauft 0,4 Stück" und
   * „scheitert an qty_unter_1". `shortable`: Ein nicht leihbares Papier
   * wird jetzt VOR der Order abgefangen, mit klarem Grund — statt als
   * abgelehnte Order beim Broker zu enden. `null` (Symbol unbekannt,
   * Metadaten nicht erreichbar) fällt auf die bisherigen Schätzungen
   * zurück: Metadaten dürfen den Handel verbessern, nie verhindern. */
  const stand = await assetStand(verbindung, req.symbol);
  const asset = stand.art === 'bekannt' ? stand.asset : null;
  const eroeffnet = !schliesst;
  const vor = brokerVorpruefung(stand, { eroeffnet, wirdShort: req.side === 'sell' });
  if (!vor.ok) return { executed: false, reason: vor.grund };
  // Leerverkäufe verlangen bei Alpaca GANZE Stücke — fractionable gilt nur
  // für Long-Käufe und das Schließen fraktionaler Bestände (Short-Audit 07.08.).
  const fractional =
    ((asset?.fractionable ?? (klasse === 'crypto')) && !(req.side === 'sell' && !schliesst))
    || schliesstBruchstueck(schliesst, position?.qty);
  // Für die MENGE reicht der Schätzpreis: Er entscheidet über die Stückzahl,
  // nicht über den Buchwert. Der echte Kurs kommt gleich vom Broker zurück
  // und ersetzt ihn beim Buchen.
  const effSchaetzung = effectivePriceForClass(req.price, req.side, klasse);
  /* Auch die ECHTE Order rechnet mit dem gedeckelten Kapital (Red-Team
   * 20.08., Rest von Hochbefund 1): Der Deckel vom 13.08. saß nur im
   * Buchungspfad — also genau in der Spur, die ihn am wenigsten braucht.
   * Die reale Order wurde weiter am ungedeckelten Buchstand bemessen; beim
   * Anlassfall (Buch +39 311 $, Broker −45 286 $) ging sie in voller Größe
   * raus, und ein Margin-Konto füllt so etwas auf Kredit. Der Deckel wirkt
   * hier NUR aufs Einstiegs-Sizing: Schließende Mengen kommen aus der
   * Position, eine ausdrückliche req.qty bleibt unangetastet (planeMenge). */
  const deckelOrder = kapitalDeckel(
    userSnap.get('risk.abgleich'),
    balance,
    new Date().toISOString(),
  );
  let qty = ganzeStueckeWoMoeglich(planeMenge(req, strategy, {
    balance: deckelOrder,
    position,
    effPreis: effSchaetzung,
    fractional,
  }), klasse, eroeffnet);
  // Hier ist noch nichts gefüllt — die Order geht erst gleich raus.
  if (mengeZuKlein(qty, fractional, false)) return { executed: false, reason: 'qty_unter_1' };

  /* Hebel 1b (Owner 15.08., „rund um die Uhr"): Krypto-EINSTIEGE gehen als
   * Limit-Order zum Entscheidungskurs statt als Market-Order. Alpaca nimmt
   * für Maker 0,15 % statt Taker 0,25 % — bei der Klasse, deren Gebühren
   * (1.316 $) ihren Brutto-Gewinn (+691 $) auffressen, ist der Verzicht
   * auf das Spread-Überqueren der größte einzelne Kostenhebel. Füllt das
   * Limit im Wartefenster nicht, storniert K-2c die Order (kein_fill) —
   * ein verpasster Einstieg kostet nichts, ein zu teurer echtes Geld.
   * NUR Einstiege: Exits bleiben Market (das Routing erzwingt das
   * zusätzlich selbst). Gebucht wird weiterhin die Taker-Gebühr der
   * Klasse — lieber zu viel Reibung einplanen als zu wenig.
   * Ausnahme seit 27.10. (Umkehr) und 02.01. (Handkauf): ein sofort
   * ausführbarer Grenzpreis (Kurs + 0,5 %, siehe kryptoEinstiegsLimit). */
  const limitPreis =
    eroeffnet && klasse === 'crypto' ? kryptoEinstiegsLimit(req.price, req.side, einstiegFruh) : 0;

  /* Läuft von UNS schon eine schließende Order für dieses Symbol
   * (Drift-Paket 08.10., Ursache 3)? Ein Exit ohne Fill im Wartefenster
   * bleibt beim Broker bewusst stehen. Schickte dieser Lauf unter neuer
   * Kennung einen zweiten, verkauften BEIDE: Das Buch wäre geschlossen, beim
   * Broker entstünde ein Leerverkauf — ohne Buch, ohne Stop, und der
   * Abgleich stufte ihn als „harmlosen Fremdbestand" ein. Also: Die
   * laufende Order IST der Exit; sie wird abgewartet und gebucht, nie
   * verdoppelt. Scheitert die Nachfrage, geht der Exit normal raus —
   * Ausstiege werden durch keine Prüfung verhindert. */
  if (schliesst) {
    const laufend = await eigeneOffeneOrder(verbindung, req.uid, req.symbol, req.side);
    if (laufend) {
      const fill = await warteAufFill(verbindung.mode, laufend.id, verbindung.schluessel).catch(() => null);
      if (fill && fill.status === 'filled' && fill.ausfuehrungskurs > 0) {
        if (await fillSchonGebucht(req.uid, laufend.id)) return { executed: false, reason: 'fill_schon_gebucht' };
        return executePaperTrade(
          { ...req, qty: fill.qty > 0 ? fill.qty : laufend.qty, fillPreis: fill.ausfuehrungskurs, brokerOrderId: laufend.id, restStorniert: true },
          strategy,
        );
      }
      await merkeOffeneOrder(req.uid, req.symbol, req.side, { art: 'exit_offen', orderId: laufend.id, clientOrderId: laufend.clientOrderId }, {
        gebucht: 0,
        soll: laufend.qty,
        lauf,
        riskExit: req.riskExit,
      });
      logger.info(`executeTrade ${req.uid} ${req.symbol}: schließende Order ${laufend.id} läuft noch — kein zweiter Exit`);
      return { executed: false, reason: 'broker_exit_laeuft' };
    }
  }

  /* Kein zweiter Einstieg neben einer bewusst stehengelassenen Kauf-Order
   * (Red-Team 23.11., Runde 2, M1) — gleich von welchem Weg, auch von Hand:
   * Der zweite Kauf ergäbe eine Buch-Position NEBEN der arbeitenden Order
   * (Alpaca wiese dann Schutz-Stop und Exit als Wash-Trade ab), und der
   * Nachlauf buchte den Umkehr-Fill in die fremde Position. Die Sperre
   * endet von selbst: mit dem Vermerk, spätestens nach
   * `EINSTIEG_SPERRE_MAX_MS`. Exits berührt sie nie. */
  if (eroeffnet && (await stehengelassenerEinstieg(req.uid, req.symbol))) {
    logger.info(`executeTrade ${req.uid} ${req.symbol}: Einstiegs-Order arbeitet noch beim Broker — kein zweiter Einstieg`);
    return { executed: false, reason: 'einstieg_order_laeuft' };
  }

  /* Hält der Broker, was das Buch zu verkaufen anschickt? Auf Papier eine
   * MESSUNG (07.12.): nur loggen, der Ausstieg geht unverändert raus. Mit
   * ECHTEM Geld ein Riegel (02.01.2027): Ein Verkauf ohne Bestand wäre ein
   * Leerverkauf ohne Buch und ohne Stop. Dort geht höchstens die gedeckte
   * Menge raus, und ist der Bestand nicht lesbar, wartet der Ausstieg auf den
   * nächsten Lauf: Sonst genügte nach „kein Bestand" EIN Aussetzer der
   * Abfrage für einen echten Leerverkauf. */
  let gekuerzt = false;
  let gedeckt: number | null = null;
  if (schliesst && position?.broker === true) {
    try {
      const bestand = await (verbindung.mode === 'live' ? alpacaBestand : alpacaPosition)(verbindung.mode, req.symbol, verbindung.schluessel);
      const buchSeite = position.side === 'short' ? 'short' : 'long';
      const befund = exitDeckung(position.qty, buchSeite, bestand);
      if (befund !== 'ok') {
        if (verbindung.mode === 'live') gedeckt = befund === 'weniger' ? bestand!.qty : 0;
        logger.warn(
          `EXIT OHNE DECKUNG ${req.uid} ${req.symbol}: ${befund} — Buch ${position.qty} ${buchSeite} / Broker ${bestand ? `${bestand.qty} ${bestand.seite} (frei ${bestand.verfuegbar})` : 'nichts'}; Order über ${qty}`,
        );
      }
    } catch {
      // Auf Papier stört die Messung nie.
      if (verbindung.mode === 'live') gedeckt = Number.NaN;
    }
  }
  if (Number.isNaN(gedeckt)) {
    await echtgeldWartet();
    logger.warn(`executeTrade ${req.uid} ${req.symbol}: Bestand im echten Depot nicht lesbar — Ausstieg vertagt`);
    return { executed: false, reason: 'broker_nicht_erreichbar' };
  }
  if (gedeckt !== null && !(gedeckt > 0)) {
    logger.error(`executeTrade ${req.uid} ${req.symbol}: Echtgeld-Ausstieg nicht gesendet — der Broker hält diese Position nicht`);
    return { executed: false, reason: 'broker_kein_bestand' };
  }
  if (gedeckt !== null && gedeckt < qty) {
    qty = gedeckt;
    gekuerzt = true; // Der Rest bleibt im Buch sichtbar, bis der Abgleich ihn klärt.
  }

  /* Aufstockung einer Broker-Position (Red-Team 02.01.2027, M2): Solange der
   * eigene Schutz-Stop (Verkauf) im Buch steht, weist Alpaca jeden Kauf im
   * selben Symbol als Wash-Trade ab — der Nachschub des Sockels wäre an
   * seinem eigenen Sicherheitsnetz gescheitert, jeden Tag aufs Neue. Also
   * Stop aufheben, kaufen, Stop über die GESAMTE Menge neu legen. Lebt er
   * noch oder hat er gerade gefüllt, wird nicht gekauft: Den Fill bucht der
   * nächste Scan über den unveränderten Link. Scheitert der Kauf, kommt der
   * Stop sofort wieder hinein; dazwischen hält die Engine die Notbremse. */
  const stopVorKauf = eroeffnet && position !== null && position.broker === true ? position.schutz ?? null : null;
  if (stopVorKauf?.orderId) {
    const aufhebung = await schutzAufheben(verbindung, req.uid, req.symbol, stopVorKauf)
      .catch(() => ({ stand: 'offen' }) as const);
    if (aufhebung.stand !== 'frei') {
      logger.warn(`executeTrade ${req.uid} ${req.symbol}: Schutz-Stop steht dem Nachkauf im Weg (${aufhebung.stand}) — vertagt`);
      return { executed: false, reason: 'broker_schutz_storno_offen' };
    }
    /* Der Link an der Position bleibt ABSICHTLICH stehen (Red-Team Runde 2):
     * `schutzAnlegen` ersetzt ihn, sobald der neue Stop angenommen ist. Ohne
     * Link pflegt den Stop niemand mehr — und hat der Scan ihn im selben
     * Moment nachgezogen, zeigt der Link längst auf den NEUEN Stop; gelöscht
     * hielte der die Stücke fest, und kein Ausstieg käme mehr durch. */
  }
  const stopZurueck = async (): Promise<void> => {
    if (stopVorKauf?.orderId) {
      await schutzAnlegen(verbindung, req.uid, req.symbol, risikoFuer(strategy.engine, klasse, position!.core === true, position!.quelle ?? null), klasse, lauf);
    }
  };

  const routing = await routeOrder(verbindung, {
    uid: req.uid,
    symbol: req.symbol,
    side: req.side,
    qty,
    ...(limitPreis > 0 ? { limitPreis } : {}),
    // K-2c: Eine ungefüllte ERÖFFNENDE Order wird storniert, damit sie
    // nicht Minuten später füllt, während der nächste Scan erneut kauft.
    // Schließende bleiben stehen — ihr später Fill ist erwünscht und wird
    // über die positionsstabile Kennung nachgebucht.
    stornoBeiKeinFill: eroeffnet,
    // Root-Cause-Befund 24.08.: Nur bei einer schließenden Order darf eine
    // Teilausführung den verifizierten Storno-Nachlauf auslösen — sonst
    // bliebe ein Teilfill-Rest beim Broker unbeaufsichtigt liegen und
    // erzeugte „Position nur beim Broker".
    schliessend: schliesst,
    // 23.11.: Ein Market-Einstieg der Umkehr, der im Fenster gar nicht
    // gefüllt hat, bleibt stehen — der Nachlauf bucht ihn
    // (s. `umkehrEinstiegBleibtStehen`).
    ...(umkehrEinstiegBleibtStehen(eroeffnet, einstiegFruh, limitPreis > 0) ? { restStehenLassen: true } : {}),
    laufId: lauf,
  }, undefined, einstiegsWarteFenster(eroeffnet, einstiegFruh, limitPreis > 0));
  /* Ist, was nicht gefüllt wurde, verifiziert tot? Auch bei einer auf den
   * Bestand gekürzten Echtgeld-Order: Mehr war nie unterwegs — der Rest bleibt
   * als Fehlbestand im Buch stehen, statt still ausgebucht zu werden. */
  const restTot = routing.restStorniert === true || (gekuerzt && (routing.fillMenge ?? qty) >= qty - 1e-9);
  /* Offen gebliebene Order vormerken (Drift-Paket 08.10.) — in BEIDEN
   * Ausgängen: ein teilgefüllter Einstieg, dessen Rest noch arbeitet, ein
   * Einstieg mit unbekanntem Verbleib, ein Exit ohne Fill im Fenster. Der
   * nächste Scan fragt nach (`bucheOffeneOrders`). */
  if (routing.offen) {
    await merkeOffeneOrder(req.uid, req.symbol, req.side, routing.offen, {
      gebucht: routing.ausgefuehrt ? (routing.fillMenge ?? qty) : 0,
      soll: qty,
      lauf,
      quelle: schliesst ? null : einstiegsQuelle({ quelle: req.quelle, source: req.source, bucket: req.bucket }),
      // Was die Nachbuchung braucht, damit ein später Fill dieselbe Position
      // ergibt wie ein früher (Red-Team 23.11., M4/N1): den ENTSCHEIDUNGSKURS
      // (sonst misst die Reibung 0 bp Abrutschen — ausgerechnet bei den
      // verzögerten Fills) und die Statistik-Kennung samt Signal-Kontext.
      ...(schliesst ? { riskExit: req.riskExit } : {
        kurs: req.price,
        ...(req.bucket ? { bucket: req.bucket } : {}),
        ...(req.signalContext ? { signalContext: req.signalContext } : {}),
      }),
    });
  }
  if (!routing.ausgefuehrt) {
    await stopZurueck();
    return { executed: false, reason: `broker_${routing.grund ?? 'unbekannt'}` };
  }
  if (await fillSchonGebucht(req.uid, routing.brokerOrderId)) {
    await stopZurueck();
    logger.info(`executeTrade ${req.uid} ${req.symbol}: Fill ${routing.brokerOrderId} war schon gebucht`);
    return { executed: false, reason: 'fill_schon_gebucht' };
  }

  // Die AUSGEFÜHRTE Menge gilt, nicht die geplante: Bei einer Teilausführung
  // liegt weniger im Depot, und das Buch muss dem folgen — sonst rechnet die
  // Engine mit Stücken, die es nicht gibt.
  const buchung = await executePaperTrade(
    {
      ...req,
      qty: routing.fillMenge ?? qty,
      fillPreis: routing.fillPreis!,
      ...(routing.brokerOrderId ? { brokerOrderId: routing.brokerOrderId } : {}),
      // Die Zusicherung kommt AUSSCHLIESSLICH aus dem verifizierten
      // Routing-Ergebnis, nie aus `req` (das trüge sie hier nie zuverlässig
      // — kein Aufrufer von `executeTrade` setzt sie). Nur für schließende
      // Trades überhaupt relevant, `schlussMenge` greift sonst nirgends.
      ...(schliesst ? { restStorniert: restTot } : {}),
    },
    strategy,
  ).catch((err: unknown) => ({
    executed: false as const,
    reason: `buchung_exception: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200),
  }));

  /* Ein bestätigter Fill, der nicht gebucht wurde, darf NIEMALS stumm
   * verschwinden (Vorfall 05.08.). Er wird festgehalten — mit allem, was
   * zum Nachbuchen nötig ist — und laut gemeldet. Die Depot-Übernahme
   * (`adoptBroker`) räumt solche Fälle auf; dieses Dokument sorgt dafür,
   * dass es überhaupt etwas zum Aufräumen gibt und der Fall nicht erst
   * beim Abgleich als anonymer „Fremdbestand" auftaucht. */
  if (!buchung.executed) {
    await stopZurueck();
    /* Cooldown stempeln (Audit 13.08., K-2a): Ohne ihn sah der nächste
     * 5-Minuten-Scan dasselbe Kaufsignal, keine Position, keinen Cooldown —
     * und kaufte ERNEUT echt, alle fünf Minuten, solange das Signal stand.
     * Genau dieser Loop war der NVDA-Vorfall vom 11.08.; behoben wurde
     * damals nur der eine Auslöser (qty_unter_1), nicht die Fehlerklasse.
     * Der Stempel gilt für jede Buchungs-Panne, die ein bestätigter Fill
     * hinterlässt — `merkeUnbookedFill` setzt ihn mit. */
    await merkeUnbookedFill(
      req.uid,
      req.symbol,
      req.side,
      routing.fillMenge ?? qty,
      routing.fillPreis ?? null,
      routing.brokerOrderId ?? null,
      lauf,
      buchung.reason ?? 'unbekannt',
      // Dieselbe Zusicherung wie oben im Buchungsversuch — sonst schließt
      // ein späterer Nachbuchungsversuch einen echten Teilfill komplett
      // (Red-Team-Befund 25.08.).
      schliesst ? restTot : undefined,
      schliesst ? null : einstiegsQuelle({ quelle: req.quelle, source: req.source, bucket: req.bucket }),
    );
  }

  /* Schutz-Stop anlegen (Bracket Stufe 1): nur nach einem ERÖFFNENDEN,
   * GEBUCHTEN Fill. Liest die Position frisch (Nachkauf → Gesamtmenge) und
   * wirft nie — ein fehlgeschlagenes Sicherheitsnetz darf den gebuchten
   * Trade nicht rückwirkend scheitern lassen; die Engine-Stops gelten ja
   * weiter. */
  if (buchung.executed && eroeffnet) {
    await schutzAnlegen(
      verbindung,
      req.uid,
      req.symbol,
      // Sockel und Umkehr: Broker-Order auf die Notbremse, nicht auf −2 %
      // (Task 29, Task 34).
      risikoFuer(strategy.engine, klasse, req.core === true, einstiegsQuelle({ quelle: req.quelle, source: req.source, bucket: req.bucket })),
      klasse,
      lauf,
    );
  }
  return buchung;
}

/* ── Offene Orders: Nachlauf (Drift-Paket 08.10.) ───────────────────────────
 *
 * Das Buch erfuhr von einem Fill bisher nur, wenn es im Moment der Order
 * nachfragte. Alles, was DANACH füllte — ein Einstiegs-Rest im Zustand
 * pending_cancel, eine Market-Order, deren Annahme im Netzfehler unterging,
 * ein Exit ohne Fill im Wartefenster — hatte keinen Weg mehr ins Buch und
 * tauchte Tage später als „Position nur beim Broker" auf. Der Nachlauf gibt
 * diesen Orders einen Vermerk und fragt sie beim nächsten Scan nach.
 */

/** Höchstens so viele offene Orders je Konto und Lauf nachfragen. */
export const NACHLAUF_JE_LAUF = 10;
/** Nach so vielen Tagen ohne Endzustand wird ein Vermerk aufgegeben. */
export const NACHLAUF_MAX_TAGE = 3;

export interface NachlaufStand {
  /** Vermerke, die in diesem Lauf nachgefragt wurden. */
  geprueft: number;
  /** Davon Fills, die ins Buch gebucht wurden. */
  gebucht: number;
  /** Danach noch offene Vermerke. */
  offen: number;
}

/** Meldet Firestore „Dokument existiert schon" (gRPC 6 / ALREADY_EXISTS)? */
export function vermerkExistiertSchon(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 6 || code === 'already-exists' || code === 'ALREADY_EXISTS';
}

/** Vermerk anlegen — idempotent je Order (Kennung = Client-Kennung). */
export async function merkeOffeneOrder(
  uid: string,
  symbol: string,
  side: 'buy' | 'sell',
  offen: OffeneOrderVermerk,
  mengen: {
    gebucht: number; soll: number; lauf: string; quelle?: string | null;
    /** Warum geschlossen wurde — sonst stünde im Journal nur „nachgebucht". */
    riskExit?: string | undefined;
    kurs?: number; bucket?: string; signalContext?: TradeRequest['signalContext'];
  },
): Promise<void> {
  const id = offen.clientOrderId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120);
  const ref = getFirestore().collection('users').doc(uid).collection('offeneOrders').doc(id);
  /* Erst `create` — ein zweiter Lauf, der dieselbe Order wieder vorfindet,
   * darf `at` und `versuche` nicht zurücksetzen (Red-Team 08.10., M3): Sonst
   * erreichte eine laufend wiederbesuchte Order nie NACHLAUF_MAX_TAGE.
   * Existiert der Vermerk, wird nur die Broker-Kennung nachgetragen. */
  try {
    await ref.create({
      art: offen.art,
      clientOrderId: offen.clientOrderId,
      ...(offen.orderId ? { orderId: offen.orderId } : {}),
      symbol,
      side,
      gebuchteMenge: mengen.gebucht,
      sollMenge: mengen.soll,
      lauf: mengen.lauf,
      // Einstiegsweg des Auftrags (Task 18): Der Nachlauf bucht sonst eine
      // Position ohne Herkunft — und ein Scan-Zeitstempel allein ist mehrdeutig.
      ...(mengen.quelle ? { quelle: mengen.quelle } : {}),
      ...(mengen.riskExit ? { riskExit: mengen.riskExit } : {}),
      ...(offen.stehenGelassen === true ? { stehenGelassen: true } : {}),
      ...(typeof mengen.kurs === 'number' && mengen.kurs > 0 ? { kurs: mengen.kurs } : {}),
      ...(mengen.bucket ? { bucket: mengen.bucket } : {}),
      ...(mengen.signalContext ? { signalContext: mengen.signalContext } : {}),
      at: new Date().toISOString(),
      versuche: 0,
    });
  } catch (err) {
    if (vermerkExistiertSchon(err)) {
      // Nur die Broker-Kennung nachtragen — der Zähler des Nachlaufs darf von
      // einem späteren Lauf mit 0 nicht gesenkt werden (Nachprüfung 08.10.).
      await ref
        .set({ ...(offen.orderId ? { orderId: offen.orderId } : {}) }, { merge: true })
        .catch((e: unknown) => logger.warn(`offeneOrders ${uid} ${symbol}: Vermerk nicht geschrieben`, e));
    } else {
      /* Jeder ANDERE Fehler ist kein „existiert schon" (Runde 2, M4): Bisher
       * blieb dann ein Rumpf-Vermerk nur mit `orderId` zurück, den der
       * Nachlauf als ungültig löschte — die Order war verwaist. Zweiter
       * Versuch mit dem Pflichtteil allein; der Signal-Kontext ist das
       * einzige verschachtelte Feld und damit der wahrscheinlichste Grund. */
      logger.error(`offeneOrders ${uid} ${symbol}: Vermerk nicht angelegt — zweiter Versuch ohne Kontext`, err);
      await ref
        .create({
          art: offen.art,
          clientOrderId: offen.clientOrderId,
          ...(offen.orderId ? { orderId: offen.orderId } : {}),
          symbol,
          side,
          gebuchteMenge: mengen.gebucht,
          sollMenge: mengen.soll,
          lauf: mengen.lauf,
          ...(mengen.quelle ? { quelle: mengen.quelle } : {}),
      ...(mengen.riskExit ? { riskExit: mengen.riskExit } : {}),
          ...(offen.stehenGelassen === true ? { stehenGelassen: true } : {}),
          at: new Date().toISOString(),
          versuche: 0,
        })
        .catch((e: unknown) => logger.error(`offeneOrders ${uid} ${symbol}: Vermerk auch im zweiten Versuch nicht geschrieben — Order ${offen.orderId ?? offen.clientOrderId} ohne Nachlauf`, e));
    }
  }
  logger.warn(`OFFENE ORDER ${uid} ${symbol} ${side} (${offen.art}) — wird im nächsten Scan nachgefragt`);
}

/**
 * Offene Orders eines Kontos nachfragen und buchen, was inzwischen gefüllt
 * hat. Läuft je Scan VOR den Positionen, neben `bucheUnverbuchteFills`.
 *
 * Eröffnende Orders (`einstieg_rest`, `einstieg_unbekannt`): Steht die Order
 * noch, wird sie storniert (ein Einstieg darf nicht unbeaufsichtigt
 * weiterarbeiten) und einmal nachgefragt; gebucht wird die DIFFERENZ zur
 * schon gebuchten Menge als Aufstockung — nie ein zweites Mal dasselbe.
 * Ausnahme seit 23.11.: Ein bewusst stehengelassener, noch ungefüllter
 * Umkehr-Einstieg darf bis `UMKEHR_EINSTIEG_GEDULD_MS` weiterarbeiten
 * (s. `nachlaufLaesstArbeiten`). Im Endzustand bekommt die Position ihren
 * Schutz-Stop.
 * Schließende (`exit_offen`): Ein Fill wird als Exit gebucht; die Order
 * selbst bleibt stehen, solange sie lebt (der Exit ist erwünscht).
 * Ein Vermerk endet, wenn die Order im Endzustand ist oder Alpaca sie
 * nicht mehr kennt; nach NACHLAUF_MAX_TAGE wird er aufgegeben und laut
 * gemeldet — dann ist es ein Fall für die Übernahme.
 */
export async function bucheOffeneOrders(uid: string, strategy: Strategy): Promise<NachlaufStand> {
  const leer: NachlaufStand = { geprueft: 0, gebucht: 0, offen: 0 };
  const db = getFirestore();
  const userRef = db.collection('users').doc(uid);
  const snap = await userRef
    .collection('offeneOrders')
    .orderBy('at')
    .limit(NACHLAUF_JE_LAUF)
    .get()
    .catch(() => null);
  if (!snap || snap.empty) return leer;
  // Nachlauf bucht, storniert Einstiegs-Reste und sichert ab — er eröffnet nichts.
  const verbindung = await brokerVerbindung(uid, undefined, { ausstieg: true });
  if (!verbindung) return { ...leer, offen: snap.size };

  const zahl = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
  let nachgebucht = 0;
  let offen = 0;
  for (const doc of snap.docs) {
    const d = doc.data() as {
      art?: string; clientOrderId?: string; orderId?: string; symbol?: string;
      side?: 'buy' | 'sell'; gebuchteMenge?: number; sollMenge?: number; at?: string; versuche?: number; lauf?: string;
      quelle?: string; riskExit?: string;
      stehenGelassen?: boolean; kurs?: number; bucket?: string; signalContext?: TradeRequest['signalContext'];
    };
    if (!d.symbol || (d.side !== 'buy' && d.side !== 'sell') || !d.clientOrderId) {
      await doc.ref.delete().catch(() => undefined);
      continue;
    }
    const eroeffnend = d.art !== 'exit_offen';
    // Einstiegsweg fürs Nachbuchen (Task 18): aus dem Vermerk, sonst aus der
    // Lauf-Kennung (mom-/core-/man-); ein Scan-Zeitstempel bleibt offen.
    const quelleNach = eroeffnend ? (d.quelle ?? quelleAusLauf(d.clientOrderId)) : null;
    const alter = Date.now() - Date.parse(String(d.at ?? ''));
    // Ein anderer Lauf arbeitet gerade an diesem Vermerk → nicht doppelt buchen.
    if (!(await beanspruchVermerk(doc.ref))) {
      offen += 1;
      continue;
    }
    try {
      let stand = d.orderId
        ? await alpacaOrderAbfragen(verbindung.mode, d.orderId, verbindung.schluessel)
        : await alpacaOrderPerClientId(verbindung.mode, d.clientOrderId, verbindung.schluessel);
      if (stand === null) {
        // Alpaca kennt sie nicht (mehr): nichts gefüllt, nichts zu buchen.
        await doc.ref.delete().catch(() => undefined);
        continue;
      }
      // Bewusst stehengelassene, noch UNGEFÜLLTE Einstiege dürfen bis zur
      // Geduld weiterarbeiten (23.11.) — alles andere wird wie bisher sofort
      // storniert, auch sie selbst ab dem ersten gefüllten Stück.
      if (eroeffnend && !ORDER_ENDZUSTAENDE.has(stand.status) && !nachlaufLaesstArbeiten(d.stehenGelassen, alter, stand.filledQty)) {
        if (d.stehenGelassen === true) {
          logger.info(`NACHLAUF ${uid} ${d.symbol}: stehengelassener Einstieg wird storniert — gefüllt ${stand.filledQty} von ${zahl(d.sollMenge)} nach ${Math.round(alter / 1000)} s`);
        }
        await alpacaOrderStornieren(verbindung.mode, stand.id, verbindung.schluessel)
          .catch(() => 'nicht_stornierbar' as const);
        stand = (await alpacaOrderAbfragen(verbindung.mode, stand.id, verbindung.schluessel).catch(() => null)) ?? stand;
      }
      const endzustand = ORDER_ENDZUSTAENDE.has(stand.status);
      /* Was schon im Buch steht, zählt — auch wenn ein ANDERER Weg (Puls,
       * Duplicate-Pfad) den Fill gebucht hat, während der Vermerk noch bei 0
       * stand (Red-Team 08.10., M3). Der eigene Zähler ist die Untergrenze. */
      const buch = await gebuchtJeOrder(uid, stand.id);
      const gebucht = Math.max(zahl(d.gebuchteMenge), buch.menge);
      const neu = stand.filledQty - gebucht;
      // Nur der Preis DIESER Tranche (02.01.2027): Der Order-Durchschnitt
      // mittelte den schon gebuchten Teil ein zweites Mal. Zählt der eigene
      // Zähler mehr als das Buch, ist der Wert unvollständig → Durchschnitt.
      const tranche = tranchenPreis(
        { menge: 0, preis: stand.filledAvgPreis }, stand.filledQty, stand.filledAvgPreis,
        gebucht, gebucht - buch.menge < 1e-9 ? buch.wert : 0, neu,
      );
      if (neu > 1e-9 && stand.filledAvgPreis > 0) {
        const r = await executePaperTrade(
          {
            uid,
            symbol: d.symbol,
            side: d.side,
            // Entscheidungskurs aus dem Vermerk, wo es ihn gibt — sonst
            // mäße die Reibung für nachgebuchte Fills 0 bp (M4).
            price: eroeffnend && zahl(d.kurs) > 0 ? zahl(d.kurs) : tranche,
            qty: neu,
            fillPreis: tranche,
            brokerOrderId: stand.id,
            source: 'engine',
            assetClass: classify(d.symbol),
            ...(quelleNach ? { quelle: quelleNach } : {}),
            ...(eroeffnend && d.bucket ? { bucket: d.bucket } : {}),
            ...(eroeffnend && d.signalContext ? { signalContext: d.signalContext } : {}),
            // Task 31: Ein nachgebuchter SOCKEL-Fill bleibt Sockel — ohne
            // Kennung gehörte die Position dem Scan (Signal-Exit, Stops), und
            // die Doppelkauf-Sperre wiese den Rest einer core-Position ab.
            ...(eroeffnend && quelleNach === 'sockel' ? { core: true } : {}),
            ...(eroeffnend
              ? { aufstockung: true, ...(d.side === 'sell' ? { openShort: true } : {}) }
              : { restStorniert: endzustand, riskExit: d.riskExit ?? 'exit_nachlauf' }),
            // Rest einer schon teilgebuchten schließenden Order (24.12.) — wie in fillSync.
            ...(!eroeffnend && gebucht > 0 ? { restStorniert: true, restNach: gebucht } : {}),
          },
          strategy,
        ).catch((err: unknown) => ({
          executed: false as const,
          reason: `buchung_exception: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200),
        }));
        if (r.executed) {
          nachgebucht += 1;
          logger.warn(`NACHLAUF ${uid} ${d.symbol}: ${neu} Stück (${d.art}) nachgebucht @ ${stand.filledAvgPreis}`);
          await doc.ref.set({ gebuchteMenge: gebucht + neu, orderId: stand.id }, { merge: true })
            .catch(() => undefined);
        } else {
          /* Scheitert die Buchung der DIFFERENZ, bleibt der Vermerk stehen
           * und der nächste Scan versucht es erneut (Red-Team 08.10., M1).
           * NICHT in `unbookedFills`: Dessen Dedupe nach Order-Kennung fände
           * den ersten Teilfill derselben Order und löschte den Eintrag ohne
           * Buchung — die Differenz wäre still verschwunden. Nach
           * NACHLAUF_MAX_TAGE wird laut aufgegeben (unten). */
          if (alter > NACHLAUF_MAX_TAGE * 86_400_000) {
            logger.error(`offeneOrders ${uid} ${d.symbol}: ${neu} Stück seit ${NACHLAUF_MAX_TAGE} Tagen nicht buchbar (${r.reason ?? 'unbekannt'}) — aufgegeben, Fall für die Übernahme`);
            await doc.ref.delete().catch(() => undefined);
            continue;
          }
          logger.error(`NACHLAUF ${uid} ${d.symbol}: ${neu} Stück NICHT gebucht — ${r.reason ?? 'unbekannt'} (Vermerk bleibt)`);
          offen += 1;
          await doc.ref.set({ versuche: zahl(d.versuche) + 1, letzterVersuch: new Date().toISOString(), letzterGrund: (r.reason ?? 'unbekannt').slice(0, 200), orderId: stand.id }, { merge: true })
            .catch(() => undefined);
          continue;
        }
      }
      if (endzustand) {
        /* Schutz-Stop für die fertige Position (Red-Team 23.11., H1): Bisher
         * legte ihn NUR `executeTrade` nach einem Fill im Fenster an. Eine
         * per Nachlauf gebuchte Position lag ohne Netz beim Broker — der Scan
         * führt Umkehr-Positionen nicht, der Puls legt Stops nur für den
         * Sockel an. `schutzAnlegen` liest die Position frisch, ersetzt einen
         * älteren Stop durch einen über die Gesamtmenge und wirft nie. Erst
         * im Endzustand: Vorher wiese Alpaca den Stop als Wash-Trade ab.
         * NUR für stehengelassene Einstiege (Runde 2, N1): Bei allen anderen
         * Vermerken hat `executeTrade` den Stop schon gelegt — ihn hier zu
         * ersetzen, brächte nur das Risiko, dass das Neuanlegen scheitert. */
        if (d.stehenGelassen === true && nachlaufSchutzFaellig(eroeffnend, endzustand, stand.filledQty)) {
          const klasse = classify(d.symbol);
          await schutzAnlegen(
            verbindung,
            uid,
            d.symbol,
            // GEKLEMMT (Runde 2, N1): Der Scan reicht hier die rohe Strategie.
            // Mit `stopLossPct: 0` plante `schutzAnlegen` sonst „kein Stop".
            risikoFuer(clampStrategyRisk(strategy).engine, klasse, quelleNach === 'sockel', quelleNach),
            klasse,
            `nachlauf-${new Date().toISOString().slice(0, 16)}Z`,
          );
        }
        await doc.ref.delete().catch(() => undefined);
      } else if (alter > NACHLAUF_MAX_TAGE * 86_400_000) {
        logger.error(`offeneOrders ${uid} ${d.symbol}: Order ${stand.id} seit ${NACHLAUF_MAX_TAGE} Tagen ohne Endzustand — aufgegeben, Fall für die Übernahme`);
        await doc.ref.delete().catch(() => undefined);
      } else {
        offen += 1;
        await doc.ref.set({ versuche: zahl(d.versuche) + 1, letzterVersuch: new Date().toISOString(), orderId: stand.id }, { merge: true })
          .catch(() => undefined);
      }
    } catch (err) {
      offen += 1;
      logger.warn(`offeneOrders ${uid} ${d.symbol}: Nachfrage fehlgeschlagen`, err);
    }
  }
  return { geprueft: snap.size, gebucht: nachgebucht, offen };
}

/**
 * Unverbuchte Fills nachbuchen (Audit 13.08., K-2b).
 *
 * `unbookedFills` war bis heute ein Friedhof mit Beschriftung: Der Fill
 * wurde festgehalten „mit allem, was zum Nachbuchen nötig ist" — aber
 * niemand hat je nachgebucht. Die Position lag real beim Broker (gekauft,
 * bezahlt, ohne Stop), im Buch fehlte sie, und der Abgleich stufte sie als
 * harmlosen Fremdbestand ein. Heilung nur von Hand über die Übernahme.
 *
 * Diese Funktion läuft je Konto zu Beginn des Scans: Sie nimmt die
 * ältesten Einträge, prüft gegen die Trade-Historie, ob die Order-Kennung
 * nicht doch schon gebucht wurde (Doppelbuchung wäre schlimmer als eine
 * späte), bucht den Fill über den normalen Buchungspfad und löscht den
 * Eintrag erst NACH erfolgreicher Buchung. Ein Eintrag ohne verwertbaren
 * Fill (kein Preis, keine Menge) bleibt liegen — er ist ein Fall für die
 * Übernahme, nicht für eine geratene Buchung.
 *
 * Bewusst gedeckelt (3 je Lauf): Der Normalzustand ist eine LEERE Liste;
 * die Schleife darf den Scan nie messbar verlängern.
 *
 * ── Kopf-Blockade (Owner-Fund 21.08.: „5 Trades nicht registriert") ──────
 *
 * Bis dahin nahm die Abfrage schlicht `orderBy('at').limit(3)` — die
 * ÄLTESTEN drei. Ein Eintrag ohne verwertbaren Fill blieb liegen, eine
 * scheiternde Buchung ebenfalls. Beim nächsten Lauf griff dieselbe Abfrage
 * dieselben drei. Steckten die ältesten drei fest, kamen Eintrag vier und
 * fünf NIE an die Reihe — die Heilung lief, buchte aber für immer nichts,
 * und niemand sah es, weil nur der Erfolgsfall geloggt wurde.
 *
 * Deshalb jetzt: Ein Fehlversuch zählt hoch (`versuche`). Wer die Grenze
 * reisst, gilt als Fall für die Übernahme und wird beim Auswählen
 * übersprungen — er blockiert nichts mehr, verschwindet aber auch nicht
 * still. Gelesen wird ein FENSTER der ältesten Einträge, damit die Auswahl
 * ohne zweites Sortierfeld (und damit ohne zusammengesetzten Index)
 * auskommt.
 */
/** Ab so vielen Fehlversuchen gilt ein Eintrag als Fall für die Übernahme. */
export const NACHBUCHUNG_TOT_AB = 5;
/** So viele der ältesten Einträge werden je Lauf betrachtet (Auswahl in JS). */
const NACHBUCHUNG_FENSTER = 25;

export interface NachbuchungsStand {
  /** Erfolgreich nachgebuchte Fills in diesem Lauf. */
  gebucht: number;
  /** Einträge, die danach noch offen sind (inkl. der festhängenden). */
  offen: number;
  /** Davon festhängend: `versuche >= NACHBUCHUNG_TOT_AB` — Fall für Übernahme. */
  steckt: number;
}

export async function bucheUnverbuchteFills(
  uid: string,
  strategy: Strategy,
  limit = 3,
): Promise<NachbuchungsStand> {
  const leer: NachbuchungsStand = { gebucht: 0, offen: 0, steckt: 0 };
  const db = getFirestore();
  const userRef = db.collection('users').doc(uid);
  const fenster = await userRef
    .collection('unbookedFills')
    .orderBy('at')
    .limit(NACHBUCHUNG_FENSTER)
    .get()
    .catch(() => null);
  if (!fenster || fenster.empty) return leer;

  const versucheVon = (d: FirebaseFirestore.QueryDocumentSnapshot): number => {
    const v = d.get('versuche') as unknown;
    return typeof v === 'number' && Number.isFinite(v) ? v : 0;
  };
  /**
   * Ohne Preis oder Menge ist nichts zu buchen — und das steht im Eintrag,
   * nicht erst im Ergebnis. Solche Einträge dürfen deshalb GAR KEINEN Platz
   * verbrauchen: Sie fünfmal „scheitern" zu lassen, hielte gesunde Fills
   * fünf Läufe lang auf. In der Emulator-Probe war genau das der
   * Unterschied zwischen Lauf 1 und Lauf 6.
   */
  const unbrauchbar = (d: FirebaseFirestore.QueryDocumentSnapshot): boolean => {
    const zahl = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    return (
      typeof d.get('symbol') !== 'string'
      || (d.get('side') !== 'buy' && d.get('side') !== 'sell')
      || !(zahl(d.get('qty')) > 0)
      || !(zahl(d.get('fillPreis')) > 0)
    );
  };
  const aufgegeben = (d: FirebaseFirestore.QueryDocumentSnapshot): boolean =>
    versucheVon(d) >= NACHBUCHUNG_TOT_AB || unbrauchbar(d);

  const steckt = fenster.docs.filter(aufgegeben).length;
  // Nur die noch Buchbaren, und davon höchstens `limit` je Lauf.
  const dran = fenster.docs.filter((d) => !aufgegeben(d)).slice(0, limit);

  /* Einen unbrauchbaren Eintrag EINMAL als aufgegeben festschreiben, damit
   * der Grund im Dokument steht und nicht nur in einer Logzeile von
   * vorgestern. Danach wird er nie wieder angefasst. */
  for (const doc of fenster.docs) {
    if (unbrauchbar(doc) && versucheVon(doc) < NACHBUCHUNG_TOT_AB) {
      logger.warn(`unbookedFills ${uid}/${doc.id}: kein verwertbarer Fill — Fall für die Übernahme`);
      await doc.ref
        .set(
          {
            versuche: NACHBUCHUNG_TOT_AB,
            letzterVersuch: new Date().toISOString(),
            letzterGrund: 'kein_verwertbarer_fill',
          },
          { merge: true },
        )
        .catch(() => undefined);
    }
  }

  /** Fehlversuch festhalten — nur so verlässt ein toter Eintrag je den Kopf. */
  const merkeFehlversuch = async (
    doc: FirebaseFirestore.QueryDocumentSnapshot,
    grund: string,
  ): Promise<void> => {
    await doc.ref
      .set(
        {
          versuche: versucheVon(doc) + 1,
          letzterVersuch: new Date().toISOString(),
          letzterGrund: grund.slice(0, 200),
        },
        { merge: true },
      )
      .catch(() => undefined);
  };

  let gebucht = 0;
  for (const doc of dran) {
    const d = doc.data() as {
      symbol?: string;
      side?: 'buy' | 'sell';
      qty?: number;
      fillPreis?: number | null;
      brokerOrderId?: string | null;
      restStorniert?: boolean;
      quelle?: string;
    };
    // Einstiegsweg fürs Nachbuchen (Task 18) — s. bucheOffeneOrders.
    const quelleNach = d.quelle ?? quelleAusLauf(laufKennungAusVermerk(doc.data()));
    /* `dran` enthält keine unbrauchbaren Einträge mehr — die sind oben
     * aussortiert. Der Guard bleibt trotzdem stehen: Er trägt die
     * Nicht-Null-Zusicherungen für den TypeScript-Pfad darunter. */
    if (!d.symbol || !d.side || !(d.qty! > 0) || !(d.fillPreis! > 0)) continue;
    if (d.brokerOrderId) {
      const schon = await userRef
        .collection('trades')
        .where('brokerOrderId', '==', d.brokerOrderId)
        .limit(1)
        .get()
        .catch(() => null);
      if (schon && !schon.empty) {
        await doc.ref.delete().catch(() => undefined);
        continue;
      }
    }
    const r = await executePaperTrade(
      {
        uid,
        symbol: d.symbol,
        side: d.side,
        price: d.fillPreis!,
        qty: d.qty!,
        fillPreis: d.fillPreis!,
        ...(d.brokerOrderId ? { brokerOrderId: d.brokerOrderId } : {}),
        source: 'engine',
        assetClass: classify(d.symbol),
        ...(quelleNach ? { quelle: quelleNach } : {}),
        // Task 31: Sockel-Kauf bleibt Sockel (s. bucheOffeneOrders).
        ...(quelleNach === 'sockel' && d.side === 'buy' ? { core: true } : {}),
        // Red-Team-Befund 25.08.: Ohne diese Zusicherung schließt
        // `schlussMenge` beim Nachbuchen IMMER die GANZE Position — bei
        // einem echten Teilfill (der Normalfall aus `pflegeSchutz`) eine
        // zu große Buchung samt falscher Wallet-Gutschrift, und der real
        // beim Broker verbliebene Rest würde zu neuem Fremdbestand.
        ...(d.restStorniert === true ? { restStorniert: true } : {}),
      },
      strategy,
    ).catch((err: unknown) => ({
      executed: false as const,
      reason: `nachbuchung_exception: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200),
    }));
    if (r.executed) {
      await doc.ref.delete().catch(() => undefined);
      gebucht += 1;
      logger.info(`unbookedFills ${uid}: ${d.side} ${d.qty} ${d.symbol} @ ${d.fillPreis} nachgebucht`);
    } else {
      logger.warn(`unbookedFills ${uid}/${doc.id}: Nachbuchung scheitert weiter — ${r.reason ?? '?'}`);
      await merkeFehlversuch(doc, r.reason ?? 'unbekannt');
    }
  }
  // `offen` zählt das gelesene Fenster minus das, was dieser Lauf gebucht hat.
  // Bei mehr als `NACHBUCHUNG_FENSTER` Einträgen ist es eine Untergrenze —
  // die genaue Zahl ist dann ohnehin nicht die interessante Nachricht.
  return { gebucht, offen: Math.max(0, fenster.size - gebucht), steckt };
}

/**
 * Darf der Rest einer schließenden Order trotz schon gebuchter Tranche ins
 * Buch (pur)? Nur, wenn das Buch genau den Stand hat, auf dem der Aufrufer
 * die Differenz gerechnet hat, und die Position dieselbe ist: offen, in der
 * Richtung, die diese Order schließt, und eröffnet VOR der ersten Tranche.
 * Eine später neu eröffnete Position gehört nicht zu dieser Order.
 *
 * Und die Position muss noch genau die Menge haben, die die letzte Tranche
 * hinterlassen hat (`restMenge`; Red-Team 24.12.): Übernimmt der Nutzer
 * dazwischen das Depot, steckt der Rest-Verkauf schon in Menge und Bargeld —
 * ihn dann noch zu buchen, zählte ihn doppelt. Jede andere Änderung
 * (Nachkauf, Teilverkauf) macht die Differenz ebenso unsicher.
 */
export function restBuchbar(
  restNach: number | undefined,
  side: 'buy' | 'sell',
  tranchen: ReadonlyArray<{ qty: unknown; executedAt: unknown; restMenge: unknown }>,
  pos: Pick<Position, 'side' | 'openedAt' | 'qty'> | null,
): boolean {
  if (restNach === undefined || !(restNach > 0) || pos === null || tranchen.length === 0) return false;
  if ((pos.side === 'short') !== (side === 'buy')) return false;
  const gebucht = tranchen.reduce((a, t) => a + (typeof t.qty === 'number' ? t.qty : Number.NaN), 0);
  if (!(Math.abs(gebucht - restNach) <= 1e-6)) return false;
  // Fehlt `restMenge`, hatte die Tranche ganz geschlossen → NaN → nie buchbar.
  const uebrig = Math.min(...tranchen.map((t) => (typeof t.restMenge === 'number' ? t.restMenge : Number.NaN)));
  if (!(Math.abs(uebrig - pos.qty) <= 1e-6)) return false;
  const eroeffnet = Date.parse(pos.openedAt);
  return tranchen.every((t) => eroeffnet <= Date.parse(String(t.executedAt)));
}

export async function executePaperTrade(req: TradeRequest, strategy: Strategy): Promise<TradeResult> {
  const db = getFirestore();
  const userRef = db.doc(`users/${req.uid}`);
  const posRef = userRef.collection('positions').doc(req.symbol);
  const tradeRef = userRef.collection('trades').doc();

  if (!(req.price > 0) || !Number.isFinite(req.price)) {
    return { executed: false, reason: 'kein_preis' };
  }

  /* EZB-Kurs VOR der Transaktion holen (M12b).
   *
   * Zwei Gründe, warum er nicht hineingehört: Eine Firestore-Transaktion
   * wird bei Konflikt WIEDERHOLT — ein HTTP-Aufruf darin liefe mehrfach.
   * Und sie soll kurz sein; ein fremder Server mit acht Sekunden Timeout
   * ist das Gegenteil davon.
   *
   * Schlägt der Abruf fehl, bleiben die Felder leer und der Trade läuft
   * trotzdem: Ein nicht erreichbarer Kursserver darf keinen Handel
   * verhindern — aber auch keine erfundene Zahl in eine Steuererklärung
   * schreiben. Der Bericht zählt solche Vorgänge als `fxLuecken`.
   */
  const fx = await fxFelder(new Date().toISOString(), currencyForSymbol(req.symbol));
  // Einstiegsweg (Task 18) — pur aus dem Request, VOR der Transaktion; nur
  // eine neu eröffnete (oder bisher ungestempelte) Position trägt ihn.
  const einstieg = einstiegsQuelle({ quelle: req.quelle, source: req.source, bucket: req.bucket });

  return db.runTransaction(async (tx) => {
    const [userSnap, posSnap] = await Promise.all([tx.get(userRef), tx.get(posRef)]);
    if (!userSnap.exists) return { executed: false, reason: 'kein_profil' };
    /* Doppelbuchungs-Sperre INNERHALB der Transaktion (Red-Team 08.10., N1):
     * Puls und Scan können dieselbe gefüllte Stop-Order gleichzeitig
     * entdecken; ihre Prüfungen davor sind zwei getrennte Schritte. Hier
     * sieht die zweite Transaktion die erste. Eine Order wird genau einmal
     * gebucht — außer der Aufrufer bucht ausdrücklich eine DIFFERENZ
     * (`aufstockung`, Nachlauf teilgefüllter Einstiege). */
    if (req.brokerOrderId && req.restNach !== undefined) {
      /* Rest einer schließenden Order (24.12.): Hier sperrt nicht „gibt es
       * schon einen Trade", sondern „stimmt der gebuchte Stand noch". */
      const tranchen = await tx.get(userRef.collection('trades').where('brokerOrderId', '==', req.brokerOrderId));
      const roh = tranchen.docs.map((d) => ({ qty: d.get('qty') as unknown, executedAt: d.get('executedAt') as unknown, restMenge: d.get('restMenge') as unknown }));
      const pos = posSnap.exists ? (posSnap.data() as Position) : null;
      if (!restBuchbar(req.restNach, req.side, roh, pos)) return { executed: false, reason: 'fill_schon_gebucht' };
    } else if (req.brokerOrderId && req.aufstockung !== true) {
      const schon = await tx.get(
        userRef.collection('trades').where('brokerOrderId', '==', req.brokerOrderId).limit(1),
      );
      if (!schon.empty) return { executed: false, reason: 'fill_schon_gebucht' };
    }
    if (!(req.fillPreis !== undefined && req.fillPreis > 0)) {
      // Ein bestätigter Fill wird immer gebucht; alles andere darf nur schließen, was noch da ist.
      const p = posSnap.exists ? (posSnap.data() as Position) : null;
      if (nurSchliessenGeplatzt(req, schliesstPosition(req.side, p))) return { executed: false, reason: 'keine_position' };
    }
    const balance = (userSnap.get('wallet.paperBalance') as number | undefined) ?? 0;
    const now = typeof req.ausgefuehrtAt === 'string' && Number.isFinite(Date.parse(req.ausgefuehrtAt))
      ? new Date(Date.parse(req.ausgefuehrtAt)).toISOString()
      : new Date().toISOString();
    /* Einstiege rechnen mit dem GEDECKELTEN Kapital (siehe kapitalDeckel):
     * min(Buch, Broker) aus dem letzten Konto-Abgleich. Die Wallet-Buchungen
     * weiter unten bleiben beim echten Buchstand — der Deckel entscheidet,
     * OB und WIE GROSS gekauft wird, nicht, was gebucht wird. */
    const deckung = kapitalDeckel(userSnap.get('risk.abgleich'), balance, now);

    /* Realismus (User-Wunsch 25.07.): Ausführung zum EFFEKTIVEN Preis —
     * Kommission + Slippage wie im Backtest; rawPrice bleibt im Record.
     *
     * KLASSENECHT seit 04.08. Vorher rechnete das Buch für JEDE Anlageklasse
     * denselben Pauschalsatz von 0,105 % je Seite, während das Kosten-Tor beim
     * EINSTIEG (scanMarket) längst klassenecht rechnete. Krypto kostet real
     * 0,25 % je Seite — es wurde also 2,4-fach zu billig verbucht, und zwar
     * ausgerechnet in der Klasse, die rund um die Uhr handelt und deshalb am
     * häufigsten im Buch steht. Aus diesen P&Ls lernen Trade-Filter, A/B-Duell
     * und Auto-Tuner: die Verzerrung ließ Krypto-Steckbriefe zu spät blocken
     * und Aktien-Steckbriefe zu früh. */
    const klasse = req.assetClass ?? classify(req.symbol);
    const gebuehr = feePartsForClass(klasse);

    /* Echter Fill schlägt Schätzung (M13).
     *
     * Liegt ein bestätigter Ausführungskurs vom Broker vor, wird ER gebucht —
     * mit Kommission, aber OHNE den geschätzten Slippage-Aufschlag: Die
     * Slippage ist im Fill bereits enthalten (sie ist der Abstand zwischen
     * `req.price` und dem gemeldeten Kurs). Ein zweiter Aufschlag wäre eine
     * Doppelbuchung, die genau die Kante verfälscht, die wir messen wollen. */
    const echterFill = req.fillPreis !== undefined && req.fillPreis > 0;
    const eff = echterFill
      ? Math.round(effectivePriceFromFill(req.fillPreis!, req.side, klasse) * 10_000) / 10_000
      : Math.round(effectivePriceForClass(req.price, req.side, klasse) * 10_000) / 10_000;

    /* Herkunftsangaben, die an JEDEN Trade gehören (04.08.).
     *
     * Nicht aus Steuergründen — es ist Papiergeld —, sondern weil sie später
     * nicht mehr rekonstruierbar sind: Eine Katalog-Änderung verschiebt die
     * Anlageklasse rückwirkend, und sobald eine Gebühren-Konstante angefasst
     * wird, ist die Aufteilung Kommission/Slippage historisch verloren. */
    const herkunft = {
      assetClass: klasse,
      currency: currencyForSymbol(req.symbol),
      commissionRate: gebuehr.commission,
      // Bei echtem Fill ist die Slippage REAL geflossen und steckt im Kurs;
      // sie hier nochmal als Satz zu führen würde sie doppelt ausweisen.
      slippageRate: echterFill ? 0 : gebuehr.slippage,
      feeRate: echterFill ? gebuehr.commission : gebuehr.commission + gebuehr.slippage,
      /** Woher der Ausführungskurs stammt — 'broker' heißt: bestätigt, nicht geschätzt. */
      preisQuelle: echterFill ? 'broker' : 'modell',
      ...(echterFill ? { brokerFillPrice: req.fillPreis! } : {}),
      ...(req.brokerOrderId ? { brokerOrderId: req.brokerOrderId } : {}),
      // Eingefrorener EZB-Kurs (M12b) — nie nachträglich neu holen, sonst
      // wandern historische Gewinne. Fehlt er, fehlt er ehrlich.
      ...fx,
    };
    /**
     * Ausführungskosten dieses Trades in Kontowährung.
     *
     * Basis ist der Kurs, auf den die Gebühr real anfällt: bei bestätigtem
     * Fill der Fill-Kurs, sonst der gesehene Kurs. `herkunft.feeRate` trägt
     * die passende Rate (mit oder ohne Slippage-Anteil) bereits.
     */
    const gebuehrenBasis = echterFill ? req.fillPreis! : req.price;
    const kosten = (menge: number): number =>
      Math.round(menge * gebuehrenBasis * herkunft.feeRate * 100) / 100;

    if (req.side === 'buy') {
      // Buy auf eine SHORT-Position = Eindecken (Cover): Margin + P&L zurück.
      // P&L eines Shorts = (Einstand − Rückkaufkurs) × Stück — verdient,
      // wenn der Kurs seit dem Leerverkauf GEFALLEN ist.
      if (posSnap.exists && (posSnap.data() as Position).side === 'short') {
        const pos = posSnap.data() as Position;
        const { menge: qty, rest, ganz } = schlussMenge(pos.qty, req.qty, req.restStorniert);
        const pnl = (pos.avgEntry - eff) * qty;
        const margin = qty * pos.avgEntry;
        const trade: Trade & {
          pnl: number;
          riskExit?: string;
          cover: boolean;
          teilSchluss?: true;
        } = {
          symbol: req.symbol,
          side: 'buy',
          qty,
          ...(ganz ? {} : { teilSchluss: true as const }),
          price: eff,
          executedAt: now,
          source: req.source,
          paper: true,
          pnl: Math.round(pnl * 100) / 100,
          cover: true,
          ...(req.riskExit ? { riskExit: req.riskExit } : {}),
          ...(pos.bucket ? { bucket: pos.bucket } : {}),
          ...(pos.quelle ? { quelle: pos.quelle } : {}),
        };
        // Teilschluss sammelt, voller Schluss meldet — wie im sell-Zweig.
        const teilBisher =
          typeof pos.teilPnl === 'number' && Number.isFinite(pos.teilPnl) ? pos.teilPnl : 0;
        if (ganz) tx.delete(posRef);
        else tx.update(posRef, { qty: rest, teilPnl: roundCents(teilBisher + pnl) });
        tx.set(tradeRef, {
          ...trade,
          at: Timestamp.now(),
          rawPrice: req.price,
          ...herkunft,
          fee: kosten(qty),
          ...(ganz ? {} : { restMenge: rest }),
          ...anschaffung(pos, now),
        });
        tx.update(userRef, { 'wallet.paperBalance': roundCents(balance + margin + pnl), 'wallet.updatedAt': now });
        return {
          executed: true,
          trade: {
            ...trade,
            id: tradeRef.id,
            ...(ganz ? { filterPnl: roundCents(teilBisher + pnl) } : {}),
          },
        };
      }
      if (posSnap.exists) {
        /* Nachkauf bleibt VERBOTEN — außer (a) die Stücke liegen bereits im
         * Depot (Vorfall 05.08.): Ein bestätigter Fill ist ein Fait
         * accompli — wer ihn ablehnt, macht die Order nicht ungeschehen,
         * er macht nur das Buch zum Lügner. Oder (b) der Kauf ist eine
         * AUSDRÜCKLICHE Aufstockung des wöchentlichen Rebalancings
         * (Sockel-Nachschub #345; Red-Team-Befund 20.08.: ohne dieses Flag
         * scheiterte jeder Nachschub-Kauf ohne Broker-Verbindung still an
         * genau dieser Zeile — der Schatten führte aus, die echten Konten
         * nicht). Der 05.08.-Schutz gegen Wiederholungskäufe bleibt: Der
         * Scan setzt das Flag nie, der Handkauf nur nach Bestätigung. */
        if (!echterFill && req.aufstockung !== true) {
          return { executed: false, reason: 'position_existiert' };
        }
        const pos = posSnap.data() as Position;
        if (pos.side === 'short') return { executed: false, reason: 'position_existiert' };
        const qty = req.qty ?? 0;
        if (!(qty > 0)) return { executed: false, reason: 'qty_unter_1' };
        const cost = qty * eff;
        /* Aufstockung ohne echten Fill zahlt strikt aus dem CASH — der
         * Nachschub ist aus der Equity dimensioniert und darf nie still
         * einen Kredit eröffnen. Ein echter Fill wird dagegen IMMER
         * gebucht (das Geld ist beim Broker geflossen); geht er unter
         * null, steht der Fehlbetrag als `borrowed` am Trade — dieselbe
         * Forensik wie beim Neueinstieg (Red-Team-Befund 2, 20.08.). */
        if (!echterFill && cost > deckung) {
          return { executed: false, reason: 'zu_wenig_cash' };
        }
        const borrowed = roundCents(Math.max(0, cost - Math.max(0, balance)));
        // Auf 9 Stellen: 0,1 + 0,2 ETH gingen sonst als 0.30000000000000004 an den Broker.
        const nQty = Math.round((pos.qty + qty) * 1e9) / 1e9;
        const nAvg = Math.round(((pos.qty * pos.avgEntry + qty * eff) / nQty) * 10_000) / 10_000;
        // Sockel (Task 29, Owner 16.10.): nur die Notbremse auf den neuen
        // Mischkurs, KEIN Ziel — sonst schriebe der Nachschub die alten
        // 2/4-%-Marken wieder hinein.
        const sockel = pos.core === true;
        const risk = risikoFuer(strategy.engine, req.assetClass ?? classify(req.symbol), sockel, pos.quelle ?? null);
        tx.set(posRef, {
          ...pos,
          qty: nQty,
          avgEntry: nAvg,
          stopLoss: risk.stopLossPct > 0 ? nAvg * (1 - risk.stopLossPct / 100) : (pos.stopLoss ?? null),
          takeProfit: sockel
            ? null
            : risk.takeProfitPct > 0 ? nAvg * (1 + risk.takeProfitPct / 100) : (pos.takeProfit ?? null),
          highWater: Math.max(pos.highWater ?? nAvg, eff),
          // `broker: true` sagt „liegt real beim Broker" — das darf nur ein
          // echter Fill behaupten; die Paper-Aufstockung erbt den Stand der
          // Position aus `...pos`.
          ...(echterFill ? { broker: true } : {}),
          ...(req.brokerOrderId ? { brokerOrderId: req.brokerOrderId } : {}),
          // Nur eine UNGESTEMPELTE Position bekommt den Weg der Aufstockung
          // (Task 18) — der erste Einstieg behält sonst sein Etikett.
          ...(!pos.quelle && einstieg ? { quelle: einstieg } : {}),
        });
        const trade: Trade & { nachkauf: boolean } = {
          symbol: req.symbol,
          side: 'buy',
          qty,
          price: eff,
          executedAt: now,
          source: req.source,
          paper: true,
          nachkauf: true,
        };
        tx.set(tradeRef, {
          ...trade,
          at: Timestamp.now(),
          rawPrice: req.price,
          ...herkunft,
          fee: kosten(qty),
          ...(borrowed > 0 ? { borrowed } : {}),
        });
        tx.update(userRef, { 'wallet.paperBalance': roundCents(balance - cost), 'wallet.updatedAt': now });
        return { executed: true, trade: { ...trade, id: tradeRef.id } };
      }
      const cls = req.assetClass ?? classify(req.symbol);
      const fractional = cls === 'crypto' || req.bruchstueckErlaubt === true;
      const qty = req.qty ?? sizeOrder(strategy, deckung, eff, fractional, req.margin, req.stopDistancePct, req.sizeFactor);
      if (mengeZuKlein(qty, fractional, echterFill)) {
        return { executed: false, reason: 'qty_unter_1' };
      }
      const cost = qty * eff;
      // Ohne Hebel prüft der Cash, mit Hebel die Kaufkraft. Der Cash darf
      // dabei NEGATIV werden — das ist der geliehene Betrag, auf den
      // accrueMarginInterest täglich Zinsen bucht.
      //
      // Bei ECHTEM Fill entfallen beide Prüfungen (05.08.): Das Geld ist
      // beim Broker bereits geflossen; die Buchung abzulehnen ließe den
      // Kauf real bestehen und nur das Buch dahinter zurückfallen. Der
      // Fehlbetrag läuft als `borrowed` — sichtbar, nicht wegdefiniert.
      if (!echterFill) {
        if (req.margin) {
          if (cost > req.margin.buyingPower + 1e-9) return { executed: false, reason: 'zu_wenig_kaufkraft' };
        } else if (cost > deckung) {
          return { executed: false, reason: 'zu_wenig_cash' };
        }
      }
      const borrowed = roundCents(Math.max(0, cost - Math.max(0, balance)));

      // Level klassen-aufgelöst festschreiben (MA6): Krypto bekommt weitere
      // Stops als ein Index. Der Aufrufer reicht die Klasse durch; ohne
      // Angabe gelten die globalen Werte. Sockel-Käufe (Task 29): nur die
      // Notbremse, kein Ziel.
      const risk = risikoFuer(strategy.engine, req.assetClass ?? null, req.core === true, einstieg);
      const position: Position = {
        symbol: req.symbol,
        qty,
        avgEntry: eff,
        stopLoss: risk.stopLossPct > 0 ? eff * (1 - risk.stopLossPct / 100) : null,
        takeProfit: risk.takeProfitPct > 0 ? eff * (1 + risk.takeProfitPct / 100) : null,
        openedAt: now,
        highWater: eff, // Startpunkt des nachziehenden Stops
        ...(req.bucket ? { bucket: req.bucket } : {}),
        ...(req.core ? { core: true } : {}),
        ...(einstieg ? { quelle: einstieg } : {}),
        ...atrStempel(req.einstiegAtrPct),
        // Beim Broker wirklich vorhanden? Entscheidet spaeter ueber Routing
        // des Exits und ueber den Abgleich (siehe Position.broker).
        ...(req.brokerOrderId ? { broker: true, brokerOrderId: req.brokerOrderId } : {}),
      };
      const trade: Trade = {
        symbol: req.symbol,
        side: 'buy',
        qty,
        price: eff,
        executedAt: now,
        source: req.source,
        paper: true,
      };
      tx.set(posRef, position);
      // `borrowed` steht am Trade, damit im Nachhinein nachvollziehbar ist,
      // welcher Einstieg auf Kredit lief — im Kontostand allein ist das
      // später nicht mehr auseinanderzuhalten.
      tx.set(tradeRef, {
        ...trade,
        at: Timestamp.now(),
        rawPrice: req.price,
        ...herkunft,
        fee: kosten(qty),
        ...(borrowed > 0 ? { borrowed } : {}),
      });
      // Auf Cent runden (Audit 26.07.): Ohne das sammelt der Float-Rest jedes
      // Trades im Kontostand an — nach vielen Zyklen driftet er sichtbar.
      tx.update(userRef, { 'wallet.paperBalance': roundCents(balance - cost), 'wallet.updatedAt': now });
      return { executed: true, trade: { ...trade, id: tradeRef.id } };
    }

    // sell
    if (!posSnap.exists) {
      // Leerverkauf (Opt-in via openShort): Verkaufs-Signal ohne Position
      // eröffnet einen Short. Buchhaltung als 100-%-Margin: Der Cash sinkt
      // um qty×eff (Sicherheitsleistung) — so bläht der Leerverkaufs-Erlös
      // weder den Cash noch das Cash-Sizing auf, und beim Eindecken kommt
      // Margin + P&L zurück. Level gespiegelt: Stop ÜBER dem Einstand
      // (steigender Kurs = Verlust), Take darunter, lowWater fürs Trailing.
      if (!req.openShort) return { executed: false, reason: 'keine_position' };
      const cls = req.assetClass ?? classify(req.symbol);
      const fractional = cls === 'crypto';
      const qty = req.qty ?? sizeOrder(strategy, deckung, eff, fractional, req.margin, req.stopDistancePct, req.sizeFactor);
      if (mengeZuKlein(qty, fractional, echterFill)) {
        return { executed: false, reason: 'qty_unter_1' };
      }
      const margin = qty * eff;
      // Gleiche Deckungsprüfung wie beim Kauf: Der Short bindet Sicherheit,
      // und ob die aus Cash oder aus Kaufkraft kommt, entscheidet der Hebel.
      // Ein ECHTER Fill wird immer gebucht (Red-Team 08.10., M2) — der
      // Broker hält den Short längst; das Buch darf ihn nicht verweigern.
      if (!echterFill) {
        if (req.margin) {
          if (margin > req.margin.buyingPower + 1e-9) return { executed: false, reason: 'zu_wenig_kaufkraft' };
        } else if (margin > deckung) {
          return { executed: false, reason: 'zu_wenig_cash' };
        }
      }
      const risk = resolveRisk(strategy.engine, cls);
      const position: Position = {
        symbol: req.symbol,
        qty,
        avgEntry: eff,
        side: 'short',
        stopLoss: risk.stopLossPct > 0 ? eff * (1 + risk.stopLossPct / 100) : null,
        takeProfit: risk.takeProfitPct > 0 ? eff * (1 - risk.takeProfitPct / 100) : null,
        openedAt: now,
        lowWater: eff, // Startpunkt des Short-Trailings
        ...(req.bucket ? { bucket: req.bucket } : {}),
        ...(einstieg ? { quelle: einstieg } : {}),
        ...atrStempel(req.einstiegAtrPct),
        ...(req.brokerOrderId ? { broker: true, brokerOrderId: req.brokerOrderId } : {}),
      };
      const trade: Trade & { short: boolean } = {
        symbol: req.symbol,
        side: 'sell',
        qty,
        price: eff,
        executedAt: now,
        source: req.source,
        paper: true,
        short: true,
      };
      tx.set(posRef, position);
      tx.set(tradeRef, { ...trade, at: Timestamp.now(), rawPrice: req.price, ...herkunft, fee: kosten(qty) });
      tx.update(userRef, { 'wallet.paperBalance': roundCents(balance - margin), 'wallet.updatedAt': now });
      return { executed: true, trade: { ...trade, id: tradeRef.id } };
    }
    const pos = posSnap.data() as Position;
    if (pos.side === 'short') {
      /* Ein ECHTER Fill, der einen bestehenden Short vergrößert (Rest einer
       * teilgefüllten Leerverkaufs-Order, Nachlauf; Red-Team 08.10., M2),
       * MUSS gebucht werden — der Broker hält ihn längst. Das Verbot bleibt
       * für alles andere: Die Engine stockt Shorts nie absichtlich auf. */
      if (!(req.aufstockung === true && echterFill && req.qty !== undefined && req.qty > 0)) {
        return { executed: false, reason: 'short_nachverkauf_verboten' };
      }
      const qty = req.qty;
      const margin = qty * eff;
      // Auf 9 Stellen: 0,1 + 0,2 ETH gingen sonst als 0.30000000000000004 an den Broker.
        const nQty = Math.round((pos.qty + qty) * 1e9) / 1e9;
      const nAvg = Math.round(((pos.qty * pos.avgEntry + qty * eff) / nQty) * 10_000) / 10_000;
      const risk = resolveRisk(strategy.engine, req.assetClass ?? classify(req.symbol));
      tx.set(posRef, {
        ...pos,
        qty: nQty,
        avgEntry: nAvg,
        stopLoss: risk.stopLossPct > 0 ? nAvg * (1 + risk.stopLossPct / 100) : (pos.stopLoss ?? null),
        takeProfit: risk.takeProfitPct > 0 ? nAvg * (1 - risk.takeProfitPct / 100) : (pos.takeProfit ?? null),
        lowWater: Math.min(pos.lowWater ?? nAvg, eff),
        broker: true,
        ...(req.brokerOrderId ? { brokerOrderId: req.brokerOrderId } : {}),
        // wie im Long-Zweig: nur eine UNGESTEMPELTE Position (Task 18)
        ...(!pos.quelle && einstieg ? { quelle: einstieg } : {}),
      });
      const trade: Trade & { short: boolean; nachkauf: boolean } = {
        symbol: req.symbol,
        side: 'sell',
        qty,
        price: eff,
        executedAt: now,
        source: req.source,
        paper: true,
        short: true,
        nachkauf: true,
      };
      tx.set(tradeRef, { ...trade, at: Timestamp.now(), rawPrice: req.price, ...herkunft, fee: kosten(qty) });
      tx.update(userRef, { 'wallet.paperBalance': roundCents(balance - margin), 'wallet.updatedAt': now });
      return { executed: true, trade: { ...trade, id: tradeRef.id } };
    }
    const { menge: qty, rest, ganz } = schlussMenge(pos.qty, req.qty, req.restStorniert);
    const proceeds = qty * eff;
    const pnl = (eff - pos.avgEntry) * qty;
    const trade: Trade & { pnl: number; riskExit?: string; teilSchluss?: true } = {
      symbol: req.symbol,
      side: 'sell',
      qty,
      ...(ganz ? {} : { teilSchluss: true as const }),
      price: eff,
      executedAt: now,
      source: req.source,
      paper: true,
      pnl: Math.round(pnl * 100) / 100,
      ...(req.riskExit ? { riskExit: req.riskExit } : {}),
      ...(pos.bucket ? { bucket: pos.bucket } : {}),
      ...(pos.quelle ? { quelle: pos.quelle } : {}),
    };
    /* Teilschluss sammelt, voller Schluss meldet (23.08.).
     *
     * Sonst zählte EINE Entscheidung zweimal in die Steckbrief-Statistik —
     * einmal hier, einmal beim Schluss des Restes. Siehe `Position.teilPnl`. */
    const teilBisher = typeof pos.teilPnl === 'number' && Number.isFinite(pos.teilPnl) ? pos.teilPnl : 0;
    if (ganz) tx.delete(posRef);
    else tx.update(posRef, { qty: rest, teilPnl: roundCents(teilBisher + pnl) });
    tx.set(tradeRef, {
      ...trade,
      at: Timestamp.now(),
      rawPrice: req.price,
      ...herkunft,
      fee: kosten(qty),
      ...(ganz ? {} : { restMenge: rest }),
      ...anschaffung(pos, now),
    });
    tx.update(userRef, { 'wallet.paperBalance': roundCents(balance + proceeds), 'wallet.updatedAt': now });
    /* `filterPnl` steht NUR am Rückgabewert, nicht im Trade-Dokument: Es ist
     * die Summe über alle Tranchen dieser Position und gehört nicht an einen
     * einzelnen Trade, der nur seine eigene Tranche verantwortet. */
    return {
      executed: true,
      trade: { ...trade, id: tradeRef.id, ...(ganz ? { filterPnl: roundCents(teilBisher + pnl) } : {}) },
    };
  }).then(async (result) => {
    // Lernstatistik NACH der Geld-Transaktion (Trade-Filter 31.07.): Ein
    // geschlossener Trade mit Steckbrief zählt in meta/tradeFilter. Bewusst
    // getrennt und fehlertolerant — eine Statistik, deren Ausfall einen
    // Verkauf verhindert, wäre die falsche Prioritätenordnung.
    const t = result.trade as
      | (Trade & {
          id: string;
          pnl?: number;
          bucket?: string;
          riskExit?: string;
          nachkauf?: boolean;
          teilSchluss?: true;
          filterPnl?: number;
        })
      | undefined;
    /* EINE Entscheidung, EIN Eintrag (23.08.).
     *
     * Ein Teilschluss meldet nichts — er sammelt auf `Position.teilPnl`. Erst
     * der volle Schluss zählt, und zwar mit der Summe über alle Tranchen.
     * Ohne diese Trennung zählte eine Position, die in zwei Stücken zuging,
     * doppelt: `n` meinte Buchungen statt Entscheidungen, und weil die
     * Hälften nicht unabhängig sind, sank `pnlSqSum` — der t-Wert wuchs
     * betragsmäßig, ein Steckbrief hätte also früher geblockt, als die
     * Datenlage hergibt. */
    const beitrag = result.executed ? statistikBeitrag(t) : null;
    if (beitrag) {
      await recordFilterStat(beitrag.bucket, beitrag.pnl).catch(() => undefined);
    }
    /* Journal-Autoanlage (M12) — gleiche Prioritätenordnung wie die
     * Statistik darüber: nach der Geld-Transaktion, fehlertolerant, nie
     * handelsblockierend. Doc-ID = Trade-ID, damit Journal und Historie
     * ohne Suchlauf zueinanderfinden. Der Server legt die FAKTEN an; die
     * Review-Felder (notes/tags/mistakes/review) ergänzt später der User —
     * die Rules lassen ihn AUSSCHLIESSLICH diese vier Felder ändern. */
    if (result.executed && t) {
      await userRef
        .collection('journal')
        .doc(t.id)
        .set({
          at: t.executedAt,
          symbol: t.symbol,
          side: t.side,
          qty: t.qty,
          price: t.price,
          source: t.source,
          assetClass: req.assetClass ?? classify(req.symbol),
          // Ein Trade mit realisiertem P&L ist ein Ausstieg — auch der Cover.
          art: typeof t.pnl === 'number' ? 'exit' : 'entry',
          ...(typeof t.pnl === 'number' ? { pnl: t.pnl } : {}),
          ...(t.riskExit ? { riskExit: t.riskExit } : {}),
          // Einstiege tragen den Steckbrief nur am Request (er wandert in die
          // Position), Ausstiege am Trade — beides landet hier.
          ...(t.bucket ?? req.bucket ? { bucket: t.bucket ?? req.bucket } : {}),
          ...(t.nachkauf ? { nachkauf: true } : {}),
          ...(req.signalContext ? { signalContext: req.signalContext } : {}),
        })
        .catch((err: unknown) => logger.warn(`journal ${req.uid} ${t.id} nicht schreibbar`, err));
    }
    return result;
  });
}

/**
 * Ein geschlossener Trade → globale Steckbrief-Statistik (meta/tradeFilter).
 *
 * GLOBAL statt je User (Owner-Direktive 28.07.: „das Tool soll sich als
 * Gesamtes verbessern"): Aggregat-Zähler ohne Konto-Bezug, dafür füllen
 * sich die Steckbriefe über alle Konten in Tagen statt Wochen. FieldPath-
 * Segmente, weil die Schlüssel '|' und '+' enthalten — als String-Pfad
 * würde Firestore daran scheitern (gleiche Falle wie bei den Kombi-Keys).
 */
async function recordFilterStat(bucket: string, pnl: number): Promise<void> {
  const ref = getFirestore().doc('meta/tradeFilter');
  await ref.set({}, { merge: true });
  await ref.update(
    new FieldPath('updatedAt'),
    new Date().toISOString(),
    new FieldPath('buckets', bucket, 'n'),
    FieldValue.increment(1),
    new FieldPath('buckets', bucket, 'wins'),
    FieldValue.increment(pnl > 0 ? 1 : 0),
    new FieldPath('buckets', bucket, 'pnlSum'),
    FieldValue.increment(Math.round(pnl * 100) / 100),
    new FieldPath('buckets', bucket, 'pnlSqSum'),
    FieldValue.increment(Math.round(pnl * pnl * 100) / 100),
  );
}

/**
 * Stop-Loss/Take-Profit einer offenen Position prüfen (Port von _check_risk).
 * Liefert den Exit-Grund oder null.
 *
 * Engine-Audit 26.07. (MA1) — zwei Härtungen gegenüber dem Port:
 *  1. Die beim Kauf gespeicherten LEVEL der Position haben Vorrang vor den
 *     heutigen Prozenten. Sonst verschiebt eine Settings-Änderung rückwirkend
 *     die Stops aller offenen Positionen, während die UI die alten Level zeigt.
 *  2. Prozentwert ≤ 0 heißt „diese Seite ist AUS" (wie `null` beim Level) —
 *     vorher feuerte takeProfitPct = 0 wegen `change >= 0` bei jedem
 *     Nicht-Verlust sofort, stopLossPct = 0 analog bei jedem Minus.
 */
export interface RiskExitContext {
  /** Effektive Risiko-Parameter (klassen-aufgelöst, MA6). */
  risk: RiskConfig;
  /** ATR in Prozent des Kurses — für volatilitätsadaptive Stops. */
  atrPct?: number | null | undefined;
  /** Bezugszeitpunkt (Testbarkeit); Default: jetzt. */
  now?: Date;
}

export function riskExitReason(
  pos: Position,
  price: number,
  strategyOrCtx: Strategy | RiskExitContext,
): string | null {
  if (!(pos.avgEntry > 0) || !(price > 0)) return null;

  // Aufruf mit Strategy (Altpfad) oder mit aufgelöstem Kontext (MA6)
  const ctx: RiskExitContext =
    'engine' in strategyOrCtx
      ? { risk: resolveRisk(strategyOrCtx.engine, null) }
      : strategyOrCtx;
  const r = ctx.risk;
  const now = ctx.now ?? new Date();

  const level = (v: number | null | undefined): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  const pct = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  // Schwellen mit Toleranz vergleichen: `92/100 - 1` ergibt in Gleitkomma
  // -0.07999999999999996 und verfehlt einen 8-%-Stop damit knapp. Wer 8 %
  // einstellt, will bei exakt 8 % raus — nicht bei 8,0000001 %.
  const atMost = (v: number, limit: number): boolean => v <= limit + Math.abs(limit) * 1e-9 + 1e-12;
  const atLeast = (v: number, limit: number): boolean => v >= limit - Math.abs(limit) * 1e-9 - 1e-12;

  // ATR-Stops haben Vorrang vor festen Prozenten: Ein 2-%-Stop ist bei BTC
  // Rauschen, bei einem Index ein echtes Signal. atrPct kommt aus den Bars.
  const atrOk = typeof ctx.atrPct === 'number' && Number.isFinite(ctx.atrPct) && ctx.atrPct > 0;
  const stopPct = atrOk && pct(r.atrStopMult) > 0 ? pct(r.atrStopMult) * (ctx.atrPct as number) : pct(r.stopLossPct);
  const takePct = atrOk && pct(r.atrTakeMult) > 0 ? pct(r.atrTakeMult) * (ctx.atrPct as number) : pct(r.takeProfitPct);
  const trailPct = pct(r.trailingStopPct);

  if (pos.side === 'short') {
    // SHORT-Spiegelung (Owner 26.07.): Verlust bei STEIGENDEM Kurs.
    // 1) Trailing über lowWater — sichert Gewinne, sobald der Kurs unter
    //    dem Einstand war; Exit, wenn er vom Tief wieder hochläuft.
    if (trailPct > 0) {
      const trough = level(pos.lowWater);
      if (trough !== null && trough < pos.avgEntry && atLeast(price, trough * (1 + trailPct / 100))) {
        return 'trailing_stop';
      }
    }
    // 2) Stop ÜBER dem Einstand: Level vor Prozent
    const sLevel = level(pos.stopLoss);
    if (sLevel !== null) {
      if (atLeast(price, sLevel)) return 'stop_loss';
    } else if (stopPct > 0 && atLeast(price / pos.avgEntry - 1, stopPct / 100)) {
      return 'stop_loss';
    }
    // 2b) KI-Stop (06.10.): ZUSÄTZLICHE Marke, nach dem regulären Stop
    //     geprüft — feuern beide, gehört der Ausstieg dem regulären Stop.
    const kiShort = level(pos.kiStop?.level);
    if (kiShort !== null && atLeast(price, kiShort)) return 'ki_stop';
    // 3) Take UNTER dem Einstand: Level vor Prozent
    const tLevel = level(pos.takeProfit);
    if (tLevel !== null) {
      if (atMost(price, tLevel)) return 'take_profit';
    } else if (takePct > 0 && atMost(price / pos.avgEntry - 1, -takePct / 100)) {
      return 'take_profit';
    }
  } else {
    // 1) Nachziehender Stop — SICHERT GEWINNE, ersetzt aber nicht den festen
    // Stop. Er greift deshalb erst, wenn die Position im Plus war (Höchstkurs
    // über dem Einstand); solange sie nie im Gewinn stand, ist allein der
    // feste bzw. ATR-Stop zuständig. Ohne diese Trennung würde ein enger
    // Trailing-Wert ein bewusst weit gesetztes Stop-Level überstimmen.
    if (trailPct > 0) {
      const peak = level(pos.highWater) ?? 0;
      if (peak > pos.avgEntry && atMost(price, peak * (1 - trailPct / 100))) return 'trailing_stop';
    }

    // 2) Fester Stop: gespeichertes Level schlägt den Prozentwert
    const stopLevel = level(pos.stopLoss);
    if (stopLevel !== null) {
      if (atMost(price, stopLevel)) return 'stop_loss';
    } else if (stopPct > 0 && atMost(price / pos.avgEntry - 1, -stopPct / 100)) {
      return 'stop_loss';
    }
    // 2b) KI-Stop (06.10.): ZUSÄTZLICHE Marke, kein Ersatz für Level 2 —
    //     sonst könnte er einen engeren Prozent-Stop lockern (s. KiStop).
    const kiLevel = level(pos.kiStop?.level);
    if (kiLevel !== null && atMost(price, kiLevel)) return 'ki_stop';

    // 3) Take-Profit: ebenso Level vor Prozent
    const takeLevel = level(pos.takeProfit);
    if (takeLevel !== null) {
      if (atLeast(price, takeLevel)) return 'take_profit';
    } else if (takePct > 0 && atLeast(price / pos.avgEntry - 1, takePct / 100)) {
      return 'take_profit';
    }
  }

  // 4) Zeitgrenze: eine ewig seitwärts laufende Position bindet Kapital
  const maxDays = pct(r.maxHoldDays);
  if (maxDays > 0) {
    const opened = Date.parse(pos.openedAt);
    if (Number.isFinite(opened) && now.getTime() - opened >= maxDays * 86_400_000) return 'max_hold';
  }

  return null;
}

/**
 * Höchstzahl Tage, die eine einzelne Abrechnung nachholt.
 *
 * Ohne Deckel würde ein Konto, dessen letzte Abrechnung Monate zurückliegt
 * (neues Feld, pausierter Scheduler, Wiederherstellung), auf einen Schlag mit
 * einem Jahreszins belastet. Der Fehler ginge dann zu Lasten des Users, und
 * zwar für ein Versäumnis auf unserer Seite.
 */
const MAX_INTEREST_CATCHUP_DAYS = 7;

/**
 * Margin-Zinsen für einen Tag buchen — der dritte Teil, ohne den Hebel eine
 * Schönfärberei wäre (margin.ts, Modul-Kopf).
 *
 * Idempotent über `wallet.marginInterestDate`: Ein zweiter Lauf am selben Tag
 * bucht nichts. Läuft transaktional, weil der Scan parallel Trades schreibt —
 * lesen und schreiben dürfen hier nicht auseinanderfallen.
 *
 * Verzinst wird der NEGATIVE Cash, nicht der Positionswert: Geliehen ist
 * genau der Betrag, den das Konto über sein Bargeld hinaus ausgegeben hat.
 * Ein Konto mit positivem Cash zahlt nichts, auch wenn Hebel erlaubt ist.
 */
export async function accrueMarginInterest(
  uid: string,
  day: string,
  annualRate = DEFAULT_MARGIN_RATE,
): Promise<number> {
  const db = getFirestore();
  const userRef = db.doc(`users/${uid}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    if (!snap.exists) return 0;
    const balance = snap.get('wallet.paperBalance') as number | undefined;
    if (typeof balance !== 'number' || !Number.isFinite(balance)) return 0;
    const last = snap.get('wallet.marginInterestDate') as string | undefined;
    if (last === day) return 0; // heute schon abgerechnet

    const borrowed = Math.max(0, -balance);
    // Auch ohne Schuld das Datum fortschreiben: Sonst sammelt ein Konto, das
    // lange bar geführt wurde, eine riesige Lücke an und zahlt beim ersten
    // Kredit rückwirkend für Tage ohne Kredit.
    let days = 1;
    if (last && /^\d{4}-\d{2}-\d{2}$/.test(last)) {
      const diff = Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${last}T00:00:00Z`)) / 86_400_000);
      if (Number.isFinite(diff) && diff > 0) days = Math.min(MAX_INTEREST_CATCHUP_DAYS, diff);
      else days = 0; // Datum in der Zukunft/kaputt ⇒ nichts buchen
    }
    const zins = days > 0 ? marginInterest(borrowed, days, annualRate) : 0;
    tx.set(
      userRef,
      {
        wallet: {
          marginInterestDate: day,
          ...(zins > 0
            ? {
                paperBalance: roundCents(balance - zins),
                marginInterestTotal: FieldValue.increment(zins),
                updatedAt: new Date().toISOString(),
              }
            : {}),
        },
      },
      { merge: true },
    );
    return zins;
  });
}

/** Tages-Quota (admin/quotas/{uid}) transaktional erhöhen; false = Limit erreicht. */
export async function consumeQuota(uid: string, kind: string, dailyLimit: number): Promise<boolean> {
  const db = getFirestore();
  const day = new Date().toISOString().slice(0, 10);
  const ref = db.doc(`admin/quotas-${uid}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const key = `${kind}_${day}`;
    const used = (snap.get(key) as number | undefined) ?? 0;
    if (used >= dailyLimit) return false;
    tx.set(ref, { [key]: FieldValue.increment(1) }, { merge: true });
    return true;
  });
}
