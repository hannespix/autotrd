/**
 * KURZFRIST-UMKEHR (RSI-2) — Tagesläufe der aktiven Engine (Task 34,
 * Owner-Entscheidung 20.10.: „Alle auf RSI-2", Krypto inklusive).
 *
 * Drei Läufe, damit jede Klasse dieselbe Zeitlogik hat wie die Rückrechnung
 * (Signal am Schluss t, Kauf zur Eröffnung t+1, erste Ausstiegsprüfung am
 * Schluss t+1):
 *
 *  - ABENDLAUF 16:45 ET (Mo–Fr), Aktien/ETFs: Tageskerzen holen, Signale
 *    auf den ABGESCHLOSSENEN Kerzen rechnen, je Konto einen Plan schreiben
 *    (`users/{uid}/meta/umkehrPlan`). Kein Handel. Beim ersten Lauf stellt
 *    er die Paper-Konten auf den neuen Modus um (Owner-Entscheidung).
 *  - MORGENLAUF 09:35 ET (Mo–Fr): den Plan zur Eröffnung ausführen — erst
 *    Verkäufe, dann Käufe in die freien Plätze. Nur bei offener Börse, jeder
 *    Plan genau EINMAL.
 *  - KRYPTOLAUF 00:10 UTC (täglich): Die Krypto-Tageskerze ist ein UTC-Tag.
 *    Direkt nach ihrem Schluss rechnen und sofort handeln — Krypto handelt
 *    rund um die Uhr. Ein Abend-/Morgen-Paar wie bei Aktien läge 1,5 Tage
 *    neben der Rückrechnung und am Wochenende gar nicht (Red-Team H1).
 *
 * Was NICHT hier passiert: die Notbremse (−15 %, Krypto −25 %) prüft der
 * Minuten-Puls (`umkehrRisk`), Fill-Nachbuchungen macht der 5-Minuten-Scan
 * weiter — er eröffnet für diese Wallets nur nichts mehr.
 *
 * Die Regel selbst ist pur in shared/src/umkehr.ts und dort gegen die
 * Python-Rückrechnung gepinnt (Parität Tag für Tag).
 */
import { getFirestore } from 'firebase-admin/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { logger } from 'firebase-functions/v2';
import {
  abgeschlosseneKerzen,
  bucketKey,
  SOCKEL_SYMBOL,
  classify,
  clusterHasRoom,
  handelstageSeit,
  isStrategy,
  klemmeGewicht,
  positionValue,
  tradableSymbols,
  umkehrAusstieg,
  umkehrAuswahl,
  umkehrBesitz,
  umkehrNotbremseLevel,
  umkehrRisk,
  umkehrEinstieg,
  umkehrParameterFuer,
  umkehrPositionsWert,
  type Position,
  type Strategy,
  type UmkehrAusstiegGrund,
  sockelNotbremseLevel,
  sockelRisk,
} from '../../../shared/src/index.js';
import { UMKEHR_KRYPTO_LIMIT_PUFFER, executeTrade, kapitalDeckel, resolveBrokerMode } from '../core/broker.js';
import { kontoTore, symbolSperreAusVermerk } from '../core/kontoTore.js';
import { assetStand, brokerVerbindung, verbindungUnlesbar } from '../core/orderRouting.js';
import { nurAusstiege } from '../core/liveGate.js';
import { mitStempel } from '../core/laufStempel.js';
import { heileSchutz } from '../core/schutzStop.js';
import { mayTrade } from '../core/access.js';
import { clampStrategyRisk, corePct } from '../core/rulesTrading.js';
import { getMarketSnapshot, getSparkBatch, mitGrenze, type DailyBar } from '../core/marketData.js';
import { ohneSplitKurse } from '../core/splitKurse.js';
import { boersenOffen } from '../core/marktUhr.js';

/** Klassen, die die Umkehr handelt — die handelbaren Katalog-Klassen. */
export const UMKEHR_KLASSEN = ['etf_regions', 'etf_sectors', 'etf_thematic', 'rates_bonds', 'stocks_us', 'crypto'] as const;

/**
 * Bewusst NICHT gehandelt (Red-Team M5): Geldmarkt-/Kurzläufer-Anleihen
 * (BIL, SHY) und breite Anleihe-Körbe (AGG, LQD, TIP) schwanken so wenig,
 * dass ihr RSI-2 bei Kleinstbewegungen auf nahe 0 fällt — sie gewännen die
 * Rangliste „tiefster RSI zuerst" und belegten Plätze mit fast null
 * Erwartung, aber voller Gebühr. Rohstoff-Futures-ETFs (USO, UNG) tragen
 * Roll-Verluste, die keine Tageskerze zeigt. Keiner davon war in der
 * Rückrechnung.
 */
export const UMKEHR_AUSGESCHLOSSEN: ReadonlySet<string> = new Set(['BIL', 'SHY', 'AGG', 'LQD', 'TIP', 'USO', 'UNG']);

/** Ab diesem Alter gilt ein Plan als zu alt (lange Feiertage + Wochenende). */
export const PLAN_MAX_ALTER_TAGE = 4;

/** Bargeld-Puffer: Ein Kauf nutzt höchstens diesen Anteil des freien Bargelds (Kursabweichung bis zum Fill). */
export const BARGELD_ANTEIL = 0.98;

const istKrypto = (s: string): boolean => classify(s) === 'crypto';

export function umkehrUniversum(teil: 'alle' | 'krypto' | 'boerse' = 'alle'): string[] {
  const alle = [...new Set(UMKEHR_KLASSEN.flatMap((k) => tradableSymbols(k)))].filter((s) => !UMKEHR_AUSGESCHLOSSEN.has(s));
  const t = teil === 'krypto' ? alle.filter(istKrypto) : teil === 'boerse' ? alle.filter((s) => !istKrypto(s)) : alle;
  return t.sort();
}

const tagIn = (zeitzone: string, ms: number): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: zeitzone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

/** ET-Tag (Börse) bzw. UTC-Tag (Krypto-Kerzen bei Yahoo) eines Zeitpunkts. */
export function kerzenTag(klasse: string, ms: number): string {
  return tagIn(klasse === 'crypto' ? 'UTC' : 'America/New_York', ms);
}

/** Ist die US-Sitzung des ET-Tages vorbei (ab 16:00 ET)? */
export function sitzungVorbei(jetztMs: number): boolean {
  const teile = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(jetztMs));
  const h = Number(teile.find((t) => t.type === 'hour')?.value);
  const m = Number(teile.find((t) => t.type === 'minute')?.value);
  return h * 60 + m >= 16 * 60;
}

/**
 * Welche Kerzen gelten als abgeschlossen? Aktien/ETFs: die heutige erst
 * nach 16:00 ET — der planmäßige Abendlauf (16:45) behält sie, ein
 * Anstoß beim Deploy während der Sitzung schneidet sie ab. Krypto: Die
 * Kerze ist ein UTC-Tag; die laufende fällt immer weg (der Kryptolauf um
 * 00:10 UTC rechnet also auf dem gerade geschlossenen Tag).
 */
export function kerzenFuerSignal(klasse: string, bars: readonly DailyBar[], jetztMs: number): DailyBar[] {
  return klasse === 'crypto'
    ? abgeschlosseneKerzen(bars, kerzenTag('crypto', jetztMs), false)
    : abgeschlosseneKerzen(bars, kerzenTag('stocks_us', jetztMs), sitzungVorbei(jetztMs));
}

/**
 * Schlusskurse für die Regel: dividendenbereinigt, wie die Rückrechnung
 * (Red-Team M4) — aber nur, wenn JEDE Kerze den bereinigten Wert trägt.
 * Eine gemischte Reihe wäre an der Nahtstelle ein Kurssprung.
 */
export function regelSchluesse(bars: readonly DailyBar[]): number[] {
  return bars.length > 0 && bars.every((b) => typeof b.adjClose === 'number')
    ? bars.map((b) => b.adjClose!)
    : bars.map((b) => b.close);
}

export interface PlanKauf { symbol: string; rsi: number; schluss: number }
export interface PlanVerkauf { symbol: string; grund: UmkehrAusstiegGrund }
export interface UmkehrPlan {
  /** Letzter Kerzentag (ET) der Aktien-Daten — die Kennung des Plans. */
  tag: string;
  erstelltAt: string;
  kaufen: PlanKauf[];
  verkaufen: PlanVerkauf[];
  ausgefuehrtAm?: string | null;
  /**
   * RESERVE (20.11.): weitere Signale in Rangfolge, die abends keinen Platz
   * bekamen (Plätze verplant, Klumpen). Der Morgen greift darauf zurück,
   * wenn ein geplanter Kauf ausfällt — zu teuer, kein Kurs, kein Bargeld.
   * Fehlt bei Altplänen.
   */
  reserve?: PlanKauf[];
  /** Warum Signale NICHT im Kaufplan stehen (20.11.) — fehlt bei Altplänen. */
  verworfen?: PlanVerworfen;
}

/**
 * Warum ein Signal in KEINEM Kaufplan landete — je Grund gezählt (20.11.).
 *
 * Anlass: Am 19.11. standen 25 Signale an (S&P −6 % in einer Woche), am
 * Morgen danach kaufte kein Konto. Fünf von sieben Konten hatten einen
 * LEEREN Kaufplan — und nichts sagte, warum: `kontoPlan` filterte still.
 * Ein Filter, der alles verwirft, sah aus wie ein Abend ohne Signale.
 */
export interface PlanVerworfen {
  /** Konto hält das Symbol schon (Sockel, Altbestand, Umkehr). */
  gehalten: number;
  /** Anlageklasse per Klassen-Gewicht 0 abgeschaltet (Regler oder Owner). */
  klasseAus: number;
  /** Korrelationsblock voll (MAX_PER_CLUSTER). */
  klumpen: number;
  /** Alle Plätze belegt bzw. verplant. */
  keinPlatz: number;
}
export const leerVerworfen = (): PlanVerworfen => ({ gehalten: 0, klasseAus: 0, klumpen: 0, keinPlatz: 0 });
/** Höchstens so viele Reserve-Signale je Plan — der Plan ist ein Dokument, keine Rangliste des Marktes. */
export const PLAN_RESERVE_MAX = 30;

/**
 * Plan eines Kontos aus den Signalen (pur): Verkäufe für eigene
 * Umkehr-Positionen mit Ausstiegssignal, Käufe in die freien Plätze —
 * nie ein Symbol, das das Konto schon hält (Sockel, Altbestand, Umkehr),
 * nie in eine abgeschaltete Klasse (`erlaubt`) und nie mehr als
 * MAX_PER_CLUSTER Positionen eines Korrelationsblocks über das GANZE Depot
 * (Red-Team M6: im Ausverkauf feuern QQQ, XLK, SMH, NVDA … gemeinsam).
 *
 * `reserve` (20.11.): Was abends keinen Platz bekam (Plätze verplant,
 * Klumpen), bleibt in Rangfolge als Reserve im Plan. Am 20.11. fielen alle
 * fünf geplanten Käufe am Morgen ersatzlos weg („zu teuer": ein Stück
 * kostete mehr als der Zielbetrag je Platz), während zwanzig weitere
 * Signale nie versucht wurden. Gewählt wird deshalb am MORGEN, mit echten
 * Kursen und echtem Bargeld (`kaufAuftraegeMitGrund`); der Abend liefert
 * die Reihenfolge.
 *
 * `verworfen` zählt je Grund, was nicht im Kaufplan landete — jedes Signal
 * genau einmal, in der Reihenfolge der Prüfung.
 */
export function kontoPlan(
  positionen: ReadonlyMap<string, Position>,
  signale: ReadonlyArray<PlanKauf>,
  ausstiege: ReadonlyMap<string, UmkehrAusstiegGrund>,
  maxPositionen: number,
  erlaubt: (symbol: string) => boolean = () => true,
): { kaufen: PlanKauf[]; verkaufen: PlanVerkauf[]; reserve: PlanKauf[]; verworfen: PlanVerworfen } {
  const eigene = [...positionen.entries()].filter(([, p]) => umkehrBesitz(p));
  const verkaufen: PlanVerkauf[] = [];
  for (const [sym] of eigene) {
    const grund = ausstiege.get(sym);
    if (grund) verkaufen.push({ symbol: sym, grund });
  }
  const verkauft = new Set(verkaufen.map((v) => v.symbol));
  let frei = maxPositionen - (eigene.length - verkaufen.length);
  const verworfen = leerVerworfen();
  const offen = signale.filter((s) => {
    if (positionen.has(s.symbol)) verworfen.gehalten += 1;
    else if (!erlaubt(s.symbol)) verworfen.klasseAus += 1;
    else return true;
    return false;
  });
  const reihe = umkehrAuswahl(offen.map((s) => ({ symbol: s.symbol, rsi: s.rsi })), offen.length);
  // Klumpen-Limit innerhalb der UMKEHR (Red-Team-Nachprüfung): Sockel und
  // Altbestand mitzuzählen hätte bei drei Sockel-Aktien jede Umkehr-Aktie
  // gesperrt. Doppelte Symbole verhindert `positionen.has` oben ohnehin.
  const depot = eigene.map(([s]) => s).filter((s) => !verkauft.has(s));
  const kaufen: PlanKauf[] = [];
  const reserve: PlanKauf[] = [];
  for (const k of reihe) {
    const signal = offen.find((s) => s.symbol === k.symbol)!;
    if (frei <= 0) {
      verworfen.keinPlatz += 1;
      reserve.push(signal);
      continue;
    }
    if (!clusterHasRoom(depot, k.symbol)) {
      verworfen.klumpen += 1;
      reserve.push(signal);
      continue;
    }
    kaufen.push(signal);
    depot.push(k.symbol);
    frei -= 1;
  }
  return { kaufen, verkaufen, reserve: reserve.slice(0, PLAN_RESERVE_MAX), verworfen };
}

/**
 * Kleinster Auftragswert eines Bruchstück-Kaufs. Alpaca verlangt für
 * Bruchstücke mindestens 1 $; darunter frisst der Spread den Trade, und
 * die Position wäre Staub. 10 $ lassen jeden Platz zu, der überhaupt etwas
 * bewegt.
 */
export const UMKEHR_BRUCHSTUECK_MIN_WERT = 10;

/** Ein Bruchstück-Kauf bewegt mindestens diesen Anteil des Zielbetrags je Platz. */
export const UMKEHR_BRUCHSTUECK_MIN_ANTEIL = 0.25;

/**
 * Stückzahl: ganze Stücke bei Aktien/ETFs, Krypto auf 6 Stellen.
 *
 * `teilbar` (04.12.): Ist der Zielbetrag je Platz kleiner als EIN Stück, gab
 * es bisher null — der Lauf meldete „zu teuer" und das Signal blieb
 * ungehandelt. Am 04.12. traf das alle vier geplanten Käufe (MSFT, AAPL,
 * WMT) in zwei Konten, schon am 23.11. dasselbe: Das aktive Kapital nach
 * Sockel ist klein, ein Platz liegt unter dem Kurs. Mit `teilbar` wird dann
 * ein Bruchstück gekauft (4 Stellen, Mindestwert `UMKEHR_BRUCHSTUECK_MIN_WERT`).
 * Ab einem ganzen Stück bleibt es bei GANZEN Stücken: Alpaca nimmt Stops nur
 * für ganze Stücke, und ein Bruchstück-Rest bliebe ohne Netz.
 */
export function umkehrStueck(wert: number, preis: number, klasse: string, teilbar = false): number {
  if (!(wert > 0) || !(preis > 0)) return 0;
  const roh = wert / preis;
  if (klasse === 'crypto') return Math.floor(roh * 1e6) / 1e6;
  if (roh >= 1) return Math.floor(roh);
  if (!teilbar || wert < UMKEHR_BRUCHSTUECK_MIN_WERT) return 0;
  return Math.floor(roh * 1e4) / 1e4;
}

export interface KaufAuftrag { symbol: string; qty: number; preis: number }

/**
 * Welche dieser Symbole darf das Konto als Bruchstück kaufen (04.12.)?
 *
 * Konto MIT Broker: Alpaca sagt es (`assetStand.fractionable`, 24 h
 * zwischengespeichert). Unklar oder unbekannt heißt „nein" — die Prüfung
 * darf einen Kauf nur ermöglichen, nie auf Verdacht eine Order erzwingen;
 * `executeTrade` prüft dieselbe Eigenschaft noch einmal.
 * Konto OHNE Broker (reines Papier): Die Buchung simuliert, Bruchstücke
 * sind dort frei. Krypto ist nie dabei (hat eigene Stückelung).
 */
export async function teilbareSymbole(uid: string, symbole: ReadonlyArray<string>): Promise<Set<string>> {
  const ergebnis = new Set<string>();
  const kandidaten = [...new Set(symbole)].filter((s) => classify(s) !== 'crypto');
  if (kandidaten.length === 0) return ergebnis;
  const verbindung = await brokerVerbindung(uid).catch(() => 'fehler' as const);
  /* `brokerVerbindung` WIRFT nie: Bei einem Lesefehler liefert es `null`
   * und merkt sich die Konto-Kennung (Red-Team 04.12., M1). „null" heißt
   * also „kein Broker" ODER „nicht lesbar" — nur der Merker trennt beides.
   * Nicht lesbar: lieber kein Bruchstück als eines, das ein Broker-Konto
   * dann als Papier bucht. */
  if (verbindung === 'fehler' || (verbindung === null && verbindungUnlesbar(uid))) return ergebnis;
  for (const sym of kandidaten) {
    if (verbindung === null) {
      ergebnis.add(sym);
      continue;
    }
    const stand = await assetStand(verbindung, sym).catch(() => null);
    if (stand && stand.art === 'bekannt' && stand.asset.fractionable === true && stand.asset.tradable !== false) ergebnis.add(sym);
  }
  return ergebnis;
}

/**
 * Kaufaufträge aus dem Plan (pur): je Platz der Zielwert, aber nie mehr
 * als das freie Bargeld (Red-Team M2: Mit fester Stückzahl gibt es beim
 * Broker keinen Kapital-Deckel — die Order füllte auf Kredit). Das Bargeld
 * wird je Auftrag verbraucht, als füllten alle.
 */
export function kaufAuftraege(
  kaufen: ReadonlyArray<PlanKauf>,
  preis: (symbol: string) => number | null,
  bargeld: number,
  zielWert: number,
  freiePlaetze: number,
): KaufAuftrag[] {
  return kaufAuftraegeMitGrund(kaufen, preis, bargeld, zielWert, freiePlaetze).auftraege;
}

/**
 * Wie `kaufAuftraege`, zählt aber, WARUM ein Kandidat leer ausging
 * (23.10.: 6× „kein Bargeld oder Platz" bei 4 Käufen — der Sammelzähler
 * konnte nicht sagen, ob Altbestand das Kapital bindet).
 */
export function kaufAuftraegeMitGrund(
  kaufen: ReadonlyArray<PlanKauf>,
  preis: (symbol: string) => number | null,
  bargeld: number,
  zielWert: number,
  freiePlaetze: number,
  /**
   * Reserve und Klumpen-Prüfung am Morgen (20.11.).
   *
   * `reserve`: Signale in Rangfolge NACH den geplanten. Fällt ein geplanter
   * Kauf aus (kein Kurs, zu teuer, kein Bargeld), rückt das nächste
   * Reserve-Signal nach, bis die freien Plätze belegt sind. Gezählt werden
   * die Ausfall-Gründe nur für GEPLANTE Käufe — ein Reserve-Signal, das
   * nicht gebraucht wird oder selbst nicht passt, ist kein verpasster Kauf.
   *
   * `depot`: die gehaltenen Umkehr-Symbole. Gesetzt ⇒ das Klumpen-Limit
   * wird hier geprüft, mit dem, was WIRKLICH gekauft wird — der Abend
   * prüfte es unter der Annahme, dass alle geplanten Käufe stattfinden.
   */
  opts: {
    reserve?: ReadonlyArray<PlanKauf>;
    depot?: ReadonlyArray<string>;
    /** Darf dieses Symbol als Bruchstück gekauft werden? (04.12.; ohne Angabe: nie.) */
    teilbar?: (symbol: string) => boolean;
  } = {},
): { auftraege: KaufAuftrag[]; keinKurs: number; keinPlatz: number; keinBargeld: number; zuTeuer: number; klumpen: number; ersatz: number } {
  const auftraege: KaufAuftrag[] = [];
  let keinKurs = 0;
  let keinPlatz = 0;
  let keinBargeld = 0;
  let zuTeuer = 0;
  let klumpen = 0;
  let ersatz = 0;
  let rest = Number.isFinite(bargeld) ? bargeld : 0;
  const depot = opts.depot ? [...opts.depot] : null;
  const gesehen = new Set<string>();
  const reihe = [
    ...kaufen.map((k) => ({ k, geplant: true })),
    ...(opts.reserve ?? []).map((k) => ({ k, geplant: false })),
  ];
  for (const { k, geplant } of reihe) {
    if (gesehen.has(k.symbol)) continue; // dasselbe Symbol nie zweimal
    gesehen.add(k.symbol);
    if (auftraege.length >= freiePlaetze) {
      if (geplant) keinPlatz += 1;
      continue;
    }
    const px = preis(k.symbol);
    if (px === null || !(px > 0)) {
      if (geplant) keinKurs += 1;
      continue;
    }
    if (depot && !clusterHasRoom(depot, k.symbol)) {
      if (geplant) klumpen += 1;
      continue;
    }
    let qty = umkehrStueck(Math.min(zielWert, rest * BARGELD_ANTEIL), px, classify(k.symbol), opts.teilbar?.(k.symbol) === true);
    /* Kein Staub-Platz (Red-Team 04.12., N2): Ein Bruchstück, das weniger als
     * ein Viertel des Zielbetrags bewegt, belegt einen der zehn Plätze für
     * fast nichts — typisch, wenn das Bargeld fast aufgebraucht ist. */
    if (qty > 0 && qty < 1 && classify(k.symbol) !== 'crypto' && qty * px < UMKEHR_BRUCHSTUECK_MIN_ANTEIL * zielWert) qty = 0;
    if (!(qty > 0)) {
      // 26.10.: Bei ~30 % Bargeld meldete der Lauf „kein Bargeld" — tatsächlich
      // war der Zielbetrag je Platz kleiner als EIN Stück (z. B. META ~700 $).
      if (geplant) {
        if (zielWert < px && rest * BARGELD_ANTEIL >= px) zuTeuer += 1;
        else keinBargeld += 1;
      }
      continue;
    }
    auftraege.push({ symbol: k.symbol, qty, preis: px });
    depot?.push(k.symbol);
    if (!geplant) ersatz += 1;
    // Krypto-Umkehr-Käufe reservieren beim Broker qty × Grenzpreis (Kurs +
    // Puffer) — so viel Bargeld ist gebunden, nicht qty × Kurs (Red-Team N1).
    rest -= qty * px * (classify(k.symbol) === 'crypto' ? 1 + UMKEHR_KRYPTO_LIMIT_PUFFER : 1);
  }
  return { auftraege, keinKurs, keinPlatz, keinBargeld, zuTeuer, klumpen, ersatz };
}

/**
 * Abrutschen der Krypto-Käufe eines Laufs (Fill gegen Entscheidungskurs, %):
 * Median und Anteil der Käufe, die den Puffer fast ausschöpften (≥ 0,4 %).
 * Red-Team M1: Ohne diese Zahl kauft der Puffer Stichprobe zu einem Preis,
 * den niemand sieht. Öffentlich nur aggregiert.
 */
export function abrutschStat(werte: readonly number[]): { n: number; medianPct: number | null; anteilAb04Pct: number | null } {
  const w = werte.filter((x) => Number.isFinite(x));
  const m = median(w);
  return {
    n: w.length,
    medianPct: m === null ? null : Math.round(m * 1000) / 1000,
    anteilAb04Pct: w.length === 0 ? null : Math.round((w.filter((x) => x >= 0.4).length / w.length) * 1000) / 10,
  };
}

/** Median (für die anonymen Kapital-Kennzahlen); leere Liste ⇒ null. */
export function median(werte: readonly number[]): number | null {
  const w = werte.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (w.length === 0) return null;
  const m = Math.floor(w.length / 2);
  return w.length % 2 === 1 ? w[m]! : (w[m - 1]! + w[m]!) / 2;
}

export function planFrisch(plan: UmkehrPlan | undefined, now: Date): plan is UmkehrPlan {
  if (!plan || typeof plan.tag !== 'string' || typeof plan.erstelltAt !== 'string') return false;
  const alter = now.getTime() - Date.parse(plan.erstelltAt);
  return Number.isFinite(alter) && alter >= 0 && alter <= PLAN_MAX_ALTER_TAGE * 86_400_000;
}

/**
 * Konten, die die Umkehr handeln (freigeschaltet, laufend). Echtgeld-Konten
 * sind seit 02.01.2027 dabei, aber nur zum VERKAUFEN (`toreFuer`): Vorher
 * übersprang der Lauf sie ganz, und eine Umkehr-Position hätte nur noch die
 * Notbremse gekannt.
 */
async function umkehrKonten(): Promise<FirebaseFirestore.QueryDocumentSnapshot[]> {
  const db = getFirestore();
  const snap = await db.collection('users').where('settings.strategy.engine.mode', '==', 'umkehr').get();
  return snap.docs.filter((d) => {
    const roh = d.get('settings.strategy') as Strategy | undefined;
    return !!roh && isStrategy(roh) && roh.engine.running === true && mayTrade(d.data());
  });
}

/**
 * Einmalige Umstellung (Owner 20.10.: „Alle auf RSI-2"). Nur PAPER-Konten
 * im Konfluenz-Modus: Ein Echtgeld-Konto bekommt eine neue Strategie nie
 * still. Der Merker verhindert, dass ein späteres bewusstes Zurückschalten
 * überschrieben wird; bricht der Lauf mittendrin ab, holt der nächste den
 * Rest nach (der Merker steht erst am Ende).
 */
export async function umstellungEinmal(now: Date): Promise<number> {
  const db = getFirestore();
  const merker = db.doc('meta/umkehrUmstellung');
  if ((await merker.get()).get('fertig') === true) return 0;
  const users = await db.collection('users').get();
  let n = 0;
  for (const u of users.docs) {
    const roh = u.get('settings.strategy') as Strategy | undefined;
    if (!roh || !isStrategy(roh)) continue;
    if ((roh.engine.mode ?? 'confluence') !== 'confluence') continue;
    // Den EINGESTELLTEN Modus prüfen, nicht den wirksamen: Ohne
    // ALLOW_LIVE löst `resolveBrokerMode` auch ein Live-Konto zu 'paper' auf
    // (Red-Team-Nachprüfung) — umgestellt würde es trotzdem.
    if (roh.broker.mode === 'live' || resolveBrokerMode(roh) !== 'paper') continue;
    await u.ref.update({ 'settings.strategy.engine.mode': 'umkehr' });
    n += 1;
  }
  await merker.set({ fertig: true, at: now.toISOString(), umgestellt: n }, { merge: true });
  logger.info(`Umkehr-Umstellung: ${n} Paper-Konto/Konten auf RSI-2 umgestellt`);
  return n;
}

/** Klasse vom Auto-Regler bzw. Owner abgeschaltet? Dann kauft auch die Umkehr dort nicht. */
const klasseErlaubt = (clamped: Strategy) => (symbol: string): boolean =>
  klemmeGewicht(clamped.engine.classWeights?.[classify(symbol)]) > 0
  // Den Sockel-Fonds kauft nur der Sockel: Beide im selben Symbol ergäben EINE
  // Broker-Position, und der Sockel käme nie zu seinem Kauf (02.01.2027).
  && !(corePct(clamped) > 0 && symbol === SOCKEL_SYMBOL);

async function ladeKerzen(symbole: readonly string[], now: Date): Promise<Map<string, DailyBar[]>> {
  const kerzen = new Map<string, DailyBar[]>();
  const ergebnisse = await mitGrenze(symbole.map((s) => () => getMarketSnapshot(s, '1y')), 8);
  ergebnisse.forEach((r, i) => {
    if (r.status === 'fulfilled') kerzen.set(symbole[i]!, kerzenFuerSignal(classify(symbole[i]!), r.value.bars, now.getTime()));
  });
  return kerzen;
}

function signaleAus(kerzen: ReadonlyMap<string, DailyBar[]>, symbole: readonly string[]): PlanKauf[] {
  const out: PlanKauf[] = [];
  for (const s of symbole) {
    const k = kerzen.get(s);
    if (!k) continue;
    const e = umkehrEinstieg(regelSchluesse(k), umkehrParameterFuer(classify(s)));
    if (e.signal && e.rsi !== null && e.schluss !== null) out.push({ symbol: s, rsi: Math.round(e.rsi * 100) / 100, schluss: e.schluss });
  }
  return out;
}

/** Ausstiegssignale der eigenen Umkehr-Positionen einer Teilmenge (Börse oder Krypto). */
function ausstiegeAus(pos: ReadonlyMap<string, Position>, kerzen: ReadonlyMap<string, DailyBar[]>, teil: (s: string) => boolean): Map<string, UmkehrAusstiegGrund> {
  const out = new Map<string, UmkehrAusstiegGrund>();
  for (const [sym, p] of pos) {
    if (!umkehrBesitz(p) || !teil(sym)) continue;
    const bars = kerzen.get(sym);
    if (!bars) continue; // ohne Kurse kein Urteil — die Notbremse bleibt scharf
    const klasse = classify(sym);
    const tage = handelstageSeit(kerzenTag(klasse, Date.parse(p.openedAt)), bars.map((b) => b.date));
    const g = umkehrAusstieg(regelSchluesse(bars), tage, umkehrParameterFuer(klasse));
    if (g) out.set(sym, g);
  }
  return out;
}

export class KeineKurse extends Error {
  constructor() {
    super('keine Kurse');
  }
}

/**
 * Einen Plan für ein Konto ausführen: erst Verkäufe (nie durch Einstiegs-
 * Tore blockiert; ohne frischen Kurs übersprungen — Red-Team M3: ein
 * Verkauf zum Einstand wäre ein erfundener Kurs), dann Käufe in die
 * freien Plätze, gedeckelt durch das Bargeld NACH den Verkäufen.
 */
async function fuehreAus(
  k: FirebaseFirestore.QueryDocumentSnapshot,
  clamped: Strategy,
  /** Code des geschlossenen Einstiegs-Tors (z. B. Tages-Notbremse) oder null. */
  einstiegSperre: string | null,
  verkaufen: ReadonlyArray<PlanVerkauf>,
  kaufen: ReadonlyArray<PlanKauf>,
  laufId: string,
  now: Date,
  /** Reserve-Signale des Plans in Rangfolge (20.11.) — rücken nach, wenn ein geplanter Kauf ausfällt. */
  reserve: ReadonlyArray<PlanKauf> = [],
): Promise<{ kaeufe: number; verkaeufe: number; ohne: OhneKauf; anteile?: KapitalAnteile; abrutschen: number[]; verkaufFehl: Record<string, number> }> {
  let kaeufe = 0;
  /* Gescheiterte AUSSTIEGE je Grund (10.11.): Bis dahin unsichtbar — der
   * Kryptolauf meldete „0 Verkäufe", während Alpaca sechs Verkäufe
   * ablehnte (ungültige Order-Laufzeit). Ein Ausstieg, der nicht
   * durchgeht, ist der teuerste stille Fehler; er wird gezählt. */
  const verkaufFehl: Record<string, number> = {};
  /** Abrutschen je Krypto-Kauf (Fill / Entscheidungskurs − 1, in %) — Red-Team M1. */
  const abrutschen: number[] = [];
  let verkaeufe = 0;
  const ohne = leerOhneKauf();
  const posSnap = await k.ref.collection('positions').get();
  const alle = new Map(posSnap.docs.map((d) => [d.id, d.data() as Position]));
  const quotes = await ohneSplitKurse(await getSparkBatch([...new Set([...alle.keys(), ...kaufen.map((x) => x.symbol), ...verkaufen.map((x) => x.symbol)])]), now);
  const preis = (s: string): number | null => {
    const q = quotes.get(s);
    return q && q.price > 0 ? q.price : null;
  };
  // Kursquelle ausgefallen (leere Antwort statt Fehler): nichts handeln und
  // das dem Aufrufer sagen — sonst gälte der Plan als erledigt.
  if (quotes.size === 0 && (verkaufen.length > 0 || kaufen.length > 0)) throw new KeineKurse();

  // 1) Verkäufe
  /** Symbole mit Verkaufsversuch in DIESEM Lauf — die Schutz-Runde lässt sie aus. */
  const verkaufVersucht = new Set<string>();
  const verkaufe = async (v: PlanVerkauf, px: number): Promise<string | null> => {
    verkaufVersucht.add(v.symbol);
    const r = await executeTrade(
      { uid: k.id, symbol: v.symbol, side: 'sell', price: px, source: 'engine', riskExit: v.grund, assetClass: classify(v.symbol) },
      clamped,
      laufId,
    );
    if (!r.executed) return r.reason ?? 'unbekannt';
    verkaeufe += 1;
    if (r.trade?.teilSchluss !== true) alle.delete(v.symbol);
    return null;
  };
  const nachholen: Array<{ v: PlanVerkauf; px: number }> = [];
  let ersterAufschub = 0;
  for (const v of verkaufen) {
    const p = alle.get(v.symbol);
    if (!p || !umkehrBesitz(p)) continue;
    const px = preis(v.symbol);
    if (px === null) {
      // Kein Kurs ⇒ kein Verkauf zum erfundenen Preis (M3) — aber gezählt:
      // Ein offener Ausstieg darf im Stand nicht wie „alles erledigt" aussehen.
      zaehleGrund(verkaufFehl, 'kein_kurs', 1);
      continue;
    }
    const grund = await verkaufe(v, px);
    if (grund === null) continue;
    if (verkaufNachholbar(grund)) {
      // Der Schutz-Stop hält die Stücke noch — gleich noch einmal (s. u.).
      if (nachholen.length === 0) ersterAufschub = Date.now();
      nachholen.push({ v, px });
      continue;
    }
    zaehleGrund(verkaufFehl, grund, 1);
    logger.warn(`Umkehr ${k.id} ${v.symbol}: Ausstieg (${v.grund}) nicht ausgeführt — ${grund}`);
  }
  /* 1b) Nachholrunde (24.11.). Scan und Puls wiederholen einen vertagten
   * Exit von selbst, nach fünf bzw. einer Minute. Dieser Lauf kommt erst
   * MORGEN wieder — und nur, wenn das Signal dann noch anliegt. Am 19.11.
   * blieben so drei XLY-Positionen fünf Tage länger im Depot als die Regel
   * vorsieht, ohne Broker-Stop. Deshalb hier ein zweiter Versuch, VOR den
   * Käufen (ein gelungener Verkauf gibt Platz und Bargeld frei). Er geht
   * wieder durch `executeTrade` und damit durch `schutzAufheben`: Ist der
   * Stop inzwischen tot, geht der Verkauf raus; hat er gefüllt, wird SEIN
   * Fill gebucht — nie ein blinder zweiter Verkauf. */
  if (nachholen.length > 0) {
    const rest = UMKEHR_VERKAUF_NACHHOL_MS - (Date.now() - ersterAufschub);
    if (rest > 0) await new Promise((r) => setTimeout(r, rest));
    for (const { v, px } of nachholen) {
      const grund = await verkaufe(v, px);
      if (grund === null) {
        logger.info(`Umkehr ${k.id} ${v.symbol}: Ausstieg (${v.grund}) in der Nachholrunde ausgeführt`);
        continue;
      }
      zaehleGrund(verkaufFehl, grund, 1);
      logger.warn(`Umkehr ${k.id} ${v.symbol}: Ausstieg (${v.grund}) auch in der Nachholrunde nicht ausgeführt — ${grund}`);
    }
  }

  /* 1c) Schutz-Runde (Task 45, 24.11.): Jede verbleibende Umkehr- und
   * Sockel-Position am Broker bekommt ihren Stop zurück, wenn er fehlt. Bisher kam ein
   * einmal stornierter Stop nie wieder (s. `heileSchutz`). Läuft am Ende —
   * nach Verkäufen und Käufen — und darf den Lauf nie anhalten. */
  const schutzRunde = async (): Promise<void> => {
    try {
      // Hausarbeit darf den Handel der folgenden Konten nicht verdrängen.
      const ueberBudget = (): boolean => Date.now() - now.getTime() > SCHUTZ_RUNDE_BUDGET_MS;
      if (ueberBudget()) {
        logger.info(`Umkehr ${k.id}: Schutz-Runde entfällt — der Lauf ist schon zu lange unterwegs`);
        return;
      }
      /* Offene Order-Vermerke (Red-Team 24.11., H1): Arbeitet zu einem
       * Symbol noch eine Order — etwa ein Verkauf, der im Fenster nicht
       * gefüllt hat —, führt das Buch die Position noch, der Broker bald
       * nicht mehr. Lesefehler → keine Runde. */
      const vermerke = await k.ref.collection('offeneOrders').limit(50).get();
      const mitVermerk = new Set(vermerke.docs.map((d) => String(d.get('symbol') ?? '')));
      const abgleich = k.get('risk.abgleich') as unknown;
      const faellig = [...alle.entries()]
        .filter(([sym, p]) => umkehrSchutzPruefbar(p, preis(sym), classify(sym)))
        // in diesem Lauf verkauft oder zu verkaufen versucht: nie
        .filter(([sym]) => !verkaufVersucht.has(sym) && !mitVermerk.has(sym))
        // Buch und Broker führen das Symbol verschieden: nie
        .filter(([sym]) => !symbolSperreAusVermerk(abgleich, sym, now))
        .slice(0, SCHUTZ_RUNDE_MAX);
      if (faellig.length === 0) return;
      const verbindung = await brokerVerbindung(k.id, undefined, { ausstieg: true }).catch(() => null);
      if (!verbindung) return;
      const kennung = `${laufId}-heil-${now.toISOString().slice(11, 16).replace(':', '')}`;
      for (const [sym, p] of faellig) {
        // Auch INNERHALB der Runde (Red-Team Runde 2, M-2): Bei zähem Broker
        // kostet jede Position Sekunden.
        if (ueberBudget()) {
          logger.info(`Umkehr ${k.id}: Schutz-Runde abgebrochen — Zeitbudget erreicht`);
          break;
        }
        const klasse = classify(sym);
        const befund = await heileSchutz(verbindung, k.id, sym, p, p.core === true ? sockelRisk() : umkehrRisk(umkehrParameterFuer(klasse)), klasse, kennung);
        if (befund === 'angelegt') logger.info(`Umkehr ${k.id} ${sym}: Schutz-Stop fehlte — neu angelegt`);
        else if (befund === 'kein_bestand') logger.warn(`Umkehr ${k.id} ${sym}: Schutz-Stop fehlt, aber der Broker führt die Stücke nicht frei — kein neuer`);
        else if (befund === 'gefuellt') logger.warn(`Umkehr ${k.id} ${sym}: Schutz-Stop hat gefüllt, Position steht noch im Buch — der nächste Exit bucht den Fill`);
        else if (befund === 'nicht_angelegt') logger.info(`Umkehr ${k.id} ${sym}: Schutz-Stop fehlt, wurde aber nicht angelegt (kein Plan oder abgewiesen)`);
      }
    } catch (err) {
      logger.warn(`Umkehr ${k.id}: Schutz-Runde fehlgeschlagen`, err);
    }
  };

  // 2) Käufe
  if (einstiegSperre !== null && kaufen.length > 0) {
    ohne.gesperrt += kaufen.length;
    zaehleGrund(ohne.gesperrtGruende, einstiegSperre, kaufen.length);
  }
  if (einstiegSperre !== null || kaufen.length === 0) {
    await schutzRunde();
    return { kaeufe, verkaeufe, ohne, abrutschen, verkaufFehl };
  }
  // (Anteile erst ab hier: Ohne Kaufabsicht misst die Kennzahl nichts, was blockiert.)
  // Kontostand FRISCH nach den Verkäufen — der Snapshot von oben kennt die Erlöse nicht.
  const frisch = await k.ref.get();
  const buchCash = (frisch.get('wallet.paperBalance') as number | undefined) ?? 0;
  // Broker-Konten: das sichere Bargeld (kleiner aus Buch und Broker-Abgleich).
  const bargeld = kapitalDeckel(frisch.get('risk.abgleich'), buchCash, now.toISOString());
  let equity = buchCash;
  let altbestand = 0;
  let sockel = 0;
  for (const [sym, p] of alle) {
    const wert = positionValue(p, preis(sym));
    equity += wert;
    if (p.core === true) sockel += wert;
    else if (!umkehrBesitz(p)) altbestand += wert;
  }
  const anteile: KapitalAnteile | undefined =
    equity > 0 ? { bargeld: (bargeld / equity) * 100, altbestand: (altbestand / equity) * 100, sockel: (sockel / equity) * 100 } : undefined;
  const belegt = [...alle.values()].filter((p) => umkehrBesitz(p)).length;
  const frei = umkehrParameterFuer(null).maxPositionen - belegt;
  /* Klasse auch am MORGEN prüfen (Red-Team 20.11.): Der Plan entsteht um
   * 16:45 ET, der Klassen-Regler läuft um 17:15 ET. Schaltet er eine Klasse
   * in dieser halben Stunde ab, kaufte der Morgen sie bisher trotzdem. */
  const klasseAn = klasseErlaubt(clamped);
  const kaufbar = (x: PlanKauf): boolean =>
    klasseAn(x.symbol) && !alle.has(x.symbol) && !symbolSperreAusVermerk(k.get('risk.abgleich'), x.symbol, now);
  const kandidaten = kaufen.filter(kaufbar);
  const klasseAus = kaufen.filter((x) => !klasseAn(x.symbol)).length;
  ohne.klasseAus += klasseAus;
  ohne.gehalten += kaufen.length - kandidaten.length - klasseAus;
  const zielWert = umkehrPositionsWert(equity, corePct(clamped));
  /* Welche Symbole dürfen als Bruchstück gekauft werden? Nur gefragt, wo der
   * Platz unter einem Stück liegt — sonst ändert sich nichts und es kostet
   * keinen Broker-Aufruf. */
  const teilbarSet = await teilbareSymbole(
    k.id,
    [...kandidaten, ...reserve.filter(kaufbar)]
      .map((x) => x.symbol)
      // Nur Papiere, bei denen ein Bruchstück überhaupt möglich ist (Kurs über
      // dem Mindestwert). NICHT am Anfangs-Bargeld gemessen (Red-Team N1):
      // Es sinkt beim Durchlauf, und ein Symbol, das anfangs noch passte,
      // fehlte dann in der Menge.
      .filter((sym) => {
        const px = preis(sym);
        return px !== null && px > UMKEHR_BRUCHSTUECK_MIN_WERT;
      }),
  );
  const wahl = kaufAuftraegeMitGrund(
    kandidaten,
    preis,
    bargeld,
    zielWert,
    frei,
    {
      teilbar: (sym) => teilbarSet.has(sym),
      reserve: reserve.filter(kaufbar),
      // Klumpen-Limit mit dem, was wirklich gehalten und gekauft wird.
      depot: [...alle.entries()].filter(([, p]) => umkehrBesitz(p)).map(([sym]) => sym),
    },
  );
  const auftraege = wahl.auftraege;
  for (const a of auftraege) {
    if (a.qty < 1 && classify(a.symbol) !== 'crypto') {
      logger.info(`Umkehr ${k.id} ${a.symbol}: Platz kleiner als ein Stück — Bruchstück ${a.qty} (${Math.round(a.qty * a.preis)} $)`);
    }
  }
  ohne.keinKurs += wahl.keinKurs;
  ohne.keinPlatz += wahl.keinPlatz;
  ohne.keinBargeld += wahl.keinBargeld;
  ohne.zuTeuer += wahl.zuTeuer;
  ohne.klumpen += wahl.klumpen;
  ohne.ersatz += wahl.ersatz;
  for (const a of auftraege) {
    const klasse = classify(a.symbol);
    const r = await executeTrade(
      {
        uid: k.id,
        symbol: a.symbol,
        side: 'buy',
        price: a.preis,
        qty: a.qty,
        source: 'engine',
        assetClass: klasse,
        quelle: 'umkehr',
        bucket: bucketKey({ assetClass: klasse, timeframe: 'daily', signature: 'umkehr', side: 'long' }),
        signalContext: { typ: 'umkehr' },
        // Papier-Konto ohne Broker: Die Buchung lehnt sonst 0,4 Stück ab (04.12.).
        ...(a.qty < 1 && klasse !== 'crypto' ? { bruchstueckErlaubt: true } : {}),
      },
      clamped,
      laufId,
    );
    if (r.executed) {
      kaeufe += 1;
      const fill = (r.trade as { brokerFillPrice?: unknown } | undefined)?.brokerFillPrice;
      if (klasse === 'crypto' && typeof fill === 'number' && fill > 0 && a.preis > 0) abrutschen.push((fill / a.preis - 1) * 100);
    } else if (r.reason === 'broker_order_laeuft') {
      // Kein Fehlschlag (23.11.): Die Order arbeitet beim Broker weiter, der
      // Nachlauf bucht ihren Fill. Vorher zählte das als „abgelehnt".
      ohne.laeuftNoch += 1;
    } else {
      ohne.abgelehnt += 1;
      zaehleGrund(ohne.abgelehntGruende, r.reason ?? 'ohne_grund', 1);
    }
  }
  // Geplante Käufe, die NICHT zur Order wurden (Ersatz aus der Reserve zählt hier nicht).
  ohne.bargeldOderPlatz += wahl.keinKurs + wahl.keinPlatz + wahl.keinBargeld + wahl.zuTeuer + wahl.klumpen;
  await schutzRunde();
  return { kaeufe, verkaeufe, ohne, abrutschen, verkaufFehl, ...(anteile ? { anteile } : {}) };
}

/** Höchstens so viele Positionen je Konto prüft die Schutz-Runde (eine Nachfrage je Position). */
export const SCHUTZ_RUNDE_MAX = 12;

/**
 * Ist der Lauf schon so lange unterwegs, entfällt die Schutz-Runde: Die
 * Konten laufen nacheinander (540 s insgesamt), und der Handel der
 * folgenden geht vor. Die Runde kommt beim nächsten Lauf wieder.
 */
export const SCHUTZ_RUNDE_BUDGET_MS = 300_000;

/**
 * Abstand des Kurses zur Notbremse, unter dem die Schutz-Runde eine
 * Position NICHT anfasst. Steht der Kurs an der Notbremse, kann der
 * Minuten-Puls sie in derselben Sekunde verkaufen — ein gleichzeitig neu
 * angelegter Stop hielte die Stücke fest oder stünde ohne Bestand im Markt.
 */
export const SCHUTZ_RUNDE_ABSTAND = 1.03;

/**
 * Prüft die Schutz-Runde diese Position (pur)? Nur Long-Positionen der
 * Umkehr und des Sockels am Broker, mit Kurs, und nur mit Abstand zur
 * Notbremse. Sockel seit 02.01.2027: Dort ersetzte sonst niemand einen
 * toten Stop — und er ist jetzt die größte Position des Kontos.
 */
export function umkehrSchutzPruefbar(
  p: Pick<Position, 'broker' | 'side' | 'avgEntry' | 'quelle' | 'core' | 'qty'>,
  kurs: number | null,
  klasse: string | null,
): boolean {
  if (p.broker !== true || p.side === 'short' || !(p.core === true || umkehrBesitz(p as Position))) return false;
  // Unter einem ganzen Stück gibt es keinen Broker-Stop (Alpaca: Stops nur für
  // ganze Stücke) — dort die Runde zu fahren, hieße jeden Lauf „kein Plan".
  if (kurs === null || !(kurs > 0) || !(p.avgEntry > 0) || !(p.qty >= 1)) return false;
  const bremse = p.core === true ? sockelNotbremseLevel(p.avgEntry) : umkehrNotbremseLevel(p.avgEntry, umkehrParameterFuer(klasse));
  return kurs > bremse * SCHUTZ_RUNDE_ABSTAND;
}

/**
 * So lange nach dem ersten vertagten Verkauf wartet die Nachholrunde.
 * Alpaca storniert asynchron; zur Eröffnung dauerte ein Storno im
 * Papierkonto nachweislich länger als zwei Sekunden (23.11., Kauf-Storno).
 * Die genaue Dauer misst `warteAufStornoEnde` seit 24.11. mit.
 */
export const UMKEHR_VERKAUF_NACHHOL_MS = 15_000;

/**
 * Lohnt ein zweiter Versuch im selben Lauf (pur)? Nur, wenn der Exit
 * VERTAGT wurde, weil der eigene Schutz-Stop noch lebte — dann wurde
 * nichts gesendet, und der zweite Versuch prüft den Stop erneut.
 *
 * Nicht bei `broker_stuecke_reserviert` (Red-Team 24.11., Runde 2, M-1):
 * Dort hatte `schutzAufheben` schon „frei" gemeldet, es hält also eine
 * Order die Stücke, die das Buch nicht kennt. Ein zweiter Versuch sähe
 * dasselbe — oder träfe, wenn diese Order inzwischen füllt, auf Bestand 0.
 * Und nicht bei Netz- oder Buchungsfehlern, deren Verbleib unklar ist.
 */
export function verkaufNachholbar(grund: string): boolean {
  // `broker_nicht_erreichbar` (02.01.2027): Auch dort ging nichts raus.
  return grund === 'broker_schutz_storno_offen' || grund === 'broker_nicht_erreichbar';
}

/**
 * Warum geplante Käufe NICHT ausgeführt wurden — öffentlich, nur Anzahlen
 * (21.10.: erster Morgenlauf, 2 Signale × 7 Konten, aber 5 Käufe; ohne
 * Zähler ist „kein Bargeld" von „gesperrt" nicht zu unterscheiden).
 */
export interface OhneKauf {
  /** Einstiegs-Tor zu (Tages-Notbremse, Abgleich-Sperre). */
  gesperrt: number;
  /** Symbol inzwischen gehalten oder einzeln gesperrt. */
  gehalten: number;
  /** Kein Kurs, zu wenig Bargeld für ein Stück oder kein freier Platz (Summe der drei unten). */
  bargeldOderPlatz: number;
  /** Aufgeschlüsselt (23.10.): ohne Kurs, ohne freien Platz, Bargeld reicht nicht für ein Stück. */
  keinKurs: number;
  keinPlatz: number;
  keinBargeld: number;
  /** 26.10.: Zielbetrag je Platz kleiner als ein ganzes Stück, Bargeld wäre da. */
  zuTeuer: number;
  /** 20.11.: Klasse zwischen Plan und Kauf abgeschaltet (Regler läuft nach dem Abendlauf). */
  klasseAus: number;
  /** 20.11.: Klumpen-Limit am Morgen (Korrelationsblock voll). */
  klumpen: number;
  /** 20.11.: Käufe aus der RESERVE — sie ersetzten ausgefallene geplante Käufe. Kein Fehlschlag. */
  ersatz: number;
  /** 23.11.: Order im Wartefenster nicht gefüllt, arbeitet beim Broker weiter — der Nachlauf bucht. Kein Fehlschlag. */
  laeuftNoch: number;
  /** Ausführung abgelehnt (Buchung/Broker). */
  abgelehnt: number;
  /** Gründe als feste Codes mit Anzahl (26.10.: 8 Krypto-Ablehnungen, 4 Sperren — ohne Grund). */
  abgelehntGruende: Record<string, number>;
  gesperrtGruende: Record<string, number>;
}
export const leerOhneKauf = (): OhneKauf => ({
  gesperrt: 0, gehalten: 0, bargeldOderPlatz: 0, keinKurs: 0, keinPlatz: 0, keinBargeld: 0, zuTeuer: 0, klasseAus: 0, klumpen: 0, ersatz: 0, laeuftNoch: 0, abgelehnt: 0,
  abgelehntGruende: {}, gesperrtGruende: {},
});

/** Höchstens so viele verschiedene Gründe je Zähler — der Rest landet unter „sonstig". */
const GRUENDE_MAX = 12;

/**
 * Grund-Code zählen (öffentlich!): nur [a-z0-9_], höchstens 40 Zeichen,
 * höchstens GRUENDE_MAX Schlüssel — eine durchgereichte Broker-Meldung
 * kann so weder Text noch Kontodaten nach meta/umkehr tragen.
 */
export function zaehleGrund(ziel: Record<string, number>, roh: string, n: number): void {
  const sauber = /^[a-z0-9_]{1,40}$/.test(roh) ? roh : 'sonstig';
  const code = sauber in ziel || Object.keys(ziel).length < GRUENDE_MAX ? sauber : 'sonstig';
  ziel[code] = (ziel[code] ?? 0) + n;
}
/** Öffentlicher Stand der gescheiterten Ausstiege: Anzahl und Gründe (nur Codes). */
export function verkaufStand(fehl: Readonly<Record<string, number>>): { n: number; gruende: Record<string, number> } {
  return { n: Object.values(fehl).reduce((a, b) => a + b, 0), gruende: { ...fehl } };
}
const summiereOhne = (a: OhneKauf, b: OhneKauf): void => {
  a.gesperrt += b.gesperrt;
  a.gehalten += b.gehalten;
  a.bargeldOderPlatz += b.bargeldOderPlatz;
  a.keinKurs += b.keinKurs;
  a.keinPlatz += b.keinPlatz;
  a.keinBargeld += b.keinBargeld;
  a.zuTeuer += b.zuTeuer;
  a.klasseAus += b.klasseAus;
  a.klumpen += b.klumpen;
  a.ersatz += b.ersatz;
  a.laeuftNoch += b.laeuftNoch;
  a.abgelehnt += b.abgelehnt;
  for (const [k, n] of Object.entries(b.abgelehntGruende)) zaehleGrund(a.abgelehntGruende, k, n);
  for (const [k, n] of Object.entries(b.gesperrtGruende)) zaehleGrund(a.gesperrtGruende, k, n);
};

/**
 * Wofür das Kapital eines Kontos zur Eröffnung gebunden ist, in % des
 * Kontowerts (nur Konten mit Kaufabsicht). Öffentlich nur als MEDIAN über
 * alle Konten — keine Kontodaten (meta/** ist öffentlich lesbar).
 */
export interface KapitalAnteile {
  bargeld: number;
  /** Positionen außerhalb von Umkehr und Sockel (z. B. aus der Konfluenz-Zeit). */
  altbestand: number;
  sockel: number;
}

/**
 * Ist die jüngste Krypto-Kerze der gerade abgeschlossene UTC-Tag? Am
 * 21.10. lieferte Yahoo um 00:10 UTC die Kerze des Vortags noch nicht —
 * der Lauf rechnete auf vorgestern. Dann lieber nicht handeln und den
 * nächsten Versuch (02:10, 04:10 UTC) abwarten.
 */
export function kryptoKerzeFrisch(tag: string, nowMs: number): boolean {
  return tag === kerzenTag('crypto', nowMs - 86_400_000);
}

/**
 * Darf ein Kryptoversuch den öffentlichen Stand überschreiben? Ab dem
 * ersten frischen Versuch eines Tages sind alle Konten gestempelt; die
 * späteren Versuche desselben Tages bearbeiten keins mehr und würden das
 * Ergebnis des handelnden Laufs mit Nullen überdecken.
 */
/** Öffentliche Plan-Summen erst ab so vielen geplanten Konten (keine Rückschlüsse auf ein Einzelkonto). */
export const PLAN_SUMMEN_MIN_KONTEN = 3;

/**
 * Darf ein Abendlauf den öffentlichen Stand überschreiben? Nicht, wenn er
 * für denselben Kerzentag kein einziges Konto neu geplant hat (pur).
 */
export function abendStandErsetzen(alt: { tag?: unknown } | undefined, tag: string, geplant: number): boolean {
  if (planUeberholt(alt, tag)) return false;
  return geplant > 0 || alt?.tag !== tag;
}

/**
 * Gehört das vorhandene Ergebnis zu einem JÜNGEREN Kerzentag als der
 * laufende Lauf (pur)? Yahoo lieferte am 23.12. um 09:35 ET die Kerze vom
 * 22.12. nicht (abends davor war sie da): Der nachgeholte Lauf rechnete auf
 * dem 21.12. und überschrieb fünf geplante Käufe. Tage sind YYYY-MM-DD,
 * der Textvergleich ist also der Datumsvergleich.
 */
export function planUeberholt(alt: { tag?: unknown } | undefined, tag: string): boolean {
  return typeof alt?.tag === 'string' && alt.tag > tag;
}

export function kryptoStandErsetzen(alt: { tag?: unknown; veraltet?: unknown } | undefined, tag: string, bearbeitet: number): boolean {
  return bearbeitet > 0 || !(alt?.tag === tag && alt?.veraltet === false);
}

/**
 * Öffentlichen Stand eines Laufs ERSETZEN statt verschmelzen: Mit
 * `merge: true` blieben Felder eines früheren Laufs stehen (22.10.: das
 * „2 Käufe" vom Vortag stand neben „veraltet"). `mergeFields` tauscht den
 * Teilbaum komplett und lässt die anderen Läufe unberührt.
 */
function standSchreiben(teil: 'abend' | 'morgen' | 'krypto', wert: Record<string, unknown>): Promise<unknown> {
  return getFirestore().doc('meta/umkehr').set({ [teil]: wert }, { mergeFields: [teil] });
}

async function toreFuer(
  k: FirebaseFirestore.QueryDocumentSnapshot,
  now: Date,
): Promise<{ clamped: Strategy; handel: string | null; einstieg: string | null }> {
  const roh = k.get('settings.strategy') as Strategy;
  const clamped = clampStrategyRisk(structuredClone(roh));
  const t = kontoTore(k, clamped, now);
  if (await nurAusstiege(k.id, roh)) return { clamped, handel: t.handel, einstieg: 'live_verriegelt' };
  // PDT gilt nicht: Die Umkehr hält über Nacht, ein Kauf plant keinen Daytrade.
  return { clamped, handel: t.handel, einstieg: t.einstieg === 'pdt_schutz' ? null : t.einstieg };
}

/* ── Abendlauf (Börse) ──────────────────────────────────────────────────── */

export async function runUmkehrAbend(now = new Date()): Promise<{ konten: number; signale: number; symbole: number; fehlend: number; ohneDaten?: boolean }> {
  await umstellungEinmal(now).catch((err: unknown) => logger.warn('Umkehr-Umstellung gescheitert', err));
  const konten = await umkehrKonten();
  const boerse = (s: string): boolean => !istKrypto(s);

  const gehalten = new Map<string, Map<string, Position>>();
  const extra = new Set<string>();
  for (const k of konten) {
    const ps = await k.ref.collection('positions').get();
    const m = new Map(ps.docs.map((d) => [d.id, d.data() as Position]));
    gehalten.set(k.id, m);
    for (const [sym, p] of m) if (umkehrBesitz(p) && boerse(sym)) extra.add(sym);
  }
  const universum = umkehrUniversum('boerse');
  const symbole = [...new Set([...universum, ...extra])];
  const kerzen = await ladeKerzen(symbole, now);
  const fehlend = symbole.length - kerzen.size;
  const signale = signaleAus(kerzen, universum);
  // Plan-Kennung: letzter Aktien-Kerzentag (SPY) — an Feiertagen der Vortag.
  const tag = kerzen.get('SPY')?.at(-1)?.date;
  /* Ohne SPY-Kerze ist der Kerzentag unbekannt. Die Wanduhr als Ersatz
   * stempelte einen Plan aus alten oder fehlenden Kursen mit dem heutigen
   * Tag, und der Morgen hielte ihn für aktuell. Nichts schreiben: Der
   * vorhandene Plan bleibt älter, der Morgen holt ihn nach. */
  if (!tag) {
    logger.warn('Umkehr-Abendlauf: keine SPY-Kerze — Kerzentag unbekannt, kein Plan geschrieben');
    return { konten: 0, signale: 0, symbole: symbole.length, fehlend, ohneDaten: true };
  }

  let geplant = 0;
  /* Öffentliche Zählung (20.11.): wie viele Konten überhaupt einen Kauf
   * planen und warum Signale verworfen wurden — Summen über die Konten,
   * keine Kontodaten. */
  let kontenMitKauf = 0;
  let geplanteKaeufe = 0;
  const verworfen = leerVerworfen();
  for (const k of konten) {
    try {
      const planRef = k.ref.collection('meta').doc('umkehrPlan');
      const alt = (await planRef.get()).data() as UmkehrPlan | undefined;
      // Yahoo ließ die jüngste Kerze aus: Der vorhandene Plan ist neuer.
      if (planUeberholt(alt, tag)) continue;
      // Derselbe Kerzentag ist schon gehandelt (Deploy-Anstoß vor 16:00 ET
      // rechnet auf gestrigen Kerzen): nicht mit ausgefuehrtAm = null
      // überschreiben, sonst handelte der nächste Morgen ihn ein zweites Mal.
      if (alt?.tag === tag && alt.ausgefuehrtAm) continue;
      const { clamped } = await toreFuer(k, now);
      const pos = gehalten.get(k.id) ?? new Map<string, Position>();
      const plan = kontoPlan(pos, signale, ausstiegeAus(pos, kerzen, boerse), umkehrParameterFuer(null).maxPositionen, klasseErlaubt(clamped));
      const voll: UmkehrPlan = { tag, erstelltAt: now.toISOString(), ...plan, ausgefuehrtAm: null };
      await planRef.set(voll);
      geplant += 1;
      if (plan.kaufen.length > 0) kontenMitKauf += 1;
      geplanteKaeufe += plan.kaufen.length;
      for (const g of Object.keys(verworfen) as Array<keyof PlanVerworfen>) verworfen[g] += plan.verworfen[g];
    } catch (err) {
      logger.warn(`Umkehr-Abendlauf: Konto ${k.id} übersprungen`, err);
    }
  }

  /* Den Stand des Tages nicht mit Nullen überschreiben (Red-Team 20.11.):
   * Jeder Deploy stößt den Abendlauf an. Ist der Kerzentag schon gehandelt,
   * überspringt die Schleife oben alle Konten — geplant 0, verworfen 0 —
   * und die Diagnose des echten Laufs wäre weg. Dieselbe Regel wie
   * `kryptoStandErsetzen`. */
  const standAlt = (await getFirestore().doc('meta/umkehr').get()).get('abend') as { tag?: unknown } | undefined;
  if (!abendStandErsetzen(standAlt, tag, geplant)) {
    logger.info(`Umkehr-Abendlauf: Kerzentag ${tag} schon gehandelt oder überholt (Stand: ${String(standAlt?.tag ?? 'keiner')}) — Stand bleibt`);
    return { konten: 0, signale: signale.length, symbole: symbole.length, fehlend };
  }
  // Öffentlicher Stand: Signale sind Marktinformation (Katalog-Symbole),
  // keine Kontodaten — Anzahlen und die Kandidatenliste, keine Positionen.
  await standSchreiben('abend', {
    at: now.toISOString(),
    tag,
    konten: geplant,
    symbole: symbole.length,
    fehlend,
    signale: [...signale].sort((a, b) => a.rsi - b.rsi).slice(0, 30).map((s) => ({ symbol: s.symbol, rsi: s.rsi })),
    signaleN: signale.length,
    // Summen über die Konten — erst ab der Konten-Schwelle (Red-Team): Bei
    // einem einzelnen Konto ließe sich aus Gründen + öffentlichen Kursen
    // auf dessen Depot schließen.
    ...(geplant >= PLAN_SUMMEN_MIN_KONTEN ? { kontenMitKauf, geplanteKaeufe, verworfen } : {}),
  });
  logger.info(
    `Umkehr-Abendlauf: ${signale.length} Signal(e), ${geplant} Konto/Konten geplant (${kontenMitKauf} mit Kauf, ${geplanteKaeufe} Käufe), ${fehlend} ohne Kurse — verworfen ${JSON.stringify(verworfen)}`,
  );
  return { konten: geplant, signale: signale.length, symbole: symbole.length, fehlend };
}

/* ── Morgenlauf (Börse) ─────────────────────────────────────────────────── */

/** Letzter abgeschlossener Aktien-Kerzentag (SPY) zum Zeitpunkt `now`. */
async function letzterHandelstag(now: Date): Promise<string | null> {
  const snap = await getMarketSnapshot('SPY', '1mo');
  return kerzenFuerSignal('etf_regions', snap.bars, now.getTime()).at(-1)?.date ?? null;
}

/**
 * Muss der Morgen den Abendplan nachholen? (pur) Nur, wenn der Plan ÄLTER
 * ist als der letzte abgeschlossene Handelstag. Ist er jünger, fehlt die
 * Kerze gerade bei Yahoo — der vorhandene Plan ist der richtige (23.12.).
 */
export function planNachholenNoetig(abendTag: string | null | undefined, letzterTag: string | null): boolean {
  return letzterTag !== null && (!abendTag || abendTag < letzterTag);
}

/** Abendplan nachholen, wenn er für den letzten abgeschlossenen Handelstag fehlt. */
async function abendNachholen(now: Date): Promise<boolean> {
  const abendTag = (await getFirestore().doc('meta/umkehr').get()).get('abend.tag') as string | undefined;
  const letzter = await letzterHandelstag(now);
  if (!planNachholenNoetig(abendTag, letzter)) return false;
  logger.warn(`Umkehr-Morgenlauf: Abendplan fehlt für ${letzter} (vorhanden: ${abendTag ?? 'keiner'}) — wird jetzt gerechnet`);
  await runUmkehrAbend(now);
  return true;
}

export async function runUmkehrMorgen(now = new Date()): Promise<{ konten: number; kaeufe: number; verkaeufe: number; grund?: string }> {
  if ((await boersenOffen(now.getTime())) === false) {
    logger.info('Umkehr-Morgenlauf: Börse zu (Feiertag) — Plan bleibt bis morgen');
    return { konten: 0, kaeufe: 0, verkaeufe: 0, grund: 'boerse_zu' };
  }
  const heute = kerzenTag('stocks_us', now.getTime());
  /* Nachholen (21.10.): Der planmäßige Abendlauf 16:45 ET hinterließ keine
   * Spur — der Morgen hätte den Plan vom Vortag (schon ausgeführt) gesehen
   * und nichts gehandelt. Deshalb prüft der Morgen selbst, ob ein Plan für
   * den letzten ABGESCHLOSSENEN Handelstag existiert, und rechnet ihn sonst
   * jetzt: Um 09:35 ET ist die gestrige Kerze sicher final, die heutige
   * schneidet `kerzenFuerSignal` ab — Signal am Schluss t, Kauf zur
   * Eröffnung t+1, genau wie die Rückrechnung. */
  const nachgeholt = await abendNachholen(now).catch((err: unknown) => {
    logger.warn('Umkehr-Morgenlauf: Plan-Nachholen gescheitert', err);
    return false;
  });
  let kaeufe = 0;
  let verkaeufe = 0;
  let bearbeitet = 0;
  const ohne = leerOhneKauf();
  const verkaufFehl: Record<string, number> = {};
  const anteile: KapitalAnteile[] = [];
  for (const k of await umkehrKonten()) {
    try {
      const planRef = k.ref.collection('meta').doc('umkehrPlan');
      const plan = (await planRef.get()).data() as UmkehrPlan | undefined;
      if (!planFrisch(plan, now)) continue;
      // Jeder Plan genau EINMAL (Red-Team M1): Fällt ein Abendlauf aus, darf
      // der gestrige Plan nicht ein zweites Mal kaufen — auf einem Signal,
      // das 2–4 Tage alt ist, oder in eine gerade gebremste Position zurück.
      if (plan.ausgefuehrtAm) continue;
      const tore = await toreFuer(k, now);
      if (tore.handel) {
        logger.info(`Umkehr-Morgenlauf ${k.id}: übersprungen — ${tore.handel}`);
        continue;
      }
      // Stempel VOR dem Handel: Bricht der Lauf mitten im Konto ab, kauft
      // ein Neustart nicht doppelt (Doppelkauf-Sperre und Order-Kennung
      // decken den Rest).
      await planRef.set({ ausgefuehrtAm: heute, ausgefuehrtAt: now.toISOString(), einstiegGesperrt: tore.einstieg ?? null }, { merge: true });
      const r = await fuehreAus(k, tore.clamped, tore.einstieg, plan.verkaufen, plan.kaufen, `umk-${plan.tag}`, now, plan.reserve ?? []);
      kaeufe += r.kaeufe;
      verkaeufe += r.verkaeufe;
      summiereOhne(ohne, r.ohne);
      for (const [g, n] of Object.entries(r.verkaufFehl)) zaehleGrund(verkaufFehl, g, n);
      if (r.anteile) anteile.push(r.anteile);
      bearbeitet += 1;
    } catch (err) {
      if (err instanceof KeineKurse) {
        // Nichts gehandelt — Stempel zurück, der nächste Lauf darf den Plan noch ausführen.
        await k.ref.collection('meta').doc('umkehrPlan').set({ ausgefuehrtAm: null }, { merge: true }).catch(() => undefined);
      }
      logger.warn(`Umkehr-Morgenlauf: Konto ${k.id} übersprungen`, err);
    }
  }
  const rund = (x: number | null): number | null => (x === null ? null : Math.round(x * 10) / 10);
  await standSchreiben('morgen', {
    at: now.toISOString(),
    konten: bearbeitet,
    kaeufe,
    verkaeufe,
    verkaufAbgelehnt: verkaufStand(verkaufFehl),
    ohneKauf: ohne,
    planNachgeholt: nachgeholt,
    // Anonym: nur Mediane über die Konten mit Kaufabsicht (23.10.).
    kapital: {
      n: anteile.length,
      bargeldMedianPct: rund(median(anteile.map((a) => a.bargeld))),
      altbestandMedianPct: rund(median(anteile.map((a) => a.altbestand))),
      sockelMedianPct: rund(median(anteile.map((a) => a.sockel))),
    },
  });
  logger.info(`Umkehr-Morgenlauf: ${bearbeitet} Konto/Konten, ${kaeufe} Kauf/Käufe, ${verkaeufe} Verkauf/Verkäufe`);
  return { konten: bearbeitet, kaeufe, verkaeufe };
}

/**
 * Welche Ausstiege des Morgenplans sind noch offen (pur)? Nur Umkehr-
 * Positionen, und keine, die erst nach dem Plan eröffnet wurde — die gehört
 * einem neuen Signal.
 */
export function offeneAusstiege<T extends { symbol: string }>(
  verkaufen: readonly T[],
  positionen: ReadonlyMap<string, Position>,
  planErstelltAt: string,
): T[] {
  return verkaufen.filter((v) => {
    const p = positionen.get(v.symbol);
    return p !== undefined && umkehrBesitz(p) && !(Date.parse(p.openedAt) > Date.parse(planErstelltAt));
  });
}

/**
 * Ausstiege nachholen (02.01.2027): Scheitert ein Verkauf um 09:35 ET (Stop
 * noch nicht storniert, kein Kurs, Broker weg), kam der nächste Versuch erst
 * am folgenden Morgen — und nur, wenn das Signal dann noch anlag. Der
 * Kryptolauf holt Ausstiege seit 10.11. nach, hier dasselbe für die Börse.
 * NUR Verkäufe: Käufe gehören zur Eröffnung, nicht 35 Minuten dahinter. Die
 * Order-Kennung eines Ausstiegs hängt an der Position, eine Wiederholung
 * verkauft also nie doppelt.
 */
export async function runUmkehrNachholung(now = new Date()): Promise<{ offen: number; verkaeufe: number }> {
  if ((await boersenOffen(now.getTime())) === false) return { offen: 0, verkaeufe: 0 };
  let offen = 0;
  let verkaeufe = 0;
  for (const k of await umkehrKonten()) {
    try {
      const plan = (await k.ref.collection('meta').doc('umkehrPlan').get()).data() as UmkehrPlan | undefined;
      if (!planFrisch(plan, now) || plan.verkaufen.length === 0) continue;
      // Nur der Plan von HEUTE: Fiel der Abendlauf aus, läge hier noch der
      // schon gehandelte von gestern — dessen Signal gilt nicht mehr.
      if (plan.ausgefuehrtAm && plan.ausgefuehrtAm !== kerzenTag('stocks_us', now.getTime())) continue;
      const tore = await toreFuer(k, now);
      if (tore.handel) continue;
      const ps = await k.ref.collection('positions').get();
      const faellig = offeneAusstiege(plan.verkaufen, new Map(ps.docs.map((d) => [d.id, d.data() as Position])), plan.erstelltAt);
      if (faellig.length === 0) continue;
      offen += faellig.length;
      verkaeufe += (await fuehreAus(k, tore.clamped, tore.einstieg, faellig, [], `umk-${plan.tag}`, now)).verkaeufe;
    } catch (err) {
      logger.warn(`Umkehr-Nachholung: Konto ${k.id} übersprungen`, err);
    }
  }
  if (offen > 0) logger.info(`Umkehr-Nachholung: ${verkaeufe} von ${offen} offenen Ausstiegen ausgeführt`);
  return { offen, verkaeufe };
}

/* ── Kryptolauf (täglich, direkt nach Schluss der UTC-Kerze) ─────────────── */

export async function runUmkehrKrypto(now = new Date()): Promise<{ konten: number; signale: number; kaeufe: number; verkaeufe: number; ohneDaten?: boolean }> {
  const db = getFirestore();
  const konten = await umkehrKonten();
  const krypto = (s: string): boolean => istKrypto(s);
  const gehalten = new Map<string, Map<string, Position>>();
  const extra = new Set<string>();
  for (const k of konten) {
    const ps = await k.ref.collection('positions').get();
    const m = new Map(ps.docs.map((d) => [d.id, d.data() as Position]));
    gehalten.set(k.id, m);
    for (const [sym, p] of m) if (umkehrBesitz(p) && krypto(sym)) extra.add(sym);
  }
  const universum = umkehrUniversum('krypto');
  const kerzen = await ladeKerzen([...new Set([...universum, ...extra])], now);
  const signale = signaleAus(kerzen, universum);
  // Kennung: der gerade geschlossene UTC-Tag (letzte abgeschlossene Kerze).
  const tag = kerzen.get('BTC-USD')?.at(-1)?.date ?? '';
  if (!kryptoKerzeFrisch(tag, now.getTime())) {
    const soll = kerzenTag('crypto', now.getTime() - 86_400_000);
    logger.info(`Umkehr-Kryptolauf: jüngste Kerze ${tag || 'fehlt'} statt ${soll} — kein Handel, nächster Versuch`);
    await standSchreiben('krypto', { at: now.toISOString(), tag, soll, veraltet: true });
    return { konten: 0, signale: 0, kaeufe: 0, verkaeufe: 0, ohneDaten: true };
  }

  let kaeufe = 0;
  let verkaeufe = 0;
  let bearbeitet = 0;
  const ohne = leerOhneKauf();
  const verkaufFehl: Record<string, number> = {};
  const abrutschen: number[] = [];
  /** Nachgeholte Ausstiege schon gestempelter Konten (s. u.). */
  let nachVersucht = 0;
  let nachVerkauft = 0;
  const nachFehl: Record<string, number> = {};
  for (const k of konten) {
    try {
      const stand = k.ref.collection('meta').doc('umkehrKrypto');
      const schonHeute = (await stand.get()).get('tag') === tag; // KÄUFE je UTC-Tag genau einmal
      const tore = await toreFuer(k, now);
      if (tore.handel) continue;
      const pos = gehalten.get(k.id) ?? new Map<string, Position>();
      if (schonHeute) {
        /* AUSSTIEGE nachholen (10.11.): Der Tagesstempel gilt den Käufen.
         * Ein Ausstieg, der im ersten Versuch scheiterte (Broker lehnt ab,
         * kein Kurs), wartete sonst bis zum nächsten Tag — ein Exit darf
         * nie an einem Stempel hängen. Die Order-Kennung eines Ausstiegs
         * ist positionsstabil (`auftragsLauf`), eine Wiederholung verkauft
         * also nie doppelt. */
        const offen = [...ausstiegeAus(pos, kerzen, krypto)].map(([symbol, grund]) => ({ symbol, grund }));
        if (offen.length === 0) continue;
        nachVersucht += offen.length;
        // Eigener Fang: Der äußere setzt bei Kursausfall den Tagesstempel
        // zurück — hier dürfte das die KÄUFE des Tages wiederholen.
        const r = await fuehreAus(k, tore.clamped, tore.einstieg, offen, [], `umk-${tag}`, now).catch((err: unknown) => {
          logger.warn(`Umkehr-Kryptolauf: Ausstiege ${k.id} nicht nachgeholt`, err);
          return null;
        });
        if (r === null) {
          zaehleGrund(nachFehl, 'lauf_fehler', offen.length);
          continue;
        }
        nachVerkauft += r.verkaeufe;
        for (const [g, n] of Object.entries(r.verkaufFehl)) zaehleGrund(nachFehl, g, n);
        continue;
      }
      await stand.set({ tag, at: now.toISOString() });
      const plan = kontoPlan(pos, signale, ausstiegeAus(pos, kerzen, krypto), umkehrParameterFuer('crypto').maxPositionen, klasseErlaubt(tore.clamped));
      const r = await fuehreAus(k, tore.clamped, tore.einstieg, plan.verkaufen, plan.kaufen, `umk-${tag}`, now, plan.reserve);
      kaeufe += r.kaeufe;
      verkaeufe += r.verkaeufe;
      summiereOhne(ohne, r.ohne);
      for (const [g, n] of Object.entries(r.verkaufFehl)) zaehleGrund(verkaufFehl, g, n);
      abrutschen.push(...r.abrutschen);
      bearbeitet += 1;
    } catch (err) {
      if (err instanceof KeineKurse) {
        await k.ref.collection('meta').doc('umkehrKrypto').set({ tag: null }, { merge: true }).catch(() => undefined);
      }
      logger.warn(`Umkehr-Kryptolauf: Konto ${k.id} übersprungen`, err);
    }
  }
  const alt = (await db.doc('meta/umkehr').get()).get('krypto') as { tag?: unknown; veraltet?: unknown } | undefined;
  // Nachgeholte Ausstiege gehören in BEIDE Stände (Red-Team 10.11.): Gibt es
  // im selben Lauf neue und gestempelte Konten, fielen sie sonst heraus.
  verkaeufe += nachVerkauft;
  for (const [g, n] of Object.entries(nachFehl)) zaehleGrund(verkaufFehl, g, n);
  if (kryptoStandErsetzen(alt, tag, bearbeitet)) {
    await standSchreiben('krypto', {
      at: now.toISOString(),
      tag,
      konten: bearbeitet,
      kaeufe,
      verkaeufe,
      verkaufAbgelehnt: verkaufStand(verkaufFehl),
      ohneKauf: ohne,
      veraltet: false,
      signale: signale.map((s) => ({ symbol: s.symbol, rsi: s.rsi })),
      abrutschen: abrutschStat(abrutschen),
    });
  } else if (nachVersucht > 0) {
    // Nur die Ausstiegs-Zahlen des Tages fortschreiben; Käufe, Signale und
    // Abrutschen des handelnden Laufs bleiben, wie sie sind.
    const bisher = (alt ?? {}) as Record<string, unknown>;
    await standSchreiben('krypto', {
      ...bisher,
      at: now.toISOString(),
      verkaeufe: (typeof bisher['verkaeufe'] === 'number' ? bisher['verkaeufe'] : 0) + nachVerkauft,
      // Der Nachhol-Zweig versucht JEDEN noch offenen Ausstieg erneut — sein
      // Ergebnis ist der aktuelle Stand der offenen Ausstiege, kein Zuwachs.
      verkaufAbgelehnt: verkaufStand(nachFehl),
    });
  }
  logger.info(`Umkehr-Kryptolauf: ${signale.length} Signal(e), ${kaeufe} Kauf/Käufe, ${verkaeufe} Verkauf/Verkäufe`);
  return { konten: bearbeitet, signale: signale.length, kaeufe, verkaeufe };
}

/* Optionen je Lauf ausgeschrieben (nicht per Spread): Der Tresor-Wächter
 * liest je onSchedule-Block, ob BROKER_MASTER_KEY gebunden ist.
 *
 * Speicher (22.10., gemessen): Der Abendlauf brach am 21. und 22.10.
 * planmäßig und bei Deploy-Anstößen mit „Memory limit of 512 MiB exceeded
 * with 517–595 MiB used" ab — gelegentlich lief er knapp durch. Abend und
 * Morgen (der den Abend nachholt) bekommen 1 GiB; der Kryptolauf lädt nur
 * ~13 Coins und blieb darunter. */
export const umkehrAbend = onSchedule(
  { schedule: '45 16 * * 1-5', timeZone: 'America/New_York', retryCount: 0, timeoutSeconds: 540, memory: '1GiB', secrets: ['BROKER_MASTER_KEY'] },
  async () => {
    await mitStempel('umkehrAbend', () => runUmkehrAbend());
  },
);

export const umkehrMorgen = onSchedule(
  { schedule: '35 9 * * 1-5', timeZone: 'America/New_York', retryCount: 0, timeoutSeconds: 540, memory: '1GiB', secrets: ['BROKER_MASTER_KEY'] },
  async () => {
    await mitStempel('umkehrMorgen', () => runUmkehrMorgen());
  },
);

/** Zweite Gelegenheit für Ausstiege, 35 Minuten nach dem Morgenlauf. */
export const umkehrNachholung = onSchedule(
  { schedule: '10 10 * * 1-5', timeZone: 'America/New_York', retryCount: 0, timeoutSeconds: 540, memory: '512MiB', secrets: ['BROKER_MASTER_KEY'] },
  async () => {
    await mitStempel('umkehrNachholung', () => runUmkehrNachholung());
  },
);

export const umkehrKrypto = onSchedule(
  // Versuche alle zwei Stunden bis 14:10 UTC: Yahoo lieferte die
  // Vortageskerze am 22.10. selbst um 04:10 UTC noch nicht, mittags schon.
  // Gehandelt wird beim ersten frischen Versuch, je UTC-Tag nur einmal.
  { schedule: '10 0-14/2 * * *', timeZone: 'UTC', retryCount: 0, timeoutSeconds: 540, memory: '512MiB', secrets: ['BROKER_MASTER_KEY'] },
  async () => {
    await mitStempel('umkehrKrypto', () => runUmkehrKrypto());
  },
);
