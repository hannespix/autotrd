/**
 * scanMarket — der zentrale Marktdaten-Scan (MILESTONES M2).
 *
 * Läuft alle 5 min via Cloud Scheduler, respektiert den US-Marktzeiten-Gate
 * (Port von reference/deploy/run_scan.sh: Mo–Fr 09:30–16:00 ET) und schreibt
 * geteilte Daten idempotent nach market/{symbol}/** — einmal für ALLE User
 * (ARCHITECTURE §2). Doc-IDs sind fachliche Schlüssel (Datum, Scan-Minute).
 *
 * Schreibdisziplin: Bars werden beim ersten Scan eines Symbols backgefüllt
 * (Marker `barsBackfilledAt` am Symbol-Doc), danach nur noch der letzte Bar
 * pro Scan — sonst wären es ~70 Writes je Symbol alle 5 Minuten.
 */

import { FieldPath, FieldValue, getFirestore } from 'firebase-admin/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { logger } from 'firebase-functions/v2';
import {
  CATALOG,
  CLASS_LABELS,
  DEFAULT_STRATEGY,
  allSymbols,
  classify,
  clusterHasRoom,
  costGate,
  shortFinanzierungPct,
  DEFAULT_MARGIN_RATE,
  effectiveLeverage,
  addiereSchatten,
  bestimmeSignalTyp,
  bewerteSchattenSignal,
  leseSchattenSignal,
  pruefeHalteSlot,
  pruefeTagSlot,
  tagSlotAktion,
  werteSchattenAus,
  type SchattenAuswertung,
  type SchattenBeitrag,
  type SchattenKlasse,
  BAR_MINUTES,
  captureForClass,
  sessionMinutesForClass,
  wirksameEinfangquote,
  wirksameMindesthalte,
  klemmeGewicht,
  feeRateForClass,
  roundtripFeeRateForClass,
  isTradable,
  MAX_WATCHLIST,
  stopDistancePct,
  isStrategy,
  exitUmbauPlan,
  EXIT_UMBAU_STAND,
  marginState,
  newsVeto,
  PROFIL_KLASSEN,
  fundamentalBefund,
  fundamentalSchattenTag,
  shadowSentSign,
  NEWS_TTL_SEC,
  budgetTag,
  KI_GUELTIG_STUNDEN,
  kiSignaleAus,
  kiStimme,
  lexikonStimme,
  mitStimmen,
  kiGroessenFaktor,
  kiGewicht,
  KI_GEWICHT_BUCKET,
  KI_EINSTIEG_MAX_MIN,
  marketOpenForClass,
  kiVeto,
  kiUebersteuertNewsVeto,
  kiPositionsAktion,
  type KiGenutzt,
  type KiSignal,
  bucketKey,
  kanteJeRegime,
  type RegimeKante,
  bucketVerdict,
  DEFAULT_CORE_PCT,
  KONFLUENZ_NUR_MESSUNG,
  convictionFactor,
  marketRegime,
  regimeEntryBlocked,
  regimeCooldownMin,
  regimeGroessenFaktor,
  SEITWAERTS_COOLDOWN_FAKTOR,
  SEITWAERTS_COOLDOWN_MIN,
  leverageChance,
  calendarReading,
  signalSignature,
  type BucketStat,
  type MarketRegime,
  type PositioningState,
  positionValue,
  pdtEinstiegGesperrt,
  pruefeBreaker,
  notbremsenExit,
  resolveName,
  resolveRisk,
  type NewsSnapshot,
  type Position,
  type Strategy,
  type StrategyDoc,
  sizingSchatten,
  fasseSizingSchatten,
  type SizingSchatten,
  type SizingSchattenSumme,
  kennzahlenFelder,
  absageMerken,
  absagenFeld,
  type AbsageGrund,
  type AbsageMerk,
  type AbsageZahlen,
  umkehrBesitz,
} from '../../../shared/src/index.js';
import { atrPct } from '../../../shared/src/index.js';
import { EMULATOR_TRIGGER_OPTS } from '../core/appcheck.js';
import { aktualisiereBoersenUhr, boersenOffen, offenMitUhr } from '../core/marktUhr.js';
import { computeIndicatorSnapshot, computeSignal } from '../core/engine.js';
import {
  executePaperTrade,
  bucheUnverbuchteFills,
  bucheOffeneOrders,
  fillSchonGebucht,
  executeTrade,
  kapitalDeckel,
  merkeUnbookedFill,
  riskExitReason,
  type MarginBudget,
} from '../core/broker.js';
import { abgleichFuerKonto } from '../core/brokerAbgleich.js';
import { ladeUniversumSymbole } from '../core/universumLeser.js';
import { raeumeWaisen } from '../core/brokerBindung.js';
import { brokerVerbindung } from '../core/orderRouting.js';
import { heileSchutz, pflegeSchutz } from '../core/schutzStop.js';
import { nurAusstiege } from '../core/liveGate.js';
import { accessLevelOf, mayTrade } from '../core/access.js';
import {
  applyPredictionVote,
  buildRuleContext,
  clampLeverage,
  clampStrategyRisk,
  cooldownActive,
  decideTree,
  maxOpenPositions,
  minHoldActive,
  minuteOfDayEt,
  predictionVote,
  shadowEquity,
  shadowTrade,
  type ShadowBook,
} from '../core/rulesTrading.js';
import { accuracyWeightedVote, resetLaeuft } from '../../../shared/src/index.js';
import { runForecast, runIntradayForecast, type LiveForecast } from '../core/forecaster.js';
import { fetchNewsSnapshot } from '../core/news.js';
import { evaluateIntradayDue } from './evalForecasts.js';
import { stepFleet, type FleetState } from '../core/tuneFleet.js';
import { flottenAuswahl, ladeTunePriors } from './autoTune.js';
import {
  DEEP_BACKFILL_V,
  chunkBarsByYear,
  getDeepDailyBars,
  getIntradayBars,
  getMarketSnapshot,
  getQuickQuote,
  getSparkBatch,
  type SparkQuote,
} from '../core/marketData.js';
import { ohneSplitKurse } from '../core/splitKurse.js';

/**
 * Der Handelstag in New Yorker Zeit, als `YYYY-MM-DD`.
 *
 * ── Der Audit-Befund vom 11.08. ───────────────────────────────────────────
 *
 * Die Verlust-Notbremse merkt sich in `risk.breakerAusgeloestAm`, dass sie
 * heute schon ausgelöst hat, und `pruefeBreaker` hält sie deshalb gesperrt.
 * `circuitBreaker.ts` sagt dazu ausdrücklich: „Einmal ausgelöst, bleibt sie
 * ausgelöst — bis jemand sie ausdrücklich zurücksetzt." Genau dafür gibt es
 * `resetBreaker`.
 *
 * Verglichen wurde aber gegen `now.toISOString().slice(0, 10)` — den
 * UTC-Kalendertag, während der Handelstag in New York liegt. Die Abfolge:
 *
 *   17:15 ET  `snapshotEquity` setzt `vortagEquity` und löscht den Marker.
 *   18:30 ET  Krypto-Absturz, Grenze gerissen, Einstiege gesperrt.
 *   20:00 ET  = 00:00 UTC. `heuteIso` springt auf den nächsten Tag, der
 *             Marker trägt noch den vorigen ⇒ `bereitsAusgeloest` wird
 *             `false`.
 *   danach    Hat sich die Equity etwas erholt, gibt `pruefeBreaker` frei.
 *
 * Das Konto handelt dann rund fünfzehn Stunden vor dem nächsten regulären
 * Reset wieder, obwohl die Bremse ausgelöst war und niemand sie entriegelt
 * hat. Krypto läuft durch, der Fall ist also nicht theoretisch. Im Winter
 * verschiebt sich die Lücke auf 19:00 ET — dieselbe Regel feuerte je nach
 * Jahreszeit eine Stunde versetzt.
 *
 * Dass die Bremse sich am Tageswechsel überhaupt selbst löst, ist gewollt.
 * Falsch war die GRENZE. Der Rest des Scans rechnet Marktzeiten längst über
 * `Intl` mit `America/New_York`; hier fehlte es.
 *
 * Beide Seiten des Vergleichs laufen durch diese Funktion, deshalb bleibt
 * das gespeicherte Format ein unveränderter ISO-Zeitstempel — keine
 * Migration, kein Bestandsdokument wird ungültig.
 */
export function handelstagET(zeit: Date): string {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(zeit);
  const teil = (t: string): string => p.find((x) => x.type === t)?.value ?? '';
  return `${teil('year')}-${teil('month')}-${teil('day')}`;
}

/**
 * Hat die Notbremse an DEMSELBEN Handelstag schon ausgelöst?
 *
 * `null`/fehlend heißt „nie ausgelöst"; ein unlesbarer Zeitstempel gilt
 * bewusst als ausgelöst — im Zweifel gesperrt lassen, nicht freigeben.
 */
export function breakerHeuteAusgeloest(marker: unknown, jetzt: Date): boolean {
  if (typeof marker !== 'string' || marker === '') return false;
  const t = Date.parse(marker);
  if (!Number.isFinite(t)) return true;
  return handelstagET(new Date(t)) === handelstagET(jetzt);
}

/** Mo–Fr, 09:30 ≤ t < 16:00 in America/New_York (Port des run_scan.sh-Gates). */
export function isUsMarketOpen(now: Date = new Date()): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const weekday = get('weekday');
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const hm = parseInt(get('hour'), 10) * 100 + parseInt(get('minute'), 10);
  return hm >= 930 && hm < 1600;
}

/**
 * Stand des Katalogs in `meta/universe`.
 *
 * ERHÖHEN, wenn sich der Katalog ändert. Ohne diese Zahl wäre der Seed
 * „einmal und nie wieder" — und genau das war er bis zum 10.08.:
 *
 *   `if ((await ref.get()).exists) return;`
 *
 * Das Dokument in Produktion stammte damit aus der ersten Woche. Nach der
 * Alpaca-Ausrichtung hätte die ENGINE den neuen Katalog benutzt (er steht im
 * Code), die OBERFLÄCHE aber weiter den alten aus Firestore — der Picker und
 * die Markt-Übersicht lesen `meta/universe`. Der Nutzer hätte Devisen,
 * Futures und SAP.DE gesehen, alle mit eingefrorenen Kursen, weil der Scan
 * sie nicht mehr versorgt. Ein Symbol anzubieten, das die Engine nicht kennt,
 * ist schlimmer als es wegzulassen.
 *
 *   V1 (bis 09.08.) 165 Symbole, inkl. Devisen, Futures, Auslandsaktien.
 *   V2 (10.08.)     Alpaca-Universum: 132 Symbole, davon 130 orderbar.
 */
export const UNIVERSE_V = 2;

/** meta/universe seeden (Katalog als Array-of-Maps — Firestore erlaubt keine
 *  verschachtelten Arrays). Idempotent, aber versionsbewusst. */
async function seedUniverse(): Promise<void> {
  const db = getFirestore();
  const ref = db.doc('meta/universe');
  const vorher = await ref.get();
  if (vorher.exists && vorher.get('v') === UNIVERSE_V) return;
  const classes: Record<string, unknown> = {};
  for (const [cls, groups] of Object.entries(CATALOG)) {
    classes[cls] = {
      label: CLASS_LABELS[cls] ?? cls,
      groups: Object.fromEntries(
        Object.entries(groups).map(([g, entries]) => [
          g,
          entries.map(([symbol, name]) => ({ symbol, name })),
        ]),
      ),
    };
  }
  /* VOLLES `set`, kein `merge`: Beim Versionswechsel müssen entfernte Klassen
   * wirklich verschwinden. Mit `merge` überlebten `forex` und `commodities`
   * als Karteileichen — dieselbe Falle wie beim Rückschau-Zustandsdoc. */
  await ref.set({ classes, v: UNIVERSE_V, seededAt: new Date().toISOString() });
  logger.info(`meta/universe geseedet (v${UNIVERSE_V}, ${Object.keys(classes).length} Klassen)`);
}

export interface ScanResult {
  scanId: string;
  scanned: string[];
  errors: Record<string, string>;
  trades: number;
  skipped?: string;
}

/** In-Memory-Marktbild eines Scans: 1 Fetch pro Symbol, N User-Auswertungen. */
interface SymbolData {
  closes: number[];
  price: number;
  forecast: LiveForecast | null;
  /** ATR(14) in Prozent des Kurses — Basis volatilitätsadaptiver Stops (MA6). */
  atrPct?: number | null;
  /** Task 19 Teil 2c: Gewinntermin/Liquidität/Kleinstwert — Schatten, blockt nichts. */
  fundamental?: ReturnType<typeof fundamentalBefund> | null;
  /** 5-min-Closes (~5 Handelstage) — Signal-Basis im 'intraday'-Zeitrahmen
   *  (Owner 26.07.: „Tradefrequenz deutlich erhöhen"). */
  closes5m?: number[];
  /** Kurzfrist-Prognose (nächste Stunde) in % — Forecast-Stimme im
   *  'intraday'-Zeitrahmen (die Tages-Prognose passt dort nicht). */
  intradayPct?: number | null;
  /** News-Lage (Veto-Grundlage + Sentiment-Schatten) — null = keine Daten. */
  news?: NewsSnapshot | null;
}

/** Signal-Quelle je Zeitrahmen: 5-min-Closes, wenn gewünscht UND vorhanden
 *  (mind. ~35 Bars für RSI/MACD-Anlauf), sonst Tages-Closes als Fallback. */
export function signalCloses(data: SymbolData, timeframe: 'daily' | 'intraday'): number[] {
  if (timeframe === 'intraday' && (data.closes5m?.length ?? 0) >= 35) return data.closes5m!;
  return data.closes;
}

/**
 * Auto-Trading pro User (MILESTONES M4): Für jeden User mit
 * `settings.strategy.engine.running === true` werden die Signale gegen SEINE
 * Strategie-Parameter neu ausgewertet (Indikator-Mathe in-memory, keine
 * weiteren Fetches) und Paper-Trades transaktional ausgeführt; danach
 * Stop-Loss/Take-Profit über die offenen Positionen.
 */
/**
 * Was an der Einstiegs-Prüfung passiert ist — landet im Heartbeat.
 *
 * Drei Ablehnungen und, genauso wichtig, EINE Durchlassung: Die
 * Kostenschwelle lässt bewusst durch, wenn keine ATR vorliegt (ein Datenloch
 * darf die Engine nicht still abschalten). Ohne diesen Zähler ist
 * `unter_kosten: 0` zweideutig — es kann „prüft und findet alles lohnend"
 * heißen oder „konnte gar nicht prüfen". Genau diese Zweideutigkeit stand am
 * 28.07. im Heartbeat, und sie machte die wichtigste Änderung des Tages
 * unbeurteilbar.
 *
 * Der Feldname sagt deshalb ausdrücklich DURCHGELASSEN. Eine Pass-Zahl unter
 * dem Namen einer Block-Zahl zu führen wäre derselbe Fehler in neu.
 */
export interface EntryGateStats {
  /** Wie viele Einstiegs-Entscheidungen überhaupt geprüft wurden. Ohne diese
   *  Bezugsgröße hat „14 blockiert" keine Aussagekraft — 14 von 15 ist etwas
   *  völlig anderes als 14 von 400. */
  geprueft: number;
  /** Abgelehnt: Symbol ist bei keinem Broker kaufbar. */
  nicht_handelbar: number;
  /** Abgelehnt: Korrelationsblock bereits voll. */
  cluster_voll: number;
  /** Abgelehnt: frisches hartes News-Ereignis (Gap-Risiko) — News-Rückkehr 29.07. */
  news_veto: number;
  /** Abgelehnt: gegengeprüftes KI-Urteil GEGEN die Einstiegsrichtung
   *  (KI-Kaskade Stufe 2b, 06.10.) — das richtungsbewusste Veto. */
  ki_veto: number;
  /** Abgelehnt: erwartete Bewegung unter der Kostenschwelle. */
  unter_kosten: number;
  /** Schatten (04.08.): Was die Kanten-Fassung ZUSÄTZLICH blocken würde. */
  kante_wuerde_blocken: number;
  /** Abgelehnt: SHORT, dessen Hürde erst MIT der Leihe (shortFinanzierungPct)
   *  reißt — die Basis-Hürde hätte durchgelassen (Hebel 3, 15.08.). Getrennt
   *  von `unter_kosten`, damit die Wirkung der Leihe je Lauf messbar bleibt. */
  short_zins_blockt: number;
  /** Klassen-Regler auf 0 — der Schatten misst weiter. */
  klasse_aus: number;
  /** Abgelehnt: Tages-Notbremse ausgelöst (M12). Zählt je gesperrtem Konto,
   *  nicht je Symbol — die Bremse ist eine Konto-Entscheidung. */
  breaker_aktiv: number;
  /** Einstiege gesperrt, weil Buch und Broker-Depot auseinanderlaufen (M13). */
  abgleich_drift: number;
  /** Abgelehnt: Für dieses Symbol weichen Buch und Broker-Depot ab (Drift-
   *  Paket 08.10.) — meist ein Rest, der nur beim Broker liegt. Ein Kauf
   *  würde beim Broker mit dem Rest verschmelzen, ein Leerverkauf fremde
   *  Stücke verkaufen; beides verwischt die Besitzgrenze. Je Symbol. */
  fremdbestand: number;
  /** Einstiege pausiert: drei Daytrades unter 25.000 $ (PDT-Bremse, 05.10.). Je Konto. */
  pdt_schutz: number;
  /** DURCHGELASSEN, obwohl die Kostenschwelle nicht prüfen konnte (keine
   *  ATR). Steht diese Zahl hoch, ist die Schwelle faktisch abgeschaltet. */
  ohne_atr_durchgelassen: number;
  /** Geblockt vom selbstlernenden Steckbrief-Filter. SCHARF seit 02.08.
   *  (Owner: „alle Konten im Minus — können wir das ändern???"): Die
   *  Schatten-Phase (31.07.) hat ihre Beweislast erfüllt — der Steckbrief
   *  crypto|intraday|bollinger+rsi|short|trend stand bei n=70, 6 Gewinnern,
   *  t=−9,0; JEDER Intraday-Steckbrief war negativ. Blockiert wird nur, was
   *  die eigene Historie mit n≥30 und t≤−1,5 als Verlust-Sorte ausweist
   *  (bucketVerdict); Exits und manuelle Trades bleiben immer frei. */
  filter_blockiert: number;
  /** Abgelehnt: SHORT im Aufwärtstrend (Regime-Ampel Stufe 2, 04.08.).
   *  Die vier Short-Steckbriefe im Trend standen zusammen bei 112 Trades
   *  mit 8 Gewinnern — die Zahl hier zeigt, wie oft die Regel greift. */
  regime_gegen_trend: number;
  /** Abgelehnt: Stress-Regime, gar keine neuen Einstiege. */
  regime_stress: number;
  /** Wie oft die HEBEL-AMPEL einen Großeinsatz freigegeben hat (04.08.).
   *  Erwartungsgemäß selten — sie verlangt fünf unabhängige Bestätigungen
   *  gleichzeitig. Steht sie dauerhaft auf 0, ist der Hebel faktisch aus;
   *  steht sie hoch, ist eine Bedingung wirkungslos geworden. */
  hebel_frei: number;
  /* ── Die drei stillen Bremsen (Kapital-Panel 21.08., Hebel 1) ──────────
   *
   * Owner-Befund: „meistens nur 1–2 aktive Positionen, das Bargeld arbeitet
   * zu wenig." Die Frage, WELCHE Bremse das verursacht, war nicht zu
   * beantworten: Positions-Deckel, Cooldown und Sockel-Besitzgrenze sind je
   * drei nackte `continue`-Zeilen ohne Zähler — ein Symbol, das an ihnen
   * scheitert, sieht im Heartbeat exakt aus wie ein Symbol ohne Signal.
   *
   * Diese drei Zahlen ändern NICHTS am Verhalten. Sie beantworten nach ein
   * paar Tagen die Frage, die das Red-Team an den Anfang gestellt hat:
   * Welche Bremse klemmt wirklich — und welche ist nur vermutet? */
  /** Abgelehnt: `maxOpenPositions` bereits erreicht. */
  pos_limit: number;
  /** Abgelehnt: Cooldown nach dem letzten Trade dieses Symbols läuft noch. */
  cooldown_aktiv: number;
  /** Abgelehnt: Symbol gehört dem Momentum-Sockel (Besitzgrenze). */
  sockel_besitz: number;
  /* ── Hebel 1a (22.08.): Was die GEMESSENE Einfangquote zusätzlich blockte ──
   *
   * Die Einfangquote ist die einzige klassen-scharfe Stellschraube der
   * Kostenhürde — und sie ist eine Konstante aus EINER Messwoche. Ihr
   * eigener Quelltext sagt seit dem 04.08., sie „gehört aus der laufenden
   * Attribution nachgeführt statt hier gepflegt", und `captureLearning.ts`
   * rechnet diese Nachführung seit dem 11.08. auch aus.
   *
   * Angekommen ist sie nie: Der Herzschlag BERICHTET die gemessene Quote
   * (`einfangquoten`), das Tor rechnet weiter mit der Konstante. Zwischen
   * Bericht und Wirkung lag also eine Lücke, die man dem Bericht nicht
   * ansieht — er liest sich, als würde die Zahl schon zählen.
   *
   * Diese Zahl schließt die Lücke ZUERST als Messung: Wie viele Einstiege
   * kämen heute durch, die mit der gemessenen Quote scheitern würden? Das
   * Verhalten bleibt unverändert, bis diese Zahl über ein paar Tage zeigt,
   * was das Scharfschalten kosten würde. */
  quote_wuerde_blocken: number;
  /* ── Task 19 Teil 2c (08.10.): Fundamental-Schatten ──────────────────
   *
   * Drei Zähler, dieselbe Buchführung wie `quote_wuerde_blocken`: nur
   * Einstiege, die das scharfe Kosten-Tor DURCHLÄSST. Sie blocken nichts;
   * sie beziffern, was ein Gewinntermin-Veto (≤ 2 Kalendertage vor den
   * Zahlen), ein Liquiditätsboden (Ø-Tagesumsatz < 2 Mio USD) und eine
   * Kleinstwert-Grenze (Marktkap < 300 Mio USD) kosten würden. Ob daraus
   * ein Tor wird, entscheidet die realisierte Kante dieser Einstiege. */
  gewinntermin_wuerde_blocken: number;
  illiquide_wuerde_blocken: number;
  kleinstwert_wuerde_blocken: number;
}

/**
 * Konten-Zähler je Scan (Owner-Fund 02.08.: „10 Stunden später immer noch
 * kein Trade").
 *
 * Ob ein Konto am Handel teilnimmt, entscheiden vier stille continue-Zeilen —
 * und ein übersprungenes Konto sieht von außen exakt aus wie ein ruhiger
 * Markt. Der Fall vom 02.08. war live nicht diagnostizierbar: Ohne Zugriff
 * auf die Firestore-Konsole ließ sich nicht sagen, ob das neue Konto noch
 * auf der Freischaltung wartete oder schlicht kein Signal bekam. Diese
 * Zähler beantworten genau das aus dem öffentlichen Heartbeat — als Summen,
 * ohne Konto-Bezug, denn meta/health darf keine sensiblen Daten tragen.
 */
export interface KontenStats {
  /** Konten mit `engine.running == true` — die Grundgesamtheit des Scans. */
  laufend: number;
  /** Haben den Handelspfad durchlaufen (Exits + Einstiegs-Prüfung). */
  gehandelt: number;
  /** Übersprungen: Zugangsstufe 'pending' — wartet auf die Freischaltung
   *  durch den Betreiber. Steht hier dauerhaft eine Zahl > 0, während ein
   *  User „Engine an" meldet, ist DAS die Antwort. */
  wartet_freischaltung: number;
  /** Übersprungen: Zugangsstufe 'blocked'. */
  gesperrt: number;
  /** Übersprungen: Momentum-Wallet — gehört momentumRun, nicht dem Scan. */
  momentum: number;
  /** Übersprungen: Strategie fehlt oder ist nicht lesbar (Schema-Bruch). */
  ohne_strategie: number;
  /** Übersprungen: Broker-Modus nicht 'paper' (M14-Verriegelung). */
  live_verriegelt: number;
  /**
   * Übersprungen: Auf diesem Konto läuft gerade ein Reset (Befund 11.08.).
   *
   * Steht hier dauerhaft eine Zahl > 0, hängt ein Reset — der Marker
   * verfällt nach `RESET_SPERRE_MIN` Minuten, eine Zahl über mehrere Scans
   * hinweg wäre also ein Hinweis, kein Normalzustand.
   */
  reset_laeuft: number;
}

/**
 * Was die KI-Kaskade in DIESEM Scan bewirkt hat (Stufe 2b, 06.10.) — über
 * alle Konten summiert, landet als `ki` im Herzschlag.
 *
 * Dieselbe Lehre wie bei den Toren: Eine Wirkung, die nicht gezählt wird,
 * ist von „wirkt nicht" nicht zu unterscheiden. Steht `lage` hoch und
 * bleiben alle übrigen Zahlen auf 0, liegen Urteile vor, aber keines
 * erreicht den Handel — genau der Befund, den Stufe 3 als Alarm braucht.
 */
export interface KiLaufStats {
  /** Symbole mit gültigem, gegengeprüftem Richtungs-Urteil (je Scan, nicht je Konto). */
  lage: number;
  /** Ist das KI-Budget heute erschöpft (Lexikon-Rückfall aktiv)? */
  budgetErschoepft: boolean;
  /** Konten mit abgeschalteter KI (signals.kiNachrichten = false). */
  kontenAus: number;
  /** Einstiege, an denen eine KI-Stimme mitgewirkt hat. */
  einstiege: number;
  /** Davon NUR durch die KI zustande gekommen (Probegröße). */
  probe: number;
  /** Einstiege mit Lexikon-Rückfall-Stimme. */
  lexikon: number;
  /** Blinde Lexikon-Vetos, die ein gegengeprüftes Urteil über dasselbe
   *  Ereignis an der Sperrprüfung aufgehoben hat (der Einstieg kann danach
   *  noch an einem anderen Tor scheitern). */
  vetoAufgehoben: number;
  /** Ausstiege `ki_news`. */
  verkauft: number;
  /** Gesetzte bzw. nachgezogene KI-Stops. */
  stops: number;
  /** Gewicht der KI-Stimme aus der gemessenen Wirkung (Stufe 3; 1 = wie 2b). */
  gewicht: number;
}

/**
 * Broker-Anbindung im Scan (M13) — vier Zahlen, die eine Frage beantworten:
 * Kommt das Order-Routing überhaupt bis zum Broker?
 *
 * Das Motiv ist Nachweisbarkeit ohne Konto-Bezug. `meta/health` ist
 * öffentlich lesbar und darf deshalb nichts über einzelne Nutzer verraten —
 * aggregierte Zahlen verraten nichts und belegen trotzdem, dass die
 * Verbindung im Scan-Pfad greift. Ohne sie wäre „läuft" von „findet den
 * Schlüssel nicht" nicht zu unterscheiden, und beides sähe im Heartbeat
 * gleich aus: Stille.
 */
/**
 * Rückstand der Fill-Nachbuchung über alle Konten eines Laufs.
 *
 * Vorher gab es diese Zahlen nirgends: Der Erfolgsfall ging in ein Log, der
 * Rückstand in gar nichts. Eine Heilung, die seit Tagen nichts mehr bucht,
 * war von einer ohne Arbeit nicht zu unterscheiden — das war der Kern des
 * Owner-Funds vom 21.08. („5 Trades nicht registriert").
 */
export interface NachbuchungsLauf {
  /** Erfolgreich nachgebuchte Fills. */
  gebucht: number;
  /** Danach noch offene Einträge (Untergrenze bei sehr langen Listen). */
  offen: number;
  /** Davon aufgegeben — Fall für die Übernahme, nicht für die Heilung. */
  steckt: number;
  /** Auf wie vielen Konten etwas feststeckt. */
  konten: number;
  /** Nachlauf offener Orders (08.10.): in diesem Lauf nachgebuchte Fills. */
  nachlaufGebucht: number;
  /** Vermerke, die danach noch offen sind. */
  nachlaufOffen: number;
}

export interface BrokerStats {
  /** Konten mit hinterlegter Verbindung, für die der Abgleich lief. */
  verbunden: number;
  /** Buch und Depot stimmen überein. */
  sauber: number;
  /** Abweichung gefunden (beide Richtungen zusammen). */
  drift: number;
  /**
   * Konten mit FEHLbestand — das Buch hält mehr als der Broker.
   *
   * Die einzige Zahl dieser Gruppe, die etwas bedeutet. Nur sie sperrt
   * Einstiege, und nur sie heißt, dass die Engine mit Stücken rechnet, die
   * es nicht gibt.
   */
  fehlbestand: number;
  /**
   * Konten mit FREMDbestand — beim Broker liegt mehr als im Buch.
   *
   * Harmlos und erwartbar: Wer sein Konto verbindet, darf dort weiter selbst
   * handeln. Getrennt gezählt, weil `drift` allein im Betrieb falsch gelesen
   * wurde (10.08.: „drift 2, sauber 0" sah nach zwei kaputten Konten aus,
   * während `abgleich_drift` im selben Dokument bei 0 stand — beide Konten
   * waren also in Ordnung, und niemand konnte das den zwei Zahlen ansehen,
   * ohne den Code zu lesen).
   */
  fremdbestand: number;
  /** Davon mit einem Leerverkauf, den das Buch gar nicht kennt — den sichert niemand ab. */
  shortOhneBuch: number;
  /** Broker nicht erreichbar — sperrt NICHT, wird aber gezählt. */
  fehler: number;
}

/**
 * Das `variants`-Feld bauen, das die Schatten-Flotte schreibt.
 *
 * ── Warum das nicht einfach `state` ist ───────────────────────────────────
 *
 * `stepFleet` räumt Varianten aus dem Speicher-Objekt, die es nicht mehr
 * gibt (Achse geändert, Basis verschoben). Geschrieben wird mit
 * `set(…, { merge: true })`, und Firestore merged Maps FELDWEISE: Ein
 * Schlüssel, der im geschriebenen Objekt fehlt, bleibt im Dokument stehen.
 * Das Aufräumen wirkte deshalb nur im Arbeitsspeicher — im Dokument
 * sammelte sich jede je gefahrene Variante mit bis zu 400 `pnls` plus Buch.
 *
 * Irgendwann reißt die 1-MB-Grenze. Der Schreibvorgang scheitert dann, und
 * der `catch` um die Flotte schluckt ihn als `logger.warn` — die
 * Selbstoptimierung dieses Kontos stünde ab da dauerhaft still, ohne dass
 * eine Kennzahl es zeigt.
 *
 * `FieldValue.delete()` ist der einzige Weg, einem merge-Schreibvorgang zu
 * sagen: „Dieser Schlüssel soll WEG." In einer verschachtelten Map ist das
 * ausdrücklich erlaubt (`rules-test/fleetMerge.rules.test.ts` belegt beide
 * Hälften am Emulator: ohne Sentinel bleibt der Schlüssel, mit Sentinel geht
 * er).
 */
export function fleetSchreibfeld(
  state: FleetState,
  entfernt: readonly string[],
): Record<string, unknown> {
  const feld: Record<string, unknown> = { ...state };
  for (const id of entfernt) {
    // Eine Kennung, die stepFleet als entfernt meldet UND gleichzeitig im
    // Zustand steht, gäbe es nur bei einem Fehler dort. Dann lieber
    // behalten als löschen: Ein überflüssiges Dokumentfeld kostet Platz,
    // ein gelöschtes Buch kostet Messdaten.
    if (id in state) continue;
    feld[id] = FieldValue.delete();
  }
  return feld;
}

async function executeUserTrades(
  marketData: Map<string, SymbolData>,
  regime: MarketRegime,
  /**
   * Lauf-Kennung des Scans (M13) — wird zur `client_order_id` beim Broker.
   * Sie hängt bewusst am LAUF und nicht an der Uhr: Ein wiederholter Scan
   * derselben Minute trägt dieselbe Kennung, und Alpaca weist die doppelte
   * Order ab, statt eine zweite Position zu eröffnen.
   */
  scanId: string,
  /**
   * Gemessene Einfangquoten je Klasse aus dem HALTE-Schatten (Hebel 1a).
   *
   * Bewusst die haltedauer-gerechte Reihe und nicht die Fünf-Minuten-Reihe:
   * Das Tor rechnet die erwartete Bewegung über die Mindesthaltedauer hoch
   * (bei Krypto 2 880 Minuten). Eine Quote, die über fünf Minuten gemessen
   * wurde, gegen diese Rechnung zu halten, wäre derselbe Kategorienfehler,
   * den der Halte-Schatten am 17.08. behoben hat.
   *
   * Leeres Objekt ⇒ keine Messung ⇒ `wirksameEinfangquote` fällt auf die
   * Konstante zurück, und der Schattenzähler bleibt bei 0.
   */
  quotenStand: Record<string, SchattenAuswertung>,
): Promise<{
  executed: number;
  gate: EntryGateStats;
  ki: KiLaufStats;
  /** Hebel 2, Messung: Kante je Regime aus den Steckbriefen dieses Laufs. */
  regimeKante: Record<string, RegimeKante>;
  konten: KontenStats;
  broker: BrokerStats;
  /** Sizing-Schatten über ALLE Konten dieses Laufs (Hebel 2, 21.08.). */
  sizing: SizingSchattenSumme;
  /** Rückstand der Fill-Nachbuchung über alle Konten (Owner-Fund 21.08.). */
  nachbuchung: NachbuchungsLauf;
}> {
  const db = getFirestore();
  let executed = 0;
  /* Sammelt die Sizing-Schatten ALLER Konten des Laufs. Der Sammler je
   * Konto (`schattenZeilen`) leert sich mit jedem Konto — diese Liste
   * hier ist die Grundlage der Freigabe-Entscheidung. */
  const sizingAlle: SizingSchatten[] = [];
  const broker: BrokerStats = {
    verbunden: 0,
    sauber: 0,
    drift: 0,
    fehlbestand: 0,
    fremdbestand: 0,
    shortOhneBuch: 0,
    fehler: 0,
  };
  // Ein abgelehnter Einstieg ist ein Nicht-Ereignis und damit unsichtbar.
  // Genau deshalb wird er gezählt: Ein Filter, der zu scharf steht und ALLES
  // blockt, sähe im Log exakt aus wie ein ruhiger Markt.
  const gate: EntryGateStats = {
    geprueft: 0,
    nicht_handelbar: 0,
    cluster_voll: 0,
    news_veto: 0,
    ki_veto: 0,
    unter_kosten: 0,
    kante_wuerde_blocken: 0,
    short_zins_blockt: 0,
    klasse_aus: 0,
    breaker_aktiv: 0,
    abgleich_drift: 0,
    fremdbestand: 0,
    pdt_schutz: 0,
    ohne_atr_durchgelassen: 0,
    filter_blockiert: 0,
    regime_gegen_trend: 0,
    regime_stress: 0,
    hebel_frei: 0,
    pos_limit: 0,
    cooldown_aktiv: 0,
    sockel_besitz: 0,
    quote_wuerde_blocken: 0,
    gewinntermin_wuerde_blocken: 0,
    illiquide_wuerde_blocken: 0,
    kleinstwert_wuerde_blocken: 0,
  };
  /* Rückstand der Nachbuchung, über alle Konten summiert. `steckt` ist die
   * Zahl, auf die es ankommt: Einträge, die die Heilung aufgegeben hat und
   * die nur noch die Übernahme auflöst. `konten` zählt, auf wie vielen
   * Büchern so etwas liegt — eine 1 bei 200 Konten liest sich anders als
   * eine 40. */
  const nachbuchungLauf: NachbuchungsLauf = { gebucht: 0, offen: 0, steckt: 0, konten: 0, nachlaufGebucht: 0, nachlaufOffen: 0 };
  const konten: KontenStats = {
    laufend: 0,
    gehandelt: 0,
    wartet_freischaltung: 0,
    gesperrt: 0,
    momentum: 0,
    ohne_strategie: 0,
    reset_laeuft: 0,
    live_verriegelt: 0,
  };
  const users = await db
    .collection('users')
    .where('settings.strategy.engine.running', '==', true)
    .get();
  konten.laufend = users.size;

  // Beweislast-Umkehr (Owner-Direktive 28.07.): Das Stimmgewicht der Prognose
  // hängt an ihrer REALISIERTEN Trefferquote — einmal je Scan gelesen, für
  // alle User angewandt. Der User konfiguriert das Basisgewicht; ob die
  // Prognose es führen darf, entscheidet die Evidenz. Je Zeitbasis die
  // passende Statistik: 5-min-Signale werden von der Kurzfrist-Prognose
  // gestimmt, Tages-Signale von der Tages-Prognose — die Trefferquote der
  // einen sagt nichts über die andere.
  type FcStats = { scored?: number | undefined; dirAccuracy?: number | null | undefined } | null;
  let fcDaily: FcStats = null;
  let fcIntraday: FcStats = null;
  try {
    const [d, i] = await Promise.all([
      db.doc('meta/forecastStats').get(),
      db.doc('meta/forecastStatsIntraday').get(),
    ]);
    fcDaily = {
      scored: d.get('scored') as number | undefined,
      dirAccuracy: d.get('dirAccuracy') as number | null | undefined,
    };
    fcIntraday = {
      scored: i.get('scored') as number | undefined,
      dirAccuracy: i.get('dirAccuracy') as number | null | undefined,
    };
  } catch {
    // nicht lesbar = keine Evidenz — accuracyWeightedVote(null) ⇒ Stimme 0
  }

  // Steckbrief-Statistik des Trade-Filters — einmal je Scan gelesen; seit
  // 02.08. blockt sie Einstiege nachweislicher Verlust-Sorten (s.
  // EntryGateStats.filter_blockiert). Nicht lesbar ⇒ leere Statistik ⇒
  // bucketVerdict blockt nichts; der Handel fällt also sicher auf.
  let filterBuckets: Record<string, BucketStat> = {};
  try {
    filterBuckets =
      ((await db.doc('meta/tradeFilter').get()).get('buckets') as Record<string, BucketStat> | undefined) ?? {};
  } catch {
    // s. o.
  }

  // Positionierungs-Zustände des letzten Tageslaufs (04.08.) — einmal je
  // Scan gelesen, ausschließlich für die HEBEL-Ampel. Fehlt das Dokument
  // oder ist der Feed ausgefallen, bleibt die Map leer; die Ampel wertet
  // Unbekanntes bewusst NICHT als Gegenargument, sonst hinge der Hebel an
  // der Erreichbarkeit einer fremden Börse.
  const positionierung = new Map<string, PositioningState>();
  try {
    const auf = (await db.doc('meta/positioning').get()).get('auffaellig') as
      | Record<string, { state?: PositioningState }>
      | undefined;
    for (const [sym, r] of Object.entries(auf ?? {})) {
      if (r?.state) positionierung.set(sym, r.state);
    }
  } catch {
    // s. o. — eine Schatten-Messung darf den Handel nie blockieren.
  }

  // KI-Lage (KI-Kaskade Stufe 2b, 06.10.) — EINMAL je Scan gelesen, für
  // alle Konten: je Symbol das jüngste gültige Urteil der letzten
  // KI_GUELTIG_STUNDEN. Nur Urteile, deren `decidedAt` VOR diesem Scan
  // liegt (kiSignaleAus, kein Lookahead). Nicht lesbar ⇒ leere Lage ⇒ kein
  // KI-Einfluss: Die Engine handelt dann exakt wie vor Stufe 2b — ein
  // Ausfall der KI darf sie weder lähmen noch zu Ausstiegen treiben.
  let kiLage = new Map<string, KiSignal>();
  // Ist das KI-Budget HEUTE (ET-Tag) aufgebraucht? Nur dann zählt das
  // Lexikon-Sentiment ersatzweise mit halbem Gewicht (Owner 05.10.).
  let kiBudgetErschoepft = false;
  // Stufe 3: Gewicht der KI-Stimme aus meta/kiStats (nur `wirksam`); nicht
  // lesbar ⇒ 1 ⇒ exakt Stufe 2b.
  let kiGewichtFaktor = 1;
  try {
    const kiJetzt = Date.now();
    const [urteile, kiStand, kiStats] = await Promise.all([
      // decidedAt ≥ firstSeenAt: Wer ab dem Sehen höchstens KI_GUELTIG_STUNDEN
      // alt ist, hat auch ein decidedAt im Fenster. `select` lädt nur, was
      // die Regeln lesen (Speicher des Scans, Naht-Prüfung 06.10.).
      db.collection('kiUrteile')
        .where('decidedAt', '>=', new Date(kiJetzt - KI_GUELTIG_STUNDEN * 3_600_000).toISOString())
        .select(
          'newsId', 'symbol', 'richtung', 'handlungsfaehig', 'staerke', 'eingepreist', 'stufe',
          'decidedAt', 'firstSeenAt', 'publishedAt', 'pruefung.kurskontext.gesehen',
        )
        .get(),
      db.doc('meta/kiNachrichten').get(),
      db.doc('meta/kiStats').get(),
    ]);
    kiLage = kiSignaleAus(urteile.docs.map((d) => d.data()), kiJetzt);
    kiBudgetErschoepft = kiStand.get('budgetErreichtTag') === budgetTag(new Date(kiJetzt));
    // DERSELBE Bucket wie der Bewertungslauf (Naht-Befund 08.10.: der Scan las
    // `faelle.wirksam`, geschrieben wird `wirksam_long` — das Gewicht wäre
    // immer 1 geblieben). Die Konstante hält beide Seiten zusammen.
    kiGewichtFaktor = kiGewicht(
      kiStats.get(`faelle.${KI_GEWICHT_BUCKET}`) as { n?: number; treffer?: number; nettoSum?: number } | undefined,
    );
  } catch (err) {
    logger.warn('Scan: KI-Lage nicht lesbar — Handel ohne KI-Einfluss', err);
  }
  // Urteile, für die der Scan eine Einstiegsstimme abgegeben hat — der
  // Bewertungslauf (Stufe 3) zählt nur diese als „wirksam".
  const kiGestimmt = new Set<string>();
  const kiLauf: KiLaufStats = {
    // Nur Urteile, die JETZT handeln KÖNNEN: gegengeprüft, mit Richtung,
    // jünger als das Einstiegsfenster und Markt der Klasse offen (Red-Team
    // 08.10., B5 — sonst zählte ein Urteil nach Börsenschluss sechs Stunden
    // „Lage" und der Untätigkeits-Alarm maß die Konstruktion, kein Versagen).
    lage: [...kiLage.values()].filter(
      (s) =>
        s.handlungsfaehig
        && s.richtung !== 'neutral'
        && Date.now() - Date.parse(s.firstSeenAt) <= KI_EINSTIEG_MAX_MIN * 60_000
        && marketOpenForClass(classify(s.symbol), new Date()),
    ).length,
    budgetErschoepft: kiBudgetErschoepft,
    kontenAus: 0,
    einstiege: 0,
    probe: 0,
    lexikon: 0,
    vetoAufgehoben: 0,
    verkauft: 0,
    stops: 0,
    gewicht: kiGewichtFaktor,
  };

  // Kollektives Vorwissen für die Tuner-Flotte — EINMAL je Lauf, für alle
  // Konten (Audit 13.08., K-7): Scan und autoTune müssen DIESELBEN sechs
  // Varianten wählen, sonst bewertet der Tuner Varianten ohne Schattenkonto
  // und die lokale Selbstverbesserung friert ein, sobald das Kollektiv
  // etwas gelernt hat.
  const tunePriors = await ladeTunePriors();

  /** Absage-Schreibvorgänge aller Konten (Task 21) — am Laufende gemeinsam abgewartet. */
  const absagenSchreiben: Promise<unknown>[] = [];
  for (const userDoc of users.docs) {
    const uid = userDoc.id;
    const strategy = userDoc.get('settings.strategy') as Strategy | undefined;
    if (!strategy || !isStrategy(strategy)) {
      konten.ohne_strategie += 1;
      continue;
    }

    // ── Exit-Umbau (MX, Owner-Go 09.08.) ────────────────────────────────
    // Läuft genau einmal je Konto und hebt die Ausstiegs-Bremsen auf den
    // neuen Standard; die Begründung samt Kelly-Rechnung steht bei
    // `exitUmbauPlan` in shared/strategy.ts. Hier, nicht im Tageslauf, weil
    // die Wirkung sofort einsetzen soll — und vor der Signalauswertung,
    // damit schon DIESER Scan mit den neuen Werten rechnet.
    //
    // Fehlertolerant: Ein Schreibfehler darf keinen Scan kippen. Dann läuft
    // der Versuch beim nächsten Durchgang erneut, was folgenlos ist.
    const plan = exitUmbauPlan(strategy.engine, strategy.signals);
    // mayTrade-Wächter zusätzlich HIER (Befund 24.08., nicht nur bei der
    // eigentlichen Handelslogik weiter unten): Diese Migrations-Schreibung
    // bleibt als einzige set(merge) auf verschachtelte, dynamische Felder
    // stehen (Objekt-Spread über engineTeil — ein sauberer update()-Umbau
    // bräuchte eine Feld-für-Feld-Zerlegung). Blockierte/archivierte Konten
    // — die einzigen, die sich löschen lassen — überspringen den Schreib-
    // vorgang jetzt komplett, statt sich auf den weiter unten stehenden
    // resetLaeuft-Check zu verlassen, der diese frühe Stelle nicht deckt.
    if (plan && mayTrade(userDoc.data())) {
      // Sauber trennen: Haltedauern gehören zu `engine`, die Ausstiegs-
      // Konfluenz zu `signals`. Ein pauschales Spread über beide Zweige
      // legte `exitConfluence` zusätzlich unter `engine` ab, wo es niemand
      // liest — ein stiller Fehler, der erst auffiele, wenn jemand sich
      // über ein unbekanntes Feld im Dokument wundert.
      const { exitConfluence, ...engineTeil } = plan;
      try {
        await userDoc.ref.set(
          {
            settings: {
              strategy: {
                engine: { ...engineTeil, exitUmbauStand: EXIT_UMBAU_STAND },
                ...(exitConfluence !== undefined ? { signals: { exitConfluence } } : {}),
              },
            },
          },
          { merge: true },
        );
        // Auch im Speicher nachziehen, damit schon DIESER Scan mit den
        // neuen Werten rechnet statt erst der nächste.
        Object.assign(strategy.engine, engineTeil);
        if (exitConfluence !== undefined) strategy.signals.exitConfluence = exitConfluence;
        if (Object.keys(plan).length > 0) logger.info(`Exit-Umbau ${uid}: ${JSON.stringify(plan)}`);
      } catch (err) {
        logger.warn(`Exit-Umbau ${uid} fehlgeschlagen — Scan läuft weiter`, err);
      }
    }
    // Die Reife entscheidet mit (04.08.). Wichtig ist, was daraus FOLGT:
    // Ein Konto, dessen Schalter auf „live" steht, das aber die Kriterien
    // noch nicht erfüllt, gilt hier als Papierkonto und handelt ganz normal
    // weiter. Es MUSS weiterhandeln — Reife entsteht durch Trades, und ein
    // stillgelegtes Konto würde nie reif werden (siehe core/liveGate.ts).
    //
    // ── Audit-Fix K-1 (13.08.): kein `continue` mehr ──────────────────────
    //
    // Bis heute wurde ein wirklich lives Konto hier KOMPLETT übersprungen —
    // inklusive Risiko-Exits, Broker-Stop-Pflege, Trailing und Notbremse.
    // Die M14-Verriegelung sollte Einstiege sperren; sie verriegelte auch
    // die Ausstiege: Am ersten Live-Tag hätte niemand mehr die Stops
    // gezogen. Jetzt läuft das Konto normal durch den Scan, und die
    // Verriegelung sitzt dort, wo sie hingehört — als erster Grund in
    // `entrySperre`. Exits durchlaufen die Sperre nie (siehe deren Kopf).
    const liveVerriegelt = await nurAusstiege(uid, strategy);
    if (liveVerriegelt) konten.live_verriegelt += 1;
    // Gate VOR der Risiko-Klammer, damit beide Pfade (Signal + Ausführung)
    // dasselbe gedeckelte Gewicht sehen.
    strategy.signals = {
      ...strategy.signals,
      forecastWeight: accuracyWeightedVote(
        strategy.signals.forecastWeight,
        (strategy.signals.timeframe ?? 'intraday') === 'intraday' ? fcIntraday : fcDaily,
      ).weight,
    };
    // Zugangsstufe (Owner 26.07.): Nicht freigeschaltete Konten dürfen den
    // Schalter zwar umlegen — gehandelt wird für sie trotzdem nicht. Die
    // Prüfung sitzt hier und nicht in der Query, weil ein fehlendes Feld
    // (Bestandskonto) als freigeschaltet gilt und Firestore darauf nicht
    // filtern kann.
    if (!mayTrade(userDoc.data())) {
      if (accessLevelOf(userDoc.data()) === 'pending') konten.wartet_freischaltung += 1;
      else konten.gesperrt += 1;
      continue;
    }
    /* Läuft gerade ein Reset, bleibt dieses Konto diesen Scan über außen vor
     * (Audit-Befund 11.08.). Ein Trade mitten im Reset hinterlässt einen
     * Zustand, den hinterher niemand mehr auseinanderdividiert: eine
     * Position, deren Kauf-Trade schon im Archiv liegt, oder eine Abbuchung,
     * die der neue Startkontostand überschreibt.
     *
     * Ein Scan auszulassen kostet fünf Minuten Handelszeit. Die Alternative
     * kostet die Messgrundlage — und die ist genau das, was der Reset
     * herstellen soll. */
    if (resetLaeuft(userDoc.get('risk.resetLaeuftSeit'), new Date())) {
      konten.reset_laeuft += 1;
      continue;
    }
    // Momentum-Wallets gehören momentumRun (Hantel-Umbau 28.07.). Der Scan
    // fasst sie NICHT an — weder Einstieg noch Ausstieg. Täte er es, sähe er
    // eine Momentum-Position ohne Konfluenz-Signal und schlösse sie beim
    // nächsten Lauf; die Wochenstrategie käme nie über einen Tag hinaus.
    // Der Margin-Call im 1-Minuten-Puls greift weiter, denn er ist eine
    // Solvenzgrenze und keine Strategie-Entscheidung.
    if (strategy.engine.mode === 'momentum') {
      konten.momentum += 1;
      continue;
    }
    konten.gehandelt += 1;

    try {
      /* Unverbuchte Fills ZUERST nachbuchen (Audit 13.08., K-2b): Sie sind
       * echtes Depot ohne Buch — jede weitere Rechnung dieses Laufs (Cash,
       * Positionslimit, Exits) wäre sonst auf dem falschen Stand. Der
       * Normalfall ist eine leere Liste und genau ein Firestore-Read.
       * `strategy` statt `clamped` (das erst später entsteht): Die Buchung
       * eines BEREITS AUSGEFÜHRTEN Fills entscheidet nichts mehr — Menge
       * und Preis stehen fest, die Risiko-Klammer hätte nichts zu klemmen. */
      /* Nachlauf offener Orders (Drift-Paket 08.10.) VOR der Nachbuchung:
       * Was beim Broker seit dem letzten Lauf gefüllt hat, muss im Buch
       * stehen, BEVOR Positionen gelesen und Exits entschieden werden. */
      const nachlauf = await bucheOffeneOrders(uid, strategy).catch(
        () => ({ geprueft: 0, gebucht: 0, offen: 0 }),
      );
      nachbuchungLauf.nachlaufGebucht += nachlauf.gebucht;
      nachbuchungLauf.nachlaufOffen += nachlauf.offen;
      const nachbuchung = await bucheUnverbuchteFills(uid, strategy).catch(
        () => ({ gebucht: 0, offen: 0, steckt: 0 }),
      );
      if (nachbuchung.gebucht > 0) {
        logger.info(`Scan ${uid}: ${nachbuchung.gebucht} unverbuchte(r) Fill(s) nachgebucht`);
      }
      /* Der RÜCKSTAND ist die Nachricht, nicht der Erfolg (Owner-Fund
       * 21.08.). Bis dahin ging nur der Erfolgsfall in ein Log — eine
       * Heilung, die nichts mehr bucht, sah exakt aus wie eine, die nichts
       * zu tun hat. Beides steht jetzt im Herzschlag, ohne Konto-Bezug. */
      nachbuchungLauf.gebucht += nachbuchung.gebucht;
      nachbuchungLauf.offen += nachbuchung.offen;
      nachbuchungLauf.steckt += nachbuchung.steckt;
      if (nachbuchung.steckt > 0) nachbuchungLauf.konten += 1;

      const positionsSnap = await userDoc.ref.collection('positions').get();
      // BESITZGRENZE des Kern-Satelliten (04.08.): Sockel-Positionen gehören
      // dem Momentum-Lauf und werden hier vollständig ausgeblendet — kein
      // Exit, kein Trailing, und sie zählen nicht gegen maxOpenPositions.
      // Würde der Scan sie sehen, schlösse er sie beim nächsten Rauschen:
      // Er sähe eine Position ohne Konfluenz-Signal und verkaufte sie. Genau
      // das soll der Sockel nicht erleben — er lebt von Ruhe.
      // Dasselbe gilt für Positionen der KURZFRIST-UMKEHR (Task 34): Sie
      // gehören dem Tageslauf (umkehrLauf), der Scan fasst sie nicht an.
      const fremdGefuehrt = (p: Position): boolean => p.core === true || umkehrBesitz(p);
      const positions = new Map<string, Position>(
        positionsSnap.docs
          .map((d) => [d.id, d.data() as Position] as const)
          .filter(([, p]) => !fremdGefuehrt(p)),
      );
      // Ausgeblendet heißt NICHT „nicht vorhanden". Zwei Stellen müssen den
      // Sockel weiter sehen:
      //   1. Der Einstieg — sonst kauft die aktive Engine ein Symbol nach,
      //      das der Sockel schon hält; der Broker führte beide zu EINER
      //      Position zusammen, und die Besitzgrenze wäre verwischt.
      //   2. Das Klumpenrisiko — Sockel-Positionen sind echtes Marktrisiko,
      //      auch wenn sie eine andere Maschine führt.
      const coreSymbols = new Set(
        positionsSnap.docs.filter((d) => fremdGefuehrt(d.data() as Position)).map((d) => d.id),
      );
      const alleSymbole = (): string[] => [...positions.keys(), ...coreSymbols];
      // Risiko-Hülle GILT FÜR JEDEN TRADE dieses Users (Engine-Audit 26.07.):
      // Sie stand bisher erst weiter unten und deckte nur den Regelbaum-Pfad —
      // der Classic-Pfad kaufte mit ungeklammertem maxPositionPct, für den das
      // Schema kein Obergrenze kennt (100 % Einsatz wäre durchgegangen).
      const clamped = clampStrategyRisk(strategy);
      const now = new Date();
      // KI-Kaskade je Konto abschaltbar (signals.kiNachrichten, Owner 05.10.:
      // „auf allen angemeldeten", Schalter je Konto, fehlend = an). Aus ⇒
      // keine KI-Stimme, kein KI-Veto, keine KI-Ausstiege, kein Rückfall.
      const kiAn = clamped.signals.kiNachrichten !== false;
      if (!kiAn) kiLauf.kontenAus += 1;
      const kiFuer = (sym: string): KiSignal | undefined => (kiAn ? kiLage.get(sym) : undefined);
      // Je Symbol die letzte KI-Handlung auf diesem Konto ({newsId, at}) —
      // ein Ereignis, eine Handlung (Red-Team H3/R3). Ein Eintrag je Symbol,
      // wird überschrieben: wächst nicht über das Universum hinaus.
      const kiGenutzt: Record<string, unknown> = {
        ...((userDoc.get('kiGenutzt') as Record<string, unknown> | undefined) ?? {}),
      };
      // SOFORT schreiben, nicht erst mit den Cooldowns am Ende des Kontolaufs
      // (Red-Team R4): Wirft der Lauf danach, ginge der Vermerk sonst verloren
      // und dieselbe Meldung handelte im nächsten Scan erneut. Selten (nur bei
      // einer KI-Handlung) — der eine Schreibvorgang kostet nichts.
      const kiVerbrauchen = async (sym: string, newsId: string): Promise<void> => {
        const wert: KiGenutzt = { newsId, at: now.toISOString() };
        kiGenutzt[sym] = wert;
        await (userDoc.ref.update as (...a: unknown[]) => Promise<unknown>)(new FieldPath('kiGenutzt', sym), wert)
          .catch((err: unknown) => logger.warn(`kiGenutzt ${uid} ${sym} nicht geschrieben`, err));
      };

      /* Tages-Notbremse (M12 `core/risk.ts`).
       *
       * Der Stop-Loss schützt eine POSITION. Er hilft nicht gegen den Fall,
       * der Konten wirklich leert: viele kleine Verluste hintereinander,
       * jeder für sich regelkonform gestoppt. Bei 39 Symbolen im
       * 5-Minuten-Takt und ~24 % Trefferquote ist eine Verlustserie kein
       * Ausnahmefall.
       *
       * Die Bezugsgröße `risk.vortagEquity` schreibt der Tageslauf ans
       * User-Dokument — es ist damit schon gelesen und kostet keinen
       * zusätzlichen Read je Scan. Fehlt sie, greift die Bremse nicht: Ein
       * frisches Konto hat keinen Bezugspunkt, aber auch noch nichts
       * verloren.
       *
       * Ausgelöst wird DATUMSBASIERT vermerkt, nicht als Flag. Damit löst
       * sich die Sperre beim Tageswechsel auch dann, wenn der Tageslauf
       * ausfällt — und ein Ausfall des Tageslaufs sperrt kein Konto auf
       * Dauer aus.
       */
      const cashJetzt = (userDoc.get('wallet.paperBalance') as number | undefined) ?? 0;
      let positionsWert = 0;
      for (const d of positionsSnap.docs) {
        const p = d.data() as Position;
        positionsWert += positionValue(p, marketData.get(d.id)?.price ?? p.avgEntry);
      }
      const breaker = pruefeBreaker(
        {
          vortagEquity: (userDoc.get('risk.vortagEquity') as number | undefined) ?? 0,
          jetztEquity: cashJetzt + positionsWert,
          // Alter der Bezugsgröße (Audit-Befund 11.08.): Das Datum wurde
          // seit jeher mitgeschrieben und nie gelesen. Fällt der Tageslauf
          // aus, misst die Bremse einen Mehrtages-Verlust gegen eine
          // Tagesgrenze — sie sperrt dann zwar sicherheitshalber, aber der
          // Klartext behauptete „heute".
          vortagEquityAm: (userDoc.get('risk.vortagEquityAm') as string | undefined) ?? undefined,
          heute: handelstagET(now),
          // Handelstag in New York, nicht UTC (Audit-Befund 11.08.) —
          // Begründung bei `handelstagET`.
          bereitsAusgeloest: breakerHeuteAusgeloest(
            userDoc.get('risk.breakerAusgeloestAm'),
            now,
          ),
        },
        {
          dailyLossLimitPct: clamped.engine.dailyLossLimitPct,
          flattenOnBreach: clamped.engine.flattenOnBreach,
        },
      );
      if (!breaker.einstiegErlaubt) {
        gate.breaker_aktiv += 1;
        // Grund und Zahl mitschreiben: Eine Sperre ohne Begründung ist im
        // Nachhinein nicht von einem Ausfall zu unterscheiden.
        // update()+FieldPath je Feld statt set(merge) (Befund 24.08.): sonst
        // legte ein inzwischen gelöschtes Konto sich als Geister-Dok. ohne
        // accessLevel neu an (⇒ sofort wieder „approved"), und ein
        // Objekt-Literal unter `risk` würde Geschwisterfelder
        // (`resetLaeuftSeit`, `abgleich`) löschen.
        await userDoc.ref
          .update(
            new FieldPath('risk', 'breakerAusgeloestAm'), now.toISOString(),
            new FieldPath('risk', 'breakerGrund'), breaker.grund,
            new FieldPath('risk', 'breakerVerlustPct'), breaker.verlustPct,
          )
          .catch((err: unknown) => logger.warn(`Breaker-Vermerk ${uid}`, err));
      }

      /* Abgleich Buch ↔ Depot (M13).
       *
       * Läuft bei JEDEM Scan und nicht auf Knopfdruck: Ein Abgleich, den
       * jemand auslösen muss, findet genau dann nicht statt, wenn er
       * gebraucht wird. Bei Drift werden EINSTIEGE gesperrt — Exits nie,
       * denn ein Stop, der wegen einer Buchungsdifferenz nicht auslöst,
       * wäre gefährlicher als die Differenz selbst.
       *
       * Konten ohne hinterlegten Broker (der Normalfall) kosten hier genau
       * einen Firestore-Read und keinen HTTP-Aufruf. */
      const abgleichBefund = await abgleichFuerKonto(
        uid,
        positionsSnap.docs.map((d) => d.data() as Position),
        now,
        // Bisheriger Vermerk aus dem SCHON geladenen Doc — das
        // Verlaufsprotokoll kostet so keinen zweiten Read je Konto.
        userDoc.get('risk.abgleich') as
          | { status?: string; verlauf?: import('../core/brokerAbgleich.js').VerlaufEintrag[]; fehlbestand?: number; fremdbestand?: number }
          | undefined,
        /* Buch-Kontostand fuer den Kontoabgleich (12.08.).
         *
         * NUR der Cash ist hier belastbar. Fuer eine ehrliche Buch-Equity
         * braeuchte es aktuelle Kurse aller Positionen; die laedt der Scan
         * erst spaeter, und sie hier zu holen hiesse, dieselben Kurse ein
         * zweites Mal zu bezahlen — mit einem anderen Zeitstempel, was den
         * Vergleich um genau die Groessenordnung verrauschte, die er messen
         * soll. `positionValue` mit `avgEntry` waere noch schlechter: Das
         * ist der EINSTANDSwert, nicht der Marktwert; jede gelaufene
         * Position erzeugte damit eine Differenz, die es nicht gibt.
         *
         * Deshalb wird die Buch-Equity mit der Broker-Equity gleichgesetzt.
         * Der Equity-Teil des Vergleichs meldet dann nichts — bewusst: Eine
         * Kennzahl, die man nicht sauber erheben kann, soll schweigen und
         * nicht raten. Der Cash-Vergleich bleibt exakt, und er ist der,
         * an dem die Kapitaldecke haengt. */
        kontoStandFuerAbgleich(userDoc),
        // Nur hier (10.11.): Krypto-Gebührenabzüge im Buch angleichen — die
        // Admin-Prüfung misst mit derselben Funktion, schreibt aber kein Geld.
        { kryptoGebuehrAngleichen: true },
      );
      /* Krypto-Gebührenabzug (10.11.): Der Abgleich hat die Buchmenge in
       * Firestore an den Broker angeglichen — die Kopie dieses Laufs wurde
       * VORHER gelesen und zieht hier nach. Sonst verkaufte ein Ausstieg im
       * selben Lauf die alte, zu große Menge, und Alpaca lehnte ihn ab. */
      for (const g of abgleichBefund.angeglichen ?? []) {
        const p = positions.get(g.symbol);
        if (p) positions.set(g.symbol, { ...p, qty: g.menge });
      }
      // Symbole, die Buch und Broker verschieden führen (Drift-Paket 08.10.).
      const abweichSymbole = new Set(abgleichBefund.abweichungen.map((a) => a.symbol));
      if (abgleichBefund.zustand !== 'kein_broker') {
        broker.verbunden += 1;
        if (abgleichBefund.zustand === 'sauber') broker.sauber += 1;
        else if (abgleichBefund.zustand === 'drift') {
          broker.drift += 1;
          // Je Konto höchstens einmal gezählt — die Frage ist „wie viele
          // Konten sind betroffen", nicht „wie viele Symbole insgesamt".
          if (abgleichBefund.fehlbestand > 0) broker.fehlbestand += 1;
          if (abgleichBefund.fremdbestand > 0) broker.fremdbestand += 1;
          if (abgleichBefund.abweichungen.some((a) => a.eigeneMenge === 0 && a.brokerMenge < 0)) broker.shortOhneBuch += 1;
        } else broker.fehler += 1;
      }
      if (abgleichBefund.sperre) gate.abgleich_drift += 1;
      /* PDT-Bremse (05.10.): Ein vierter Daytrade unter 25.000 $ sperrt das
       * Konto beim Broker 90 Tage lang — und Alpacas Schutz lehnt dann die
       * Order ab, die der vierte wäre, auch einen Ausstieg. Deshalb pausieren
       * vorher die EINSTIEGE; Exits laufen unberührt weiter. */
      const heuteEt = handelstagET(now);
      // Sockel-Positionen zählen NICHT (Prüfbefund 05.10.): Sie halten über
      // Wochen; mitgezählt sperrte ein Sockel-Tag mit acht Käufen jedes kleine
      // Konto für den Rest des Tages.
      const heuteEroeffnet = positionsSnap.docs.filter((d) => {
        const p = d.data() as Position;
        return p.broker === true
          && p.core !== true
          && classify(d.id) !== 'crypto'
          && typeof p.openedAt === 'string'
          && handelstagET(new Date(p.openedAt)) === heuteEt;
      }).length;
      // Stand zu Beginn des Scans — Einstiege DIESES Scans zählt `entrySperre`
      // laufend dazu, sonst eröffnete ein einzelner Scan bis zum Positionslimit.
      const startSymbole = new Set(positionsSnap.docs.map((d) => d.id));
      const pdtSperre = pdtEinstiegGesperrt(abgleichBefund.pdt, now, heuteEroeffnet);
      if (pdtSperre) gate.pdt_schutz += 1;
      // Zeitbasis der Signale (Owner 26.07., „Tradefrequenz erhöhen"):
      // 'intraday' rechnet auf 5-min-Kerzen — Signale drehen im Scan-Takt.
      const tf: 'daily' | 'intraday' = strategy.signals.timeframe ?? 'intraday';
      const cdBasis = clamped.engine.cooldownMin ?? 15;
      /* Hebel 2 (15.08.): Neutrale Ampel (seitwaerts) ⇒ seltener handeln.
       * Der Cooldown wird mindestens verdoppelt und fällt nie unter 30 min —
       * und weil JEDER Einstiegs-Pfad (Regelbaum echt/Schatten, Classic
       * long/short) dieselbe cdMin liest, gilt die Bremse überall mit einer
       * einzigen Zeile. Exits blockt der Cooldown ohnehin nie (Bestand). */
      const cdMin = regimeCooldownMin(cdBasis, regime);
      // Positionslimit kommt jetzt aus der Strategie (Owner-Frage 28.07.:
      // „habe es nicht in den Optionen gefunden") — die Hülle klemmt nur noch.
      const posLimit = maxOpenPositions(clamped);
      const hebel = clampLeverage(clamped.broker.leverage);
      /* „Warum NICHT gekauft" (Task 21, Phase 2): Absagen dieses Scans je
       * Symbol — REIN BEOBACHTEND. Jeder Aufruf steht NACH der Entscheidung
       * und ist abgefangen; nichts hier fließt in den Handel zurück. */
      const absagen = new Map<string, AbsageMerk>();
      /** Kostenzahlen der letzten echten Einstiegsprüfung je Symbol (aus entrySperre). */
      const sperrZahlen = new Map<string, Partial<AbsageZahlen>>();
      const absage = (
        symbol: string,
        seite: 'long' | 'short',
        grund: AbsageGrund,
        weg: 'regelbaum' | 'konfluenz',
        z: Partial<AbsageZahlen> = {},
      ): void => {
        // „nicht handelbar" ist eine dauerhafte Eigenschaft (Index, Devise,
        // Future, Auslandsbörse), kein abgewiesenes Signal (Red-Team 09.10.).
        if (grund === 'nicht_handelbar') return;
        // Ebenso keine Absage: Das Wallet kauft nur im Tageslauf (Task 34).
        if (grund === 'umkehr_modus') return;
        try {
          absageMerken(absagen, symbol, seite, grund, weg, { regime, ...sperrZahlen.get(symbol), ...z });
        } catch {
          /* Beobachtung darf den Scan nie stören. */
        }
      };
      /** Nach executeTrade: gekauft ⇒ keine Absage für das Symbol; abgelehnt ⇒ fester Code, nie der Freitext-Grund. */
      const absageNachAusfuehrung = (symbol: string, seite: 'long' | 'short', weg: 'regelbaum' | 'konfluenz', ausgefuehrt: boolean): void => {
        try {
          if (ausgefuehrt) absagen.delete(symbol);
          else absageMerken(absagen, symbol, seite, 'ausfuehrung_abgelehnt', weg, { regime, ...sperrZahlen.get(symbol) });
        } catch {
          /* Beobachtung darf den Scan nie stören. */
        }
      };

      // Entry-Cooldown nach Risk-Exits (MA3-Fund 26.07.): Ohne ihn kauft die
      // Konfluenz ein per Stop-Loss verkauftes Symbol im selben/nächsten Scan
      // sofort zurück — Stop-Loss feuert in fallenden Märkten, in denen RSI/
      // Bollinger „überverkauft = kaufen" rufen (Whipsaw); nach Take-Profit
      // wäre es eine Gebühren-Schleife. Persistiert am User-Doc, damit der
      // Cooldown Scans überlebt; Einträge > 1 Tag werden weggeräumt.
      //
      // Geschrieben wird FELDWEISE, nicht als ganze Map. Der Grund kam mit
      // dem 1-Minuten-Puls (28.07.): Der setzt ebenfalls Cooldowns, und ein
      // `update({ engineCooldowns })` hätte dessen Eintrag zwischen Lesen
      // und Schreiben dieses Scans einfach überschrieben — der Scan hätte
      // dann ein Symbol zurückgekauft, das der Puls Sekunden zuvor
      // ausgestoppt hat. Genau der Whipsaw, gegen den der Cooldown da ist.
      // Feldweise Updates sind reihenfolgeunabhängig; Abgelaufenes wird
      // explizit gelöscht statt durch Weglassen (Weglassen entfernt bei
      // merge nichts).
      const engineCooldowns: Record<string, string> = {
        ...((userDoc.get('engineCooldowns') as Record<string, string> | undefined) ?? {}),
      };
      const cooldownUpdates: unknown[] = [];
      for (const [sym, at] of Object.entries(engineCooldowns)) {
        if (!Number.isFinite(Date.parse(at)) || now.getTime() - Date.parse(at) > 86_400_000) {
          delete engineCooldowns[sym];
          cooldownUpdates.push(new FieldPath('engineCooldowns', sym), FieldValue.delete());
        }
      }

      // 1) Risiko-Exits zuerst (Port von _check_risk — vor neuen Signalen).
      // Seit MA2/MA6: klassen-aufgelöste Parameter, ATR-Option, nachziehender
      // Stop (dafür wird highWater bei jedem Scan fortgeschrieben) und
      // Zeitgrenze — alles in riskExitReason gebündelt.
      /* Zwangs-Glattstellung der Notbremse (Audit 13.08., K-3).
       *
       * `flattenOnBreach` war bis heute ein Schalter ohne Maschine: Die
       * Stufe 'glattstellen' wurde berechnet und als Text versprochen, aber
       * kein Code hat je glattgestellt. Jetzt übersteuert sie hier — VOR den
       * normalen Stops, über exakt denselben Exit-Pfad (executeTrade mit
       * riskExit, Fill-vor-Buchung, Cooldown-Stempel). Scheitert ein Exit
       * (Broker-Fehler, kein Kurs), bleibt die Position liegen und der
       * nächste Scan versucht es erneut: Die Bremse bleibt ausgelöst, die
       * Stufe bleibt 'glattstellen' — die Wiederholung ist der Retry.
       *
       * Nur Engine-Positionen: Diese Schleife führt den Sockel ohnehin
       * nicht (Besitzgrenze oben), und das ist hier auch fachlich richtig —
       * Begründung bei `notbremsenExit`. */
      const zwangsGrund = notbremsenExit(breaker);
      if (zwangsGrund && positions.size > 0) {
        logger.warn(
          `Notbremsen-Glattstellung ${uid}: ${positions.size} Engine-Position(en) werden geschlossen`,
        );
      }
      for (const [symbol, pos] of positions) {
        const data = marketData.get(symbol);
        if (!data) continue;
        const cls = classify(symbol);
        const isShort = pos.side === 'short';
        if (isShort) {
          // Tiefstkurs seit Short-Einstieg mitziehen (Basis des Short-Trailings)
          const trough = Math.min(pos.lowWater ?? pos.avgEntry, data.price);
          if (trough < (pos.lowWater ?? Infinity) - 1e-9) {
            pos.lowWater = trough;
            await userDoc.ref
              .collection('positions')
              .doc(symbol)
              .set({ lowWater: trough }, { merge: true })
              .catch(() => undefined);
          }
        } else {
          // Höchstkurs seit Einstieg mitziehen, BEVOR der Trailing-Stop prüft
          const peak = Math.max(pos.highWater ?? pos.avgEntry, data.price);
          if (peak > (pos.highWater ?? 0) + 1e-9) {
            pos.highWater = peak;
            await userDoc.ref
              .collection('positions')
              .doc(symbol)
              .set({ highWater: peak }, { merge: true })
              .catch(() => undefined);
          }
        }
        // Schutz-Stop-Pflege (Bracket Stufe 1, 06.08.): BEVOR die eigenen
        // Stops prüfen. Hat der Broker-Stop ZWISCHEN den Scans ausgelöst,
        // ist die Position dort schon verkauft — dann wird der echte Fill
        // gebucht statt ein zweiter Verkauf versucht. Steht die Order noch,
        // zieht die Pflege sie dem Trailing nach (nach der Wasserstands-
        // Fortschreibung oben, damit das frische Hoch zählt).
        if (pos.broker === true && !pos.schutz?.orderId) {
          /* Echtgeld ohne Stop (02.01.2027): Ließ sich der Bestand beim Anlegen
           * nicht belegen, holt der nächste Scan ihn nach. Auf Papier übernimmt
           * das weiter die Schutz-Runde des Umkehr-Laufs. */
          const v = await brokerVerbindung(uid, undefined, { ausstieg: true });
          if (v?.mode === 'live') await heileSchutz(v, uid, symbol, pos, resolveRisk(clamped.engine, cls), cls, scanId);
        }
        if (pos.broker === true && pos.schutz?.orderId) {
          const verbindung = await brokerVerbindung(uid, undefined, { ausstieg: true });
          if (verbindung) {
            const befund = await pflegeSchutz(
              verbindung,
              uid,
              symbol,
              pos,
              resolveRisk(clamped.engine, cls),
              cls,
              scanId,
            );
            /* Schon gebucht — vom Minuten-Puls, der denselben Stop-Fill
             * über `schutzAufheben` eingesammelt hat (Red-Team 08.10., H1)?
             * Dann nichts doppelt buchen: `pflegeSchutz` hat die Verknüpfung
             * gelöst, der Rest läuft unten durch den regulären Exit-Check. */
            const schonGebucht = befund.stand === 'gefuellt' && await fillSchonGebucht(uid, befund.orderId);
            if (schonGebucht) {
              logger.info(`Broker-Stop ${uid} ${symbol}: Fill ${befund.orderId} war schon gebucht`);
            }
            if (befund.stand === 'gefuellt' && !schonGebucht) {
              const r = await executePaperTrade(
                {
                  uid,
                  symbol,
                  side: isShort ? 'buy' : 'sell',
                  price: befund.fillPreis,
                  qty: befund.fillQty,
                  fillPreis: befund.fillPreis,
                  source: 'engine',
                  /* Das Etikett folgt der Marke, an der die Order stand
                   * (Mess-Korrektur 23.08.). Vorher stand hier hart
                   * 'stop_loss' — auch wenn beim Broker die Trailing-Marke
                   * ausgelöst hatte, weil das Netz die ENGERE der beiden
                   * wählt.
                   *
                   * EIGENER Eimer, nicht der vorhandene `trailing_stop`, aus
                   * zwei Gründen. Erstens sind es zwei verschiedene Dinge: Der
                   * Engine-Ausstieg verkauft zum Scan-Kurs, die GTC-Order beim
                   * Broker kann bei einer Kurslücke beliebig weit unter der
                   * Marke füllen — ihre Ergebnisse in einen Topf zu werfen
                   * verunreinigte genau den Eimer, der bewertet werden soll.
                   * Zweitens verschöbe ein Zumischen still Masse zwischen
                   * bestehenden Eimern: Wer danach „vorher gegen nachher"
                   * vergleicht, misst zuerst die Umbenennung. Ein neuer
                   * Schlüssel taucht dagegen sichtbar ab dem Umstellungstag
                   * auf und ist als das erkennbar, was er ist. */
                  riskExit: befund.quelle === 'trailing' ? 'trailing_stop_broker' : 'stop_loss',
                  assetClass: cls,
                  brokerOrderId: befund.orderId,
                  /* Die EINZIGE Stelle, die das zusichern darf: `pflegeSchutz`
                   * storniert den Rest der Stop-Order selbst und wartet den
                   * Endzustand ab, bevor es den Teil meldet — beim Broker
                   * bleibt danach genau die Restmenge liegen. (Hängt der
                   * Storno länger, bucht `fillSync` einen weiteren Fill nach.) Nur deshalb darf das Buch die
                   * Position verkleinern statt sie zu schließen; überall
                   * sonst lebt die schließende Order weiter und ein Rest im
                   * Buch würde eine zweite Verkaufsorder auslösen. */
                  restStorniert: true,
                },
                clamped,
              ).catch((err: unknown) => ({
                executed: false as const,
                reason: `buchung_exception: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200),
              }));
              if (r.executed) {
                executed += 1;
                /* Beim Teilschluss überlebt die Position — sie muss auch in
                 * der Buchhaltung DIESES Laufs überleben, sonst zählt das
                 * Positionslimit sie nicht und ein Kauf desselben Symbols
                 * liefe in den Nachkauf-Zweig, der Einstand und Stop neu
                 * schriebe. */
                if (r.trade?.teilSchluss !== true) positions.delete(symbol);
                engineCooldowns[symbol] = now.toISOString();
                cooldownUpdates.push(new FieldPath('engineCooldowns', symbol), now.toISOString());
                logger.info(`Broker-Stop gebucht ${uid} ${symbol} @ ${befund.fillPreis}`);
                continue;
              }
              // Fill bekannt, Buchung gescheitert: NICHT weiterprüfen — ein
              // Engine-Exit würde denselben Bestand ein zweites Mal
              // verkaufen. Root-Cause-Befund 25.08.: Ohne dieses Netz
              // verschwand der Fill hier folgenlos — der Broker hatte
              // längst verkauft, das Buch führte die Position unverändert
              // weiter. Siehe `merkeUnbookedFill`.
              await merkeUnbookedFill(
                uid,
                symbol,
                isShort ? 'buy' : 'sell',
                befund.fillQty,
                befund.fillPreis,
                befund.orderId,
                scanId,
                r.reason ?? 'unbekannt',
                // Dieselbe Zusicherung wie beim Buchungsversuch oben:
                // pflegeSchutz storniert den Rest der Stop-Order selbst,
                // bevor sie den gefüllten Teil meldet — ohne dieses Flag
                // schlösse ein späterer Nachbuchungsversuch die GANZE
                // Position, obwohl der Broker nur einen Teil verkauft hat
                // (Red-Team-Befund 25.08.).
                true,
              );
              continue;
            }
          }
        }
        const regelGrund =
          zwangsGrund
          ?? riskExitReason(pos, data.price, {
            risk: resolveRisk(clamped.engine, cls),
            atrPct: data.atrPct,
            now,
          });
        /* KI-Kaskade Stufe 2b (06.10.): Erst wenn KEINE Regel ohnehin
         * schließt, fragt der Scan das KI-Urteil. Es kann nur zweierlei:
         * die Position schließen (`ki_news`) oder einen ZUSÄTZLICHEN Stop
         * nachziehen (`Position.kiStop`) — nie einen Ausstieg verhindern
         * oder verschieben. Die Regeln selbst stehen pur in kiAktion.ts. */
        const kiSig = regelGrund ? undefined : kiFuer(symbol);
        const kiAktion = kiPositionsAktion(kiSig, pos, data.price, data.atrPct);
        if (kiSig && kiAktion?.art === 'stop') {
          const kiStop = { level: kiAktion.stop, grund: kiAktion.grund, newsId: kiSig.newsId, gesetztAt: now.toISOString() };
          // update() statt set/merge: Hat der Puls die Position inzwischen
          // geschlossen, entstünde sonst ein Geister-Dokument nur mit kiStop
          // (Naht-Prüfung 06.10.) — update scheitert dann sauber (NOT_FOUND).
          await userDoc.ref
            .collection('positions')
            .doc(symbol)
            .update({ kiStop })
            .then(() => {
              pos.kiStop = kiStop;
              kiLauf.stops += 1;
              logger.info(`KI-Stop ${uid} ${symbol} → ${kiStop.level} (${kiStop.grund}, ${kiStop.newsId})`);
            })
            .catch((err: unknown) => logger.warn(`KI-Stop ${uid} ${symbol} nicht geschrieben`, err));
        }
        const reason = regelGrund ?? (kiAktion?.art === 'verkauf' ? kiAktion.grund : null);
        if (reason) {
          // Long schließt per Verkauf, Short per Eindecken (buy/Cover)
          const r = await executeTrade(
            {
              uid,
              symbol,
              side: isShort ? 'buy' : 'sell',
              price: data.price,
              source: 'engine',
              riskExit: reason,
              assetClass: cls,
              // Der KI-Ausstieg trägt sein Urteil ins Journal (Stufe 3 misst daran).
              ...(reason === 'ki_news' && kiSig
                ? {
                    signalContext: {
                      typ: 'ki',
                      ki: {
                        newsId: kiSig.newsId,
                        richtung: kiSig.richtung,
                        gewicht: 0,
                        staerke: kiSig.staerke,
                        eingepreist: kiSig.eingepreist,
                        probe: false,
                      },
                    },
                  }
                : {}),
            },
            clamped,
            scanId,
          );
          if (r.executed && reason === 'ki_news' && kiSig) {
            kiLauf.verkauft += 1;
            // Das Urteil ist verbraucht: Es eröffnet nach dem Cooldown nicht
            // noch die Gegenposition (Red-Team H3c).
            await kiVerbrauchen(symbol, kiSig.newsId);
          }
          if (r.executed) {
            executed += 1;
            // Teilausführung: Der Rest lebt beim Broker weiter (verifiziert
            // storniert oder nachverfolgt, s. orderRouting.ts) — die Position
            // bleibt im lokalen Lauf-Buch, sonst zählte das Positionslimit
            // im selben Durchlauf zu niedrig (Naht-Befund 24.08.).
            if (r.trade?.teilSchluss !== true) positions.delete(symbol);
            engineCooldowns[symbol] = now.toISOString();
            cooldownUpdates.push(
              new FieldPath('engineCooldowns', symbol),
              now.toISOString(),
            );
            logger.info(`Risk-Exit ${uid} ${symbol} (${reason}${isShort ? ', short' : ''})`);
          }
        }
      }

      // ── Hebel-Budget (Owner-Wunsch 28.07.) ─────────────────────────────
      //
      // Bewusst HIER, nach den Risiko-Exits: Ein Konto, das gerade
      // ausgestoppt wurde, hat mehr Kaufkraft als vor dem Scan. Vorher
      // gerechnet wäre das Budget systematisch zu klein — und nach einem
      // Margin-Call sogar noch von der Position belastet, die es gerade
      // losgeworden ist.
      //
      // Zwei Zahlen, weil sie sich beim Short unterscheiden: `kontoWert` ist
      // der Rückfluss beim Schließen (Basis der Equity), `kontoExposure` der
      // am Markt bewegte Gegenwert (Basis der Besicherung).
      // Gedeckelt mit dem sicheren Cash aus dem Konto-Abgleich (Audit 13.08.,
      // Hochbefund 1): Das Hebel-Budget speist sich sonst aus einem Buchstand,
      // den der Broker längst nicht mehr deckt — mit Hebel obendrauf.
      const kontoCash = kapitalDeckel(
        userDoc.get('risk.abgleich'),
        (userDoc.get('wallet.paperBalance') as number | undefined) ?? 0,
        now.toISOString(),
      );
      let kontoWert = 0;
      let kontoExposure = 0;
      for (const p of positions.values()) {
        const preis = marketData.get(p.symbol)?.price ?? p.avgEntry;
        kontoWert += positionValue(p, preis);
        kontoExposure += Math.abs(p.qty * preis);
      }
      // In diesem Scan bereits gebundene Kaufkraft. Ohne diesen Zähler stünde
      // JEDEM Kauf desselben Scans das volle Budget zur Verfügung — aus 3×
      // Hebel würden bei zehn Käufen faktisch beliebig viele. Der Broker kann
      // das nicht abfangen: Seine Transaktion sieht nur den Cash, nicht die
      // Kurse der übrigen Positionen. Ausstiege GEBEN hier nichts zurück; das
      // ist bewusst zu wenig statt zu viel.
      /* Sizing-Schatten (Kapital-Panel 21.08., Hebel 2) — misst NEBEN dem
       * gebuchten Trade, wie groß die Position auf EQUITY-Basis wäre.
       *
       * `kontoCash` (schon gedeckelt) und `kontoWert` stehen oben und sind
       * der Stand VOR den Käufen dieses Laufs — genau der
       * Entscheidungszeitpunkt. Keine Order ändert sich; die Zahlen
       * entscheiden erst nach 14 Tagen und 20 Einstiegen, ob eine
       * Umstellung überhaupt verhandelbar ist (vorregistrierte Schwellen).
       *
       * Nur ECHTE Einstiege werden gemessen — Exits nie (sie schließen ganz,
       * eine Größenfrage stellt sich nicht) und der Schatten-Regelbaum nicht
       * (er bucht kein Geld und misst bereits etwas anderes). */
      const merkeSizing = (
        r: { executed: boolean; trade?: { qty: number; price: number } | undefined },
        sizeFactor: number,
        symbol: string,
      ): void => {
        if (!r.executed || !r.trade) return;
        sizingAlle.push(
          sizingSchatten({
            istQty: r.trade.qty,
            effPreis: r.trade.price,
            deckung: kontoCash,
            equity: kontoCash + kontoWert,
            maxPositionPct: clamped.engine.maxPositionPct,
            sizeFactor,
            fractional: classify(symbol) === 'crypto',
          }),
        );
      };
      let gebundeneKaufkraft = 0;
      /**
       * Margin-Budget für GENAU DIESE Entscheidung — `undefined` heißt: bar
       * gedeckt handeln wie vor dem Hebel.
       *
       * Der Hebel greift nur über der Einstiegsschwelle plus Bonus
       * (Owner-Vorgabe: „nur wenn der Algorithmus sich sehr sicher ist").
       * Ein Grenzsignal handelt weiter mit Bargeld.
       */
      const hebelBudget = (
        konfluenz: number,
        chance?: { bucket: BucketStat | null; side: 'long' | 'short'; symbol: string; edgeMultiple: number | null },
      ): MarginBudget | undefined => {
        if (hebel <= 1) return undefined;
        // HEBEL-AMPEL (04.08.): Konfluenz allein reicht nicht mehr. Sie misst,
        // wie viele Indikatoren einer Meinung sind — nicht, ob diese Meinung
        // je Geld verdient hat. Am 02.08. hatten alle vier verlierenden
        // Short-Steckbriefe Konfluenz; Hebel darauf hätte den Verlust
        // vervielfacht. Jetzt entscheidet die Konjunktion aus Konfluenz,
        // Regime, BELEGTER Kante, Positionierung und Kostenabstand.
        const eff = chance
          ? leverageChance({
              konfluenz,
              requiredConfluence: clamped.signals.minConfluence,
              leverage: hebel,
              regime,
              bucket: chance.bucket,
              side: chance.side,
              positioning: positionierung.get(chance.symbol) ?? null,
              edgeMultiple: chance.edgeMultiple,
            }).hebel
          : effectiveLeverage(konfluenz, clamped.signals.minConfluence, hebel);
        if (eff > 1) gate.hebel_frei += 1;
        if (eff <= 1) return undefined;
        const st = marginState(kontoCash, kontoWert, eff, kontoExposure);
        return {
          equity: st.equity,
          buyingPower: Math.max(0, st.buyingPower - gebundeneKaufkraft),
          leverage: eff,
        };
      };

      /**
       * Die drei Einstiegs-Filter aus der Live-Auswertung vom 28.07.
       *
       * Sie hängen zusammen und stehen deshalb an EINER Stelle: Jeder Pfad
       * (Konfluenz, Regelbaum, Long, Short) muss dieselbe Antwort bekommen.
       * Vier Kopien derselben Regel wären vier Gelegenheiten, eine davon zu
       * vergessen — und ein Filter, der nur in drei von vier Pfaden greift,
       * sieht in der Auswertung aus wie ein Filter, der nicht wirkt.
       *
       * Ausstiege durchlaufen das hier NIE. Eine offene Position muss
       * geschlossen werden können, auch wenn ihr Symbol inzwischen als nicht
       * handelbar gilt oder ihr Block voll ist.
       */
      const entrySperre = (
        symbol: string,
        atrPct: number | null | undefined,
        offen: readonly string[],
        side: 'long' | 'short',
        /** `false` für das Schattenbuch: dessen `offen` ist ein anderes Buch. */
        echtesBuch = true,
      ):
        | 'live_verriegelt'
        | 'umkehr_modus'
        | 'nicht_handelbar'
        | 'cluster_voll'
        | 'news_veto'
        | 'ki_veto'
        | 'unter_kosten'
        | 'klasse_aus'
        | 'breaker_aktiv'
        | 'abgleich_drift'
        | 'fremdbestand'
        | 'pdt_schutz'
        | 'regime_gegen_trend'
        | 'regime_stress'
        | null => {
        gate.geprueft += 1;
        // Live-Verriegelung ZUERST (Audit K-1, 13.08.): Solange das
        // Einstiegs-Routing für Echtgeld nicht ausdrücklich freigegeben
        // ist, eröffnet ein wirklich lives Konto nichts Neues — es wird
        // aber nicht mehr vom ganzen Scan ausgeschlossen; Exits und Stops
        // laufen normal. Zähler je KONTO (konten.live_verriegelt), nicht
        // je Symbol — wie bei der Notbremse darunter.
        if (liveVerriegelt) return 'live_verriegelt';
        // Kurzfrist-Umkehr (Task 34): Dieses Wallet kauft nur noch im
        // Tageslauf. Der Scan führt Altbestand zu Ende (Exits, Stops,
        // Nachbuchungen), eröffnet aber nichts. Das Schattenbuch misst weiter.
        // Seit 02.01.2027 gilt das auch für die Konfluenz selbst: Sie wird nur
        // noch gemessen (`KONFLUENZ_NUR_MESSUNG`).
        if (echtesBuch && (strategy.engine.mode === 'umkehr' || KONFLUENZ_NUR_MESSUNG)) return 'umkehr_modus';
        // Die Notbremse steht VOR allen anderen Prüfungen: Wenn das Konto
        // heute genug verloren hat, ist jede weitere Abwägung müßig. Der
        // Zähler steht bewusst nicht hier — er zählt je KONTO, nicht je
        // geprüftem Symbol, sonst sähe ein gesperrtes Konto mit 39 Symbolen
        // aus wie 39 Sperren.
        if (!breaker.einstiegErlaubt) return 'breaker_aktiv';
        // Gleich dahinter: Wenn Buch und Depot nicht übereinstimmen, ist
        // jede Größenrechnung für den Einstieg auf Sand gebaut. Zähler
        // ebenfalls je KONTO (siehe oben), nicht je Symbol.
        if (abgleichBefund.sperre) return 'abgleich_drift';
        // Symbol-scharf (Drift-Paket 08.10.): kein Einstieg in ein Symbol, das
        // Buch und Broker verschieden führen — bis es übernommen oder beim
        // Broker verkauft ist. Nur das echte Buch; das Schattenbuch handelt
        // nicht beim Broker.
        if (echtesBuch && abweichSymbole.has(symbol)) { gate.fremdbestand += 1; return 'fremdbestand'; }
        // PDT-Bremse (05.10.): frisch aus DIESEM Abgleich. Je Konto gezählt.
        // Krypto unterliegt der Regel nicht — dort kein Grund zu bremsen.
        // Einstiege DIESES Scans laufend mitzählen (Prüfbefund 05.10.).
        if (classify(symbol) !== 'crypto') {
          const neuImScan = echtesBuch
            ? offen.filter((s) => !startSymbole.has(s) && !coreSymbols.has(s) && classify(s) !== 'crypto').length
            : 0;
          if (pdtEinstiegGesperrt(abgleichBefund.pdt, now, heuteEroeffnet + neuImScan)) return 'pdt_schutz';
        }
        const handelbar = isTradable(symbol);
        // Regime-Ampel Stufe 2 (04.08.): Im Aufwärtstrend keine Shorts, im
        // Stress gar keine neuen Einstiege. Die Messung dahinter steht an
        // regimeEntryBlocked; abschaltbar je User (signals.regimeGate).
        const regimeSperre =
          clamped.signals.regimeGate !== false ? regimeEntryBlocked(regime, side) : null;
        const platz = handelbar && clusterHasRoom(offen, symbol);
        // News-Veto (29.07.): frisches hartes Ereignis sperrt NEUE Einstiege.
        // Nur Einstiege — Ausstiege durchlaufen entrySperre nie (s. o.).
        // Abschaltbar je User (signals.newsVeto); fehlend = an.
        const vetoRoh =
          handelbar && clamped.signals.newsVeto !== false
            ? newsVeto(marketData.get(symbol)?.news, Math.floor(Date.now() / 1000))
            : { blocked: false };
        /* KI-Kaskade Stufe 2b (06.10.): Das Lexikon-Veto ist BLIND — es
         * kennt „hartes Ereignis", aber nicht die Richtung. Urteilt die
         * gegengeprüfte KI über dieselbe Lage ausdrücklich IN Handels-
         * richtung, weicht es (sonst sperrte ausgerechnet die gute
         * Nachricht den Einstieg, den sie begründet). Umgekehrt sperrt ein
         * gegengeprüftes Urteil GEGEN die Richtung den Einstieg — auch dann,
         * wenn das Lexikon nichts gemerkt hat. Nur im echten Buch: Das
         * Schattenbuch misst die Technik, nicht die KI. */
        const kiSig = echtesBuch && handelbar ? kiFuer(symbol) : undefined;
        const kiGegen = kiVeto(kiSig, side);
        const vetoAufgehoben = vetoRoh.blocked
          && kiUebersteuertNewsVeto(kiSig, side, marketData.get(symbol)?.news?.hardEvent?.published);
        const veto = vetoAufgehoben ? { blocked: false } : vetoRoh;
        const klasse = classify(symbol);
        /* Hebel 1c (15.08.): Die Klassen-Mindesthalte (Krypto: 2 Tage) gilt
         * überall, wo die Haltedauer in eine Rechnung eingeht — Kosten-Tor,
         * Short-Leihe UND Signal-Ausstieg (unten in den Trade-Zweigen).
         * Dieselbe Zahl an allen Stellen, sonst rechnet das Tor mit einer
         * Haltedauer, die die Engine gar nicht erzwingt. */
        const minHalte = wirksameMindesthalte(clamped.engine.minHoldMin, klasse);
        const kostenBasis = {
          atrPct,
          minHoldMin: minHalte,
          timeframe: tf,
          // Der ATR ist auf TAGES-Kerzen gerechnet (s. atrPctVal unten im
          // Marktdaten-Block) — die Haltedauer wird deshalb handelszeit-
          // bewusst in Tages-Anteile übersetzt (Einheiten-Fix, Audit HOCH-4).
          atrSessionMin: sessionMinutesForClass(klasse),
          feeRate: feeRateForClass(klasse),
          ...(typeof clamped.signals.minEdgeMultiple === 'number'
            ? { multiple: clamped.signals.minEdgeMultiple }
            : {}),
        };
        // Die Kostenschwelle wird ZWEIMAL gerechnet (04.08.):
        //
        //  `kostenOhneKante` — nur Auslenkung gegen Kosten (Alt-Fassung).
        //  `mitKante`        — zusätzlich mit der Einfangquote der Klasse.
        //
        // Seit dem 13.08. entscheidet die KANTEN-Fassung (Task 94, Opt-out
        // über signals.captureGate === false). Das „nicht sofort scharf" von
        // damals galt, solange die Schwelle mit falschen ATR-Einheiten
        // ohnehin nie blocken konnte und der Schattenzähler nichts aussagte.
        // Nach dem Einheiten-Fix (HOCH-4) schlug der Zähler sofort an, und
        // die Klassen-Attribution belegt live, was ungebremst passiert:
        // Krypto −625 $ bei 1 316 $ Gebühren, Forex −245 $. Bewegung ist
        // kein Gewinn — gehandelt wird nur noch, was nach Einfangquote seine
        // eigene Reibung tragen kann.
        const kostenOhneKante = costGate(kostenBasis);
        const mitKante = costGate({ ...kostenBasis, capture: captureForClass(klasse) });
        const kosten = clamped.signals.captureGate !== false ? mitKante : kostenOhneKante;
        /* Hebel 1a (22.08.) — die gemessene Quote rechnet MIT, entscheidet
         * aber noch nicht. `wirksameEinfangquote` kann die Konstante nur
         * unterschreiten, nie überschreiten (Klemmung in captureLearning),
         * die Schatten-Fassung ist also immer die schärfere von beiden.
         * Deshalb reicht ein Zähler: Was hier zusätzlich reißt, ist genau
         * das, was ein Scharfschalten kosten würde. */
        const gemesseneQuote = wirksameEinfangquote(klasse, quotenStand[klasse]).quote;
        const mitMessung =
          gemesseneQuote < captureForClass(klasse)
            ? costGate({ ...kostenBasis, capture: gemesseneQuote })
            : mitKante;
        /* Hebel 3 des Rund-um-die-Uhr-Umbaus (Owner 15.08.): Ein SHORT leiht
         * die Papiere und zahlt Zins über die Haltedauer (gemessen ~37 $ je
         * Nacht auf dem aktuellen Short-Buch). Die Hürde eines Short-
         * EINSTIEGS trägt diese Kosten jetzt mit — dieselbe Rechnung wie
         * `kosten`, nur um die Leihe erhöht. Exits bleiben unberührt: Ein
         * Zuschlag dort würde offene Positionen einsperren. */
        const shortZins = shortFinanzierungPct(
          minHalte,
          sessionMinutesForClass(klasse),
          DEFAULT_MARGIN_RATE,
        );
        const kostenShort =
          shortZins > 0
            ? costGate({
                ...kostenBasis,
                extraCostPct: shortZins,
                ...(clamped.signals.captureGate !== false
                  ? { capture: captureForClass(klasse) }
                  : {}),
              })
            : kosten;
        // ALLE zutreffenden Gründe zählen, nicht nur den ersten. Der erste
        // Live-Lauf am 28.07. zeigte warum: `cluster_voll` stand auf 13,
        // `unter_kosten` auf 0 — nicht weil die Kostenschwelle nichts tat,
        // sondern weil der Korrelations-Deckel vorher zugeschlagen hatte.
        // Zum Feinjustieren der Schwelle braucht man beide Zahlen.
        // Task 21: die Zahlen, die gleich entscheiden — nur gemerkt, nie gelesen von der Sperre.
        if (echtesBuch) {
          const k = side === 'short' ? kostenShort : kosten;
          sperrZahlen.set(symbol, { erwartetPct: k.edgePct, kostenPct: k.costPct, noetigPct: k.needPct });
        }
        if (!handelbar) gate.nicht_handelbar += 1;
        else if (!platz) gate.cluster_voll += 1;
        if (handelbar) {
          if (veto.blocked) gate.news_veto += 1;
          if (kiGegen) gate.ki_veto += 1;
          if (vetoAufgehoben) kiLauf.vetoAufgehoben += 1;
          if (!kosten.ok) gate.unter_kosten += 1;
          // Der stille Fall: durchgelassen, weil nicht prüfbar.
          else if (kosten.reason === 'kein_atr') gate.ohne_atr_durchgelassen += 1;
          // Schattenzähler: Was die Kanten-Fassung ZUSÄTZLICH blocken würde.
          // Nur zählen, wenn die scharfe Fassung durchlässt — sonst stünde
          // derselbe Einstieg in beiden Zählern und die Zahl läse sich wie
          // ein doppelter Effekt.
          if (kosten.ok && !mitKante.ok) gate.kante_wuerde_blocken += 1;
          // Hebel 1a: Dieselbe Buchführung wie eine Zeile darüber — nur
          // zählen, wenn die SCHARFE Fassung durchlässt. Sonst stünde
          // derselbe Einstieg in zwei Zählern und läse sich wie doppelte
          // Wirkung.
          if (kosten.ok && !mitMessung.ok) gate.quote_wuerde_blocken += 1;
          // Task 19 Teil 2c: Fundamental-Schatten — dieselbe Buchführung, zählt nur,
          // was das scharfe Tor durchlässt; entscheidet nichts.
          const fb = marketData.get(symbol)?.fundamental;
          if (kosten.ok && fb?.gewinnterminNah) gate.gewinntermin_wuerde_blocken += 1;
          if (kosten.ok && fb?.illiquide) gate.illiquide_wuerde_blocken += 1;
          if (kosten.ok && fb?.kleinstwert) gate.kleinstwert_wuerde_blocken += 1;
          // Hebel 3: Blocks, die NUR die Short-Leihe verursacht — getrennt
          // gezählt, sonst wäre ihre Wirkung von der Basis-Hürde ununter-
          // scheidbar. Zählt nur echte Zusatz-Blocks (Basis ließ durch).
          if (side === 'short' && kosten.ok && !kostenShort.ok) gate.short_zins_blockt += 1;
          if (klassenGewicht(clamped, symbol) <= 0) gate.klasse_aus += 1;
        }
        if (regimeSperre === 'stress') gate.regime_stress += 1;
        else if (regimeSperre === 'gegen_trend') gate.regime_gegen_trend += 1;
        if (!handelbar) return 'nicht_handelbar';
        if (regimeSperre === 'stress') return 'regime_stress';
        if (regimeSperre === 'gegen_trend') return 'regime_gegen_trend';
        if (!platz) return 'cluster_voll';
        if (veto.blocked) return 'news_veto';
        if (kiGegen) return 'ki_veto';
        if (klassenGewicht(clamped, symbol) <= 0) return 'klasse_aus';
        // Seitenscharf: Ein Short muss AUCH seine Leihkosten tragen. Für
        // Longs (und Intraday-Shorts, shortZins === 0) ist kostenShort
        // dasselbe Objekt wie kosten — die Hürde wird nie gesenkt.
        return (side === 'short' ? kostenShort : kosten).ok ? null : 'unter_kosten';
      };

      /**
       * Stop-Abstand dieses Symbols in % — Basis des Risiko-Sizings.
       * Klassen-aufgelöst und mit derselben Vorrangregel wie der spätere
       * Ausstieg (ATR schlägt Prozent), damit Dimensionierung und Stop
       * dieselbe Zahl benutzen.
       */
      /**
       * Erwartete Bewegung geteilt durch die Roundtrip-Kosten — die Zahl, die
       * die Hebel-Ampel als „günstige Gelegenheit" prüft. Dieselben Eingaben
       * wie im Kosten-Tor des Einstiegs, damit beide dieselbe Wette bewerten.
       */
      const kostenVielfaches = (symbol: string, atrPct: number | null | undefined): number | null => {
        const klasse = classify(symbol);
        const k = costGate({
          atrPct,
          minHoldMin: wirksameMindesthalte(clamped.engine.minHoldMin, klasse),
          timeframe: tf,
          atrSessionMin: sessionMinutesForClass(klasse),
          feeRate: feeRateForClass(klasse),
        });
        return k.costPct > 0 ? k.expectedPct / k.costPct : null;
      };

      const stopAbstand = (symbol: string, atrPct: number | null | undefined): number =>
        stopDistancePct(resolveRisk(clamped.engine, classify(symbol)), atrPct);

      // 2) Regelbaum-Strategien (M10): publizierte Strategien mit Zuordnung
      // handeln ihre Symbole SELBST — der Classic-Pfad überspringt sie.
      // User-Prognosen (Chart-Pfeile): Opt-in übers Options-Modal (Feedback
      // 25.07.) — ohne settings.ui.predArrow === true zählt KEINE Prognose,
      // gespeicherte Pfeile bleiben aber erhalten (Reaktivierung möglich).
      const predArrowOn = userDoc.get('settings.ui.predArrow') === true;
      const predSnap = predArrowOn ? await userDoc.ref.collection('predictions').get() : null;
      const predictions = new Map(
        (predSnap?.docs ?? []).map((d) => [d.id, d.data() as import('../../../shared/src/index.js').UserPrediction]),
      );
      const todayIso = new Date().toISOString();

      const stratSnap = await userDoc.ref
        .collection('strategies')
        .where('status', '==', 'published')
        .get();
      const published = stratSnap.docs
        .map((d) => ({ ref: d.ref, doc: d.data() as StrategyDoc & { lastTrades?: Record<string, string> } }))
        .filter((s) => s.doc.compiled && (s.doc.symbols ?? []).length > 0);
      // Nur PAPER-Strategien besitzen ihre Symbole exklusiv — Shadow
      // beobachtet parallel (A/B) und blockt den Classic-Pfad nicht.
      const strategyOwned = new Set(
        published.filter((s) => (s.doc.mode ?? 'paper') === 'paper').flatMap((s) => s.doc.symbols),
      );
      const minuteEt = minuteOfDayEt(now);

      for (const { ref, doc } of published) {
        const isShadow = (doc.mode ?? 'paper') === 'shadow';
        // Shadow-Konto lokal führen; geschrieben wird EINMAL nach der Schleife
        let book: ShadowBook | null =
          isShadow && doc.shadow
            ? { balance: doc.shadow.balance, positions: { ...doc.shadow.positions } }
            : null;
        let bookChanged = false;
        const lastDirs: Record<string, 'buy' | 'sell' | 'hold'> = { ...(doc.lastDirs ?? {}) };
        let dirsChanged = false;

        for (const symbol of doc.symbols) {
          const data = marketData.get(symbol);
          if (!data) continue; // Klasse geschlossen oder Symbol nicht im Scan
          const pos = positions.get(symbol) ?? null;
          // Regelbaum rechnet auf derselben Zeitbasis wie die Konfluenz
          const closes = signalCloses(data, tf);
          const snapshot = computeIndicatorSnapshot(closes, data.price, strategy.indicators);
          const prevCloses = closes.slice(0, -1);
          const prevPrice = prevCloses[prevCloses.length - 1] ?? null;
          const ctx = buildRuleContext({
            price: data.price,
            snapshot,
            prevSnapshot:
              prevPrice !== null && prevCloses.length > 1
                ? computeIndicatorSnapshot(prevCloses, prevPrice, strategy.indicators)
                : null,
            prevPrice,
            closes,
            minuteOfDayEt: minuteEt,
            forecastPct: tf === 'intraday' ? (data.intradayPct ?? null) : (data.forecast?.predictedPct ?? null),
            position: pos
              ? {
                  open: true,
                  // Shorts verdienen am fallenden Kurs — unrealizedPct gespiegelt
                  unrealizedPct:
                    ((pos.side === 'short' ? pos.avgEntry - data.price : data.price - pos.avgEntry) / pos.avgEntry) * 100,
                }
              : { open: false },
          });
          const dir = decideTree(doc.compiled!, ctx);

          if (isShadow) {
            // shadowSignals NUR beim Entscheidungs-Wechsel (M11)
            if (dir !== (lastDirs[symbol] ?? 'hold')) {
              lastDirs[symbol] = dir;
              dirsChanged = true;
              if (dir !== 'hold') {
                await ref
                  .collection('shadowSignals')
                  .doc(`${new Date().toISOString().slice(0, 16)}Z_${symbol}`)
                  .set({ symbol, direction: dir, price: data.price, at: new Date().toISOString() });
              }
            }
            if (book) {
              // Duell-Fairness (MA4-Fund 26.07.): Das Shadow-Buch lebt unter
              // DENSELBEN Risiko-Regeln wie das echte Paper-Konto — vorher
              // kannte es weder Stop/Trailing/Zeitgrenze noch die Sizing-
              // Basis; Kennzahlen-Duell und „Befördern" verglichen Äpfel mit
              // Birnen. highWater wird wie beim echten Konto je Scan
              // fortgeschrieben, dann prüfen dieselben riskExitReason-Regeln.
              const sPos = book.positions[symbol];
              if (sPos) {
                const sShort = sPos.side === 'short';
                if (sShort) {
                  // Tiefstkurs fortschreiben (Short-Trailing, Parität R2)
                  const trough = Math.min(sPos.lowWater ?? sPos.avgEntry, data.price);
                  if (trough < (sPos.lowWater ?? Infinity) - 1e-9) {
                    book.positions[symbol] = { ...sPos, lowWater: trough };
                    bookChanged = true;
                  }
                } else {
                  const peak = Math.max(sPos.highWater ?? sPos.avgEntry, data.price);
                  if (peak > (sPos.highWater ?? 0) + 1e-9) {
                    book.positions[symbol] = { ...sPos, highWater: peak };
                    bookChanged = true;
                  }
                }
                const cls = classify(symbol);
                const reason = riskExitReason(
                  {
                    symbol,
                    qty: sPos.qty,
                    avgEntry: sPos.avgEntry,
                    stopLoss: null,
                    takeProfit: null,
                    openedAt: sPos.openedAt ?? now.toISOString(),
                    ...(sShort
                      ? { side: 'short' as const, lowWater: Math.min(sPos.lowWater ?? sPos.avgEntry, data.price) }
                      : { highWater: Math.max(sPos.highWater ?? sPos.avgEntry, data.price) }),
                  },
                  data.price,
                  { risk: resolveRisk(clamped.engine, cls), atrPct: data.atrPct, now },
                );
                if (reason) {
                  // Long schließt per Verkauf, Short per Eindecken (Parität)
                  const r = shadowTrade(book, symbol, sShort ? 'buy' : 'sell', data.price, clamped.engine.maxPositionPct);
                  if (r.executed) {
                    book = r.book;
                    bookChanged = true;
                    await ref.set({ lastTrades: { [symbol]: now.toISOString() } }, { merge: true });
                    await ref
                      .collection('shadowSignals')
                      .doc(`${now.toISOString().slice(0, 16)}Z_${symbol}_risk`)
                      .set({ symbol, direction: sShort ? 'buy' : 'sell', riskExit: reason, price: data.price, at: now.toISOString() });
                    continue; // Position ist zu — Baum-Entscheidung dieses Scans ist erledigt
                  }
                }
              }
              // Virtuelles Konto — Risiko-Hülle wie beim echten Handel
              const sizingCapital = (): number =>
                (clamped.broker.sizingBase ?? 'balance') === 'initial'
                  ? clamped.broker.initialCapital
                  : book!.balance;
              if (dir === 'buy' && book.positions[symbol]?.side === 'short') {
                // Kauf-Signal deckt den Shadow-Short ein (Cover)
                const r = shadowTrade(book, symbol, 'buy', data.price, clamped.engine.maxPositionPct);
                if (r.executed) {
                  book = r.book;
                  bookChanged = true;
                  await ref.set({ lastTrades: { [symbol]: now.toISOString() } }, { merge: true });
                }
              } else if (dir === 'buy' && !book.positions[symbol]) {
                if (Object.keys(book.positions).length >= posLimit) { gate.pos_limit += 1; continue; }
                if (cooldownActive(doc.lastTrades?.[symbol], now, cdMin)) { gate.cooldown_aktiv += 1; continue; }
                // Dieselben Filter wie im echten Buch — sonst wäre das
                // A/B-Duell verzerrt: Der Schatten dürfte Trades machen, die
                // dem echten Konto verboten sind, und gewönne aus dem
                // falschen Grund.
                if (entrySperre(symbol, data.atrPct, Object.keys(book.positions), 'long', false)) continue;
                // Sizing-Parität (MA4): gleiche Basis wie der echte Broker —
                // Cash (Default) oder Startkapital, Deckung prüft der Cash.
                const r = shadowTrade(book, symbol, 'buy', data.price, clamped.engine.maxPositionPct, {
                  capital: sizingCapital(),
                  now,
                  fractional: classify(symbol) === 'crypto',
                });
                if (r.executed) {
                  book = r.book;
                  bookChanged = true;
                  // Cooldown-Parität: Auch Shadow-Entries stempeln lastTrades —
                  // vorher schrieb nur der Paper-Pfad und der Shadow-Cooldown
                  // war wirkungslos (Shadow durfte im 5-min-Takt handeln).
                  await ref.set({ lastTrades: { [symbol]: now.toISOString() } }, { merge: true });
                }
              } else if (dir === 'sell' && book.positions[symbol] && book.positions[symbol]?.side !== 'short') {
                const r = shadowTrade(book, symbol, 'sell', data.price, clamped.engine.maxPositionPct);
                if (r.executed) {
                  book = r.book;
                  bookChanged = true;
                  await ref.set({ lastTrades: { [symbol]: now.toISOString() } }, { merge: true });
                }
              } else if (dir === 'sell' && !book.positions[symbol] && strategy.signals.allowShort === true) {
                // Shadow-Short (R2): gleiche Entry-Guards wie der echte Pfad
                if (Object.keys(book.positions).length >= posLimit) { gate.pos_limit += 1; continue; }
                if (cooldownActive(doc.lastTrades?.[symbol], now, cdMin)) { gate.cooldown_aktiv += 1; continue; }
                if (entrySperre(symbol, data.atrPct, Object.keys(book.positions), 'short', false)) continue;
                const r = shadowTrade(book, symbol, 'sell', data.price, clamped.engine.maxPositionPct, {
                  capital: sizingCapital(),
                  now,
                  fractional: classify(symbol) === 'crypto',
                  openShort: true,
                });
                if (r.executed) {
                  book = r.book;
                  bookChanged = true;
                  await ref.set({ lastTrades: { [symbol]: now.toISOString() } }, { merge: true });
                }
              }
            }
            continue; // Shadow berührt NIE das echte Wallet
          }

          if (dir === 'buy' && pos?.side === 'short') {
            // Kauf-Signal deckt den Regelbaum-Short ein (Cover, Short R2);
            // Exits blockt der Cooldown NIE (Sicherheitsprinzip). Die
            // Mindest-Haltedauer bremst aber wie beim Long-Signal-Ausstieg
            // (Short-Audit 07.08.) — Stop/Trailing/Take bleiben scharf.
            if (minHoldActive(pos.openedAt, now, wirksameMindesthalte(clamped.engine.minHoldMin, classify(symbol)))) continue;
            const r = await executeTrade(
              {
                uid,
                symbol,
                side: 'buy',
                price: data.price,
                source: 'engine',
                assetClass: classify(symbol),
                signalContext: { typ: 'regelbaum', regime },
              },
              clamped,
              scanId,
            );
            if (r.executed) {
              executed += 1;
              // Teilausführung: Rest lebt beim Broker weiter, Position bleibt
              // im lokalen Lauf-Buch (s. Kommentar beim Risk-Exit oben).
              if (r.trade?.teilSchluss !== true) positions.delete(symbol);
              // Kauf-Pause auch nach dem Signal-Ausstieg (Red-Team 09.10., Task 26):
              // Vorher stempelten nur Risiko-Exits — nach einem Signal-Verkauf
              // durfte dasselbe Symbol im nächsten Scan sofort wieder gekauft werden.
              engineCooldowns[symbol] = now.toISOString();
              cooldownUpdates.push(new FieldPath('engineCooldowns', symbol), now.toISOString());
              await ref.set({ lastTrades: { [symbol]: now.toISOString() } }, { merge: true });
              logger.info(`Strategie-Cover ${uid} ${symbol} („${doc.name}") @ ${data.price}`);
            }
          } else if (dir === 'buy' && !pos) {
            // Entry-Guards der Risiko-Hülle: Positionslimit + Cooldowns
            // (je Strategie UND nach Risk-Exits desselben Wallets)
            if (positions.size >= posLimit) { gate.pos_limit += 1; absage(symbol, 'long', 'pos_limit', 'regelbaum', { offen: positions.size, limit: posLimit }); continue; }
            if (cooldownActive(doc.lastTrades?.[symbol], now, cdMin)) { gate.cooldown_aktiv += 1; absage(symbol, 'long', 'cooldown_aktiv', 'regelbaum', { cooldownMin: cdMin }); continue; }
            if (cooldownActive(engineCooldowns[symbol], now, cdMin)) { gate.cooldown_aktiv += 1; absage(symbol, 'long', 'cooldown_aktiv', 'regelbaum', { cooldownMin: cdMin }); continue; }
            if (coreSymbols.has(symbol)) { gate.sockel_besitz += 1; absage(symbol, 'long', 'sockel_besitz', 'regelbaum'); continue; } // hält der Sockel
            const sperreL = entrySperre(symbol, data.atrPct, alleSymbole(), 'long');
            if (sperreL) { absage(symbol, 'long', sperreL, 'regelbaum'); continue; }
            // assetClass durchreichen (MA3-Fund 26.07.): Ohne sie schrieb der
            // Broker die Stop/Take-LEVEL mit den GLOBALEN Prozenten fest —
            // die MA6-Klassen-Profile (Krypto 6/10 usw.) griffen beim Kauf
            // nie, und gespeicherte Level haben bewusst Vorrang (MA1).
            const r = await executeTrade(
              {
                uid,
                symbol,
                side: 'buy',
                price: data.price,
                source: 'engine',
                assetClass: classify(symbol),
                stopDistancePct: stopAbstand(symbol, data.atrPct),
                einstiegAtrPct: data.atrPct,
                // Regelbaum liefert ja/nein statt Vote-Karte — eigener Steckbrief
                bucket: bucketKey({ assetClass: classify(symbol), timeframe: tf, signature: 'regelbaum', side: 'long', regime }),
                // Hebel 2: Im Seitwärts-Regime halbe Größe — auch für
                // Regelbaum-Strategien (der Broker klemmt auf [0,25; 1,5]).
                sizeFactor: regimeGroessenFaktor(regime),
                signalContext: { typ: 'regelbaum', regime },
              },
              clamped,
              scanId,
            );
            absageNachAusfuehrung(symbol, 'long', 'regelbaum', r.executed);
            if (r.executed) {
              executed += 1;
              // Der Regelbaum handelt bar gedeckt (er liefert ja/nein, kein
              // Maß für Überzeugung — siehe hebelBudget). Sein Kauf bindet
              // aber trotzdem Cash, den der Classic-Pfad gleich nicht mehr
              // hat; ohne diese Zeile wäre dessen Kaufkraft zu groß.
              gebundeneKaufkraft += (r.trade?.qty ?? 0) * (r.trade?.price ?? data.price);
              // lokaler Marker fürs Positionslimit/Dedup in diesem Scan
              positions.set(symbol, {
                symbol,
                qty: r.trade?.qty ?? 0,
                avgEntry: r.trade?.price ?? data.price,
                stopLoss: null,
                takeProfit: null,
                openedAt: now.toISOString(),
              });
              await ref.set({ lastTrades: { [symbol]: now.toISOString() } }, { merge: true });
              merkeSizing(r, regimeGroessenFaktor(regime), symbol);
              logger.info(`Strategie-Buy ${uid} ${symbol} („${doc.name}") @ ${data.price}`);
            }
          } else if (dir === 'sell' && pos && pos.side !== 'short') {
            // Exits blockt der Cooldown NIE (Sicherheitsprinzip) — die
            // Mindest-Haltedauer bremst dagegen sehr wohl, weil sie nur den
            // SIGNAL-Ausstieg betrifft. Stop/Trailing/Take sind in diesem
            // Scan bereits gelaufen und bleiben jederzeit scharf.
            if (minHoldActive(pos.openedAt, now, wirksameMindesthalte(clamped.engine.minHoldMin, classify(symbol)))) continue;
            const r = await executeTrade(
              {
                uid,
                symbol,
                side: 'sell',
                price: data.price,
                source: 'engine',
                assetClass: classify(symbol),
                signalContext: { typ: 'regelbaum', regime },
              },
              clamped,
              scanId,
            );
            if (r.executed) {
              executed += 1;
              // Teilausführung: Rest lebt beim Broker weiter, Position bleibt
              // im lokalen Lauf-Buch (s. Kommentar beim Risk-Exit oben).
              if (r.trade?.teilSchluss !== true) positions.delete(symbol);
              // Kauf-Pause auch nach dem Signal-Ausstieg (Red-Team 09.10., Task 26):
              // Vorher stempelten nur Risiko-Exits — nach einem Signal-Verkauf
              // durfte dasselbe Symbol im nächsten Scan sofort wieder gekauft werden.
              engineCooldowns[symbol] = now.toISOString();
              cooldownUpdates.push(new FieldPath('engineCooldowns', symbol), now.toISOString());
              await ref.set({ lastTrades: { [symbol]: now.toISOString() } }, { merge: true });
              logger.info(`Strategie-Sell ${uid} ${symbol} („${doc.name}") @ ${data.price}`);
            }
          } else if (dir === 'sell' && !pos && strategy.signals.allowShort === true) {
            // Regelbaum-Short (R2): Verkaufs-Signal ohne Position — gleiche
            // Entry-Guards wie beim Kauf, Level gespiegelt im Broker.
            if (positions.size >= posLimit) { gate.pos_limit += 1; absage(symbol, 'short', 'pos_limit', 'regelbaum', { offen: positions.size, limit: posLimit }); continue; }
            if (cooldownActive(doc.lastTrades?.[symbol], now, cdMin)) { gate.cooldown_aktiv += 1; absage(symbol, 'short', 'cooldown_aktiv', 'regelbaum', { cooldownMin: cdMin }); continue; }
            if (cooldownActive(engineCooldowns[symbol], now, cdMin)) { gate.cooldown_aktiv += 1; absage(symbol, 'short', 'cooldown_aktiv', 'regelbaum', { cooldownMin: cdMin }); continue; }
            if (coreSymbols.has(symbol)) { gate.sockel_besitz += 1; absage(symbol, 'short', 'sockel_besitz', 'regelbaum'); continue; } // hält der Sockel
            const sperreS = entrySperre(symbol, data.atrPct, alleSymbole(), 'short');
            if (sperreS) { absage(symbol, 'short', sperreS, 'regelbaum'); continue; }
            const r = await executeTrade(
              {
                uid,
                symbol,
                side: 'sell',
                price: data.price,
                source: 'engine',
                assetClass: classify(symbol),
                openShort: true,
                stopDistancePct: stopAbstand(symbol, data.atrPct),
                einstiegAtrPct: data.atrPct,
                bucket: bucketKey({ assetClass: classify(symbol), timeframe: tf, signature: 'regelbaum', side: 'short', regime }),
                // Hebel 2: Seitwärts ⇒ halbe Größe, wie beim Regelbaum-Long.
                sizeFactor: regimeGroessenFaktor(regime),
                signalContext: { typ: 'regelbaum', regime },
              },
              clamped,
              scanId,
            );
            absageNachAusfuehrung(symbol, 'short', 'regelbaum', r.executed);
            if (r.executed) {
              executed += 1;
              gebundeneKaufkraft += (r.trade?.qty ?? 0) * (r.trade?.price ?? data.price);
              positions.set(symbol, {
                symbol,
                qty: r.trade?.qty ?? 0,
                avgEntry: r.trade?.price ?? data.price,
                side: 'short',
                stopLoss: null,
                takeProfit: null,
                openedAt: now.toISOString(),
              });
              await ref.set({ lastTrades: { [symbol]: now.toISOString() } }, { merge: true });
              merkeSizing(r, regimeGroessenFaktor(regime), symbol);
              logger.info(`Strategie-Short ${uid} ${symbol} („${doc.name}") @ ${data.price}`);
            }
          }
        }

        if (bookChanged || dirsChanged) {
          const prices = new Map<string, number>();
          for (const sym of doc.symbols) {
            const d = marketData.get(sym);
            if (d) prices.set(sym, d.price);
          }
          /* `update` mit Feldpfaden statt set(merge) (Task 36, Sweep 31.10.):
           * merge mischt verschachtelte Maps — ein von `shadowTrade`
           * gelöschtes (verkauftes) Symbol blieb in `shadow.positions`
           * stehen, sein Erlös lag schon in `balance`, und beim nächsten
           * Ausstiegssignal wurde es erneut gutgeschrieben. Ein Feldpfad
           * ERSETZT die Map; die übrigen `shadow`-Felder bleiben unberührt. */
          const patch: Record<string, unknown> = { updatedAt: now.toISOString() };
          if (dirsChanged) patch.lastDirs = lastDirs;
          if (book && bookChanged) {
            patch['shadow.balance'] = Math.round(book.balance * 100) / 100;
            patch['shadow.positions'] = book.positions;
            patch['shadow.equity'] = shadowEquity(book, prices);
            patch['shadow.updatedAt'] = now.toISOString();
          }
          // Gelöschte Strategie zwischen Lesen und Schreiben: update wirft —
          // das darf den übrigen Scan (Ausstiege!) dieses Kontos nie kosten.
          await ref.update(patch).catch((err: unknown) => logger.warn(`Strategie-Schatten ${ref.path} nicht geschrieben`, err));
        }
      }

      // 3) Konfluenz-Signale gegen die User-Strategie (inkl. Forecast-Vote);
      // Symbole mit zugeordneter publizierter Strategie gehören dieser (oben).
      //
      // Gehandelt wird ALLES, was der Scan geladen hat — nicht mehr die
      // handverlesene Watchlist (Owner-Frage 28.07.). Das Scan-Set kommt
      // aus dem Momentum-Ranking über den ganzen Katalog plus den offenen
      // Positionen; wer es zusätzlich auf eine Watchlist einschränkte,
      // schöbe eine unbegründete Vorauswahl vor eine begründete.
      for (const symbol of marketData.keys()) {
        if (strategyOwned.has(symbol)) continue;
        const data = marketData.get(symbol);
        if (!data) continue;
        // Positionskontext entscheidet über Ein- oder Ausstiegs-Regeln:
        // Der Ausstieg ist bewusst leichter (MA2) — ein verpasster Verkauf
        // kostet Geld, ein verpasster Kauf nur eine Chance.
        // Zeitbasis 'intraday': 5-min-Kerzen + Kurzfrist-Prognose als
        // Forecast-Stimme (die Tages-Prognose passt nicht zum 5-min-Signal).
        const pos = positions.get(symbol) ?? null;
        const sig = computeSignal(
          signalCloses(data, tf),
          data.price,
          strategy.indicators,
          strategy.signals,
          tf === 'intraday'
            ? (data.intradayPct != null ? { predictedPct: data.intradayPct } : null)
            : data.forecast,
          {
            hasPosition: pos !== null,
            ...(pos?.side === 'short' ? { positionSide: 'short' as const } : {}),
            // Ampel-Deckung für die Trendstimme (17.08.): Nur bei `trend`
            // darf ein LONG-Einstieg auf einer MACD-Stimme stehen. Ohne
            // diesen Wert wäre die Regel hier still aus — und der Owner-Go
            // vom 17.08. hätte im Handel keine Wirkung.
            regime,
          },
        );
        // Prognose-Pfeil des Users als zusätzliche gewichtete Stimme
        const vote = predictionVote(predictions.get(symbol), data.price, todayIso);
        /* KI-Kaskade Stufe 2b (06.10.): Ein gegengeprüftes, nicht
         * eingepreistes Urteil stimmt mit dem Gewicht der geforderten
         * Konfluenz mit — es kann einen Einstieg also allein tragen, der dann
         * in PROBEGRÖSSE handelt (kiGroessenFaktor). Ist das KI-Budget heute
         * erschöpft, stimmt ersatzweise das Lexikon mit halbem Gewicht (nie
         * allein genug). Beide NUR ohne Position: Ausstiege laufen über den
         * Risiko-Block oben, damit kein Urteil doppelt wirkt.
         *
         * `ohneKi` ist die Richtung exakt wie vor Stufe 2b. Ohne KI- und
         * Lexikon-Stimme ist `direction` dieselbe Zahl aus derselben
         * Funktion — die Engine handelt dann unverändert. */
        const kiSig = kiFuer(symbol);
        const kiVote = kiStimme(
          kiSig,
          sig.requiredConfluence,
          pos !== null,
          data.price,
          data.atrPct,
          now.getTime(),
          kiGenutzt[symbol] as KiGenutzt | undefined,
          kiGewichtFaktor,
        );
        const lexVote = kiAn
          ? lexikonStimme(
              shadowSentSign(data.news, Math.floor(now.getTime() / 1000))?.sign,
              sig.requiredConfluence,
              pos !== null,
              kiSig,
              kiBudgetErschoepft,
              sig.votes,
            )
          : null;
        const ohneKi = applyPredictionVote(sig, vote);
        const direction = kiVote || lexVote ? mitStimmen(sig, [vote, kiVote, lexVote]).direction : ohneKi;
        // Probegröße, wenn die Richtung OHNE KI/Lexikon nicht zustande käme.
        const kiFaktor = kiGroessenFaktor(ohneKi, direction, kiGewichtFaktor);
        // KI-Alleingang als EIGENER Marker, nicht am Zahlenwert erkannt
        // (Red-Team 08.10., B2): Erreichte der Faktor je 1, verlöre der
        // Alleingang Hebel-Sperre, Probe-Etikett und Bucket zugleich.
        const kiAllein = direction !== 'hold' && ohneKi !== direction;
        if (kiVote && kiSig && kiVote.dir === direction) kiGestimmt.add(`${kiSig.newsId}_${symbol}`);
        // Etiketten fürs Journal und den Steckbrief — nur, was mitgestimmt hat.
        const kiEtikett = (dir: 'buy' | 'sell') => ({
          ...(kiVote && kiSig && kiVote.dir === dir
            ? {
                ki: {
                  newsId: kiSig.newsId,
                  richtung: kiSig.richtung,
                  gewicht: kiVote.weight,
                  staerke: kiSig.staerke,
                  eingepreist: kiSig.eingepreist,
                  probe: kiAllein,
                },
              }
            : {}),
          ...(lexVote && lexVote.dir === dir
            ? { lexikon: { dir: lexVote.dir, weight: lexVote.weight, probe: kiAllein } }
            : {}),
        });
        /* Nach einem ausgeführten Einstieg: zählen und das Urteil als
         * VERBRAUCHT vermerken (Red-Team H3) — ein Urteil, eine Handlung je
         * Konto und Symbol. Nur, wenn die KI-Stimme wirklich mitgewirkt hat. */
        const zaehleKiEinstieg = async (dir: 'buy' | 'sell'): Promise<void> => {
          if (kiVote?.dir === dir && kiSig) {
            kiLauf.einstiege += 1;
            await kiVerbrauchen(symbol, kiSig.newsId);
          }
          if (lexVote?.dir === dir) kiLauf.lexikon += 1;
          if (kiAllein) kiLauf.probe += 1;
        };
        const votesMitKi = (dir: 'buy' | 'sell'): Record<string, 'buy' | 'sell' | 'hold'> => ({
          ...sig.votes,
          ...(kiVote?.dir === dir ? { ki: dir } : {}),
          ...(lexVote?.dir === dir ? { lex: dir } : {}),
        });
        /* Steckbrief-Paar (Red-Team 06.10., H1 — beide Prüfer).
         *
         * `tech` ist der Steckbrief der Technik ALLEIN. An ihm hängen Sperre,
         * Überzeugung und Hebel — genau wie vor Stufe 2b. Die erste Fassung
         * hängte `ki`/`lex` auch an BESTÄTIGENDE Einstiege; der neue
         * Schlüssel hatte n = 0, und eine nachweislich verlierende Sorte lief
         * an der Filtersperre vorbei in voller Größe — sobald nur die KI
         * oder das blinde Lexikon zustimmte.
         *
         * `gebucht` trägt `ki`/`lex` NUR beim Probe-Einstieg (die KI hat die
         * Richtung erst hergestellt), damit dessen Ergebnis getrennt lernt.
         * Gesperrt ist, wenn EINER der beiden gesperrt ist; die Überzeugung
         * nimmt den schwächeren. Ein bestätigender Einstieg wäre ohne KI
         * genauso entstanden — er gehört in den technischen Steckbrief. */
        /** Task 21: t und n des Steckbriefs, der gesperrt hat — nur gelesen. */
        const steckbriefZahlen = (sb: { tech: string; gebucht: string }): Partial<AbsageZahlen> => {
          // Die Zahlen des Steckbriefs, der TATSÄCHLICH gesperrt hat (tech ODER gebucht).
          const tech = bucketVerdict(filterBuckets[sb.tech]);
          const v = tech.blocked ? tech : bucketVerdict(filterBuckets[sb.gebucht]);
          return { steckbriefT: v.t, steckbriefN: v.n };
        };
        const steckbriefe = (dir: 'buy' | 'sell', seite: 'long' | 'short') => {
          const basis = { assetClass: classify(symbol), timeframe: tf, side: seite, regime };
          const tech = bucketKey({ ...basis, signature: signalSignature(sig.votes, dir) });
          const gebucht = kiAllein ? bucketKey({ ...basis, signature: signalSignature(votesMitKi(dir), dir) }) : tech;
          const ueberzeugung = (b: string): number =>
            convictionFactor({ konfluenz, requiredConfluence: clamped.signals.minConfluence, bucket: filterBuckets[b] ?? null });
          return {
            tech,
            gebucht,
            gesperrt: bucketVerdict(filterBuckets[tech]).blocked || bucketVerdict(filterBuckets[gebucht]).blocked,
            ueberzeugung: Math.min(ueberzeugung(tech), ueberzeugung(gebucht)),
          };
        };
        // Überzeugungsstärke der GEWÄHLTEN Richtung, inklusive Prognose-Pfeil
        // — genau die Zahl, an der der Hebel hängt. `sig.confluence` allein
        // wäre falsch, sobald der Pfeil die Richtung gedreht hat.
        const konfluenz =
          direction === 'buy'
            ? sig.buyVotes + (vote?.dir === 'buy' ? vote.weight : 0)
            : sig.sellVotes + (vote?.dir === 'sell' ? vote.weight : 0);
        const allowShort = strategy.signals.allowShort === true;
        // Ausführung IMMER mit der geklammerten Strategie (Audit 26.07.):
        // Positionsgröße und Stop-Level kommen aus der Risiko-Hülle.
        if (direction === 'buy' && pos?.side === 'short') {
          // Kauf-Signal auf offenen Short = Eindecken (Cover). Die
          // Mindest-Haltedauer bremst auch hier (Short-Audit 07.08.): Der
          // Cover IST der Signal-Ausstieg des Shorts — Longs waren gegen das
          // Whipsaw-Rausspucken geschützt, Shorts zahlten es doppelt.
          // Stop/Trailing/Take liefen oben und bleiben jederzeit scharf.
          if (minHoldActive(pos.openedAt, now, wirksameMindesthalte(clamped.engine.minHoldMin, classify(symbol)))) continue;
          const r = await executeTrade(
            {
              uid,
              symbol,
              side: 'buy',
              price: data.price,
              source: 'engine',
              assetClass: classify(symbol),
              signalContext: {
                typ: 'konfluenz',
                votes: sig.votes,
                konfluenz,
                regime,
                /* Hier stand bis zum 22.08. das Herkunfts-Etikett `soloTrend`
                 * — an der einzigen Stelle im ganzen Scan, an der es nie
                 * feuern konnte.
                 *
                 * Dieser Zweig ist der COVER: ein Kauf auf offenem Short,
                 * also der Signal-AUSSTIEG des Shorts. Er verlangt
                 * `exitConfluence` (3) Stimmen; die Bedingung
                 * `konfluenz < minConfluence` (2) ist damit unerreichbar.
                 * Der Kommentar sagte wörtlich, was die Platzierung selbst
                 * vereitelte: „Ohne dieses Feld ließe sich ihr Ertrag später
                 * nicht von dem der übrigen Käufe trennen."
                 *
                 * Folge: Die einzige Frequenz-Kohorte, die es seit dem
                 * 17.08. gibt — Käufe, die nur wegen der Trendstimme
                 * existieren —, war dauerhaft unbeurteilbar. Das Etikett
                 * sitzt jetzt am LONG-EINSTIEG. */
              },
            },
            clamped,
            scanId,
          );
          if (r.executed) {
            executed += 1;
            // Teilausführung: Rest lebt beim Broker weiter, Position bleibt
            // im lokalen Lauf-Buch (s. Kommentar beim Risk-Exit oben).
            if (r.trade?.teilSchluss !== true) positions.delete(symbol);
            // Kauf-Pause auch nach dem Signal-Ausstieg (Red-Team 09.10., Task 26):
            // Vorher stempelten nur Risiko-Exits — nach einem Signal-Verkauf
            // durfte dasselbe Symbol im nächsten Scan sofort wieder gekauft werden.
            engineCooldowns[symbol] = now.toISOString();
            cooldownUpdates.push(new FieldPath('engineCooldowns', symbol), now.toISOString());
            logger.info(`Engine-Cover ${uid} ${symbol} @ ${data.price}`);
          }
        } else if (direction === 'buy' && !pos) {
          // Entry-Guards auch im Classic-Pfad (MA3-Fund 26.07.): Das
          // Positionslimit galt vorher nur für Regelbaum-Käufe — die
          // Konfluenz konnte beliebig viele Positionen öffnen. Und nach
          // einem Risk-Exit hält der Cooldown den Sofort-Rückkauf auf.
          if (positions.size >= posLimit) { gate.pos_limit += 1; absage(symbol, 'long', 'pos_limit', 'konfluenz', { offen: positions.size, limit: posLimit }); continue; }
          if (cooldownActive(engineCooldowns[symbol], now, cdMin)) { gate.cooldown_aktiv += 1; absage(symbol, 'long', 'cooldown_aktiv', 'konfluenz', { cooldownMin: cdMin }); continue; }
          if (coreSymbols.has(symbol)) { gate.sockel_besitz += 1; absage(symbol, 'long', 'sockel_besitz', 'konfluenz'); continue; } // hält der Sockel
          const sperreL = entrySperre(symbol, data.atrPct, alleSymbole(), 'long');
          if (sperreL) { absage(symbol, 'long', sperreL, 'konfluenz'); continue; }
          // Steckbrief des Einstiegs (Trade-Filter, scharf seit 02.08.):
          // Sorten, deren EIGENE Historie n≥30 und t≤−1,5 zeigt, werden
          // nicht mehr gehandelt — nur gezählt. Exits bleiben frei.
          const sb = steckbriefe('buy', 'long');
          const bucket = sb.gebucht;
          if (sb.gesperrt) {
            gate.filter_blockiert += 1;
            absage(symbol, 'long', 'filter_blockiert', 'konfluenz', steckbriefZahlen(sb));
            continue;
          }
          // Überzeugungs-Sizing (Owner 01.08.): Einsatz folgt messbarer
          // Überzeugung — Konfluenz-Überschuss plus REALISIERTE Kante des
          // Steckbriefs; nachweislich schwache Sorten handeln halbiert.
          // Klassen-Regler (04.08.) multipliziert auf die Überzeugung. Der
          // Broker deckelt das Produkt weiterhin bei 1,5 und die
          // Klumpengrenze bleibt die letzte Instanz — die beiden Faktoren
          // können sich also nicht zu einem Hebel aufaddieren.
          const sizeFactor =
            sb.ueberzeugung * klassenGewicht(clamped, symbol) * regimeGroessenFaktor(regime) * kiFaktor;
          // Ein Probe-Einstieg (nur durch KI/Lexikon) bekommt nie Hebel —
          // die Hebel-Ampel ist für bestätigte Überzeugung gebaut.
          const budget = kiAllein ? null : hebelBudget(konfluenz, {
            bucket: filterBuckets[sb.tech] ?? null,
            side: 'long',
            symbol,
            edgeMultiple: kostenVielfaches(symbol, data.atrPct),
          });
          const r = await executeTrade(
            {
              uid,
              symbol,
              side: 'buy',
              price: data.price,
              source: 'engine',
              assetClass: classify(symbol),
              stopDistancePct: stopAbstand(symbol, data.atrPct),
              einstiegAtrPct: data.atrPct,
              bucket,
              sizeFactor,
              ...(budget ? { margin: budget } : {}),
              signalContext: {
                typ: 'konfluenz',
                votes: sig.votes,
                konfluenz,
                minKonfluenz: clamped.signals.minConfluence,
                ...(vote ? { forecast: { dir: vote.dir, weight: vote.weight } } : {}),
                ...kiEtikett('buy'),
                regime,
                /* Herkunfts-Etikett (18.08., hierher versetzt 22.08.):
                 * Dieser Kauf stand auf WENIGER Stimmen, als die Konfluenz
                 * sonst verlangt — er existiert also nur wegen der
                 * Trendstimme vom 17.08. (`trendSolo` senkt die Kaufschwelle
                 * bei Ampel „trend" von minConfluence 2 auf EINE
                 * MACD-Stimme, engine.ts).
                 *
                 * NUR hier, nicht am Short-Einstieg daneben: Ein Short
                 * verlangt `sellVotes >= entryReq`, dort ist
                 * `konfluenz < minConfluence` genauso unerreichbar wie im
                 * Cover-Zweig oben. Ein Etikett, das nie gesetzt wird,
                 * täuscht eine leere Kohorte vor.
                 *
                 * Rein additiv: Es ändert sich keine Order, keine Größe und
                 * keine Schwelle. Was sich ändert, ist die Beurteilbarkeit —
                 * und davon hängt ab, ob `signals.trendSolo` bleibt.
                 *
                 * Der Herzschlag-Zähler `trendSolo.erzeugt` beantwortet das
                 * NICHT: Er fängt in jedem Scan wieder bei 0 an und wird
                 * alle fünf Minuten überschrieben. Eine 0 dort heißt „in
                 * diesem Lauf keine", nicht „die Kohorte ist leer". Deshalb
                 * hängt das Etikett am Trade-Datensatz, wo es kumuliert. */
                // Nicht bei KI-Probe: Dort steht die Konfluenz unter der Latte,
                // weil die KI den Einstieg trägt — nicht die Trendstimme.
                ...(konfluenz < clamped.signals.minConfluence && !kiAllein ? { soloTrend: true } : {}),
              },
            },
            clamped,
            scanId,
          );
          absageNachAusfuehrung(symbol, 'long', 'konfluenz', r.executed);
          if (r.executed) {
            executed += 1;
            gebundeneKaufkraft += (r.trade?.qty ?? 0) * (r.trade?.price ?? data.price);
            // Map mitführen: Ein Symbol kann in der Watchlist doppelt stehen —
            // ohne das versuchte der Scan denselben Kauf zweimal (der Broker
            // lehnt transaktional ab, aber der Aufruf ist unnötig). Die Level
            // bleiben null: Risk-Exits liefen für diesen Scan bereits oben.
            positions.set(symbol, {
              symbol,
              qty: r.trade?.qty ?? 0,
              avgEntry: r.trade?.price ?? data.price,
              stopLoss: null,
              takeProfit: null,
              openedAt: r.trade?.executedAt ?? now.toISOString(),
            });
            merkeSizing(r, sizeFactor, symbol);
            await zaehleKiEinstieg('buy');
            logger.info(`Engine-Buy ${uid} ${symbol} @ ${data.price}${kiAllein ? ' (KI-Probe)' : ''}`);
          }
        } else if (direction === 'sell' && pos && pos.side !== 'short') {
          // Signal-Ausstieg erst nach der Mindest-Haltedauer. Die Risiko-Exits
          // (Stop, Trailing, Take) sind oben in diesem Scan bereits gelaufen —
          // das Sicherheitsnetz bleibt also jederzeit scharf, gebremst wird
          // nur das Rausspucken durch eine gekippte Indikator-Stimme.
          if (minHoldActive(pos.openedAt, now, wirksameMindesthalte(clamped.engine.minHoldMin, classify(symbol)))) continue;
          const r = await executeTrade(
            {
              uid,
              symbol,
              side: 'sell',
              price: data.price,
              source: 'engine',
              assetClass: classify(symbol),
              signalContext: { typ: 'konfluenz', votes: sig.votes, konfluenz, regime },
            },
            clamped,
            scanId,
          );
          if (r.executed) {
            executed += 1;
            // Teilausführung: Rest lebt beim Broker weiter, Position bleibt
            // im lokalen Lauf-Buch (s. Kommentar beim Risk-Exit oben).
            if (r.trade?.teilSchluss !== true) positions.delete(symbol);
            // Kauf-Pause auch nach dem Signal-Ausstieg (Red-Team 09.10., Task 26):
            // Vorher stempelten nur Risiko-Exits — nach einem Signal-Verkauf
            // durfte dasselbe Symbol im nächsten Scan sofort wieder gekauft werden.
            engineCooldowns[symbol] = now.toISOString();
            cooldownUpdates.push(new FieldPath('engineCooldowns', symbol), now.toISOString());
            logger.info(`Engine-Sell ${uid} ${symbol} @ ${data.price}`);
          }
        } else if (direction === 'sell' && !pos && allowShort) {
          // Leerverkauf (Opt-in): Verkaufs-Signal ohne Position eröffnet
          // einen Short — gleiche Entry-Guards wie beim Kauf (Limit,
          // Cooldown), gleiche Risiko-Hülle, Level gespiegelt im Broker.
          if (positions.size >= posLimit) { gate.pos_limit += 1; absage(symbol, 'short', 'pos_limit', 'konfluenz', { offen: positions.size, limit: posLimit }); continue; }
          if (cooldownActive(engineCooldowns[symbol], now, cdMin)) { gate.cooldown_aktiv += 1; absage(symbol, 'short', 'cooldown_aktiv', 'konfluenz', { cooldownMin: cdMin }); continue; }
          if (coreSymbols.has(symbol)) { gate.sockel_besitz += 1; absage(symbol, 'short', 'sockel_besitz', 'konfluenz'); continue; } // hält der Sockel
          const sperreS = entrySperre(symbol, data.atrPct, alleSymbole(), 'short');
          if (sperreS) { absage(symbol, 'short', sperreS, 'konfluenz'); continue; }
          const sb = steckbriefe('sell', 'short');
          const bucket = sb.gebucht;
          if (sb.gesperrt) {
            gate.filter_blockiert += 1;
            absage(symbol, 'short', 'filter_blockiert', 'konfluenz', steckbriefZahlen(sb));
            continue;
          }
          // Klassen-Regler (04.08.) multipliziert auf die Überzeugung. Der
          // Broker deckelt das Produkt weiterhin bei 1,5 und die
          // Klumpengrenze bleibt die letzte Instanz — die beiden Faktoren
          // können sich also nicht zu einem Hebel aufaddieren.
          const sizeFactor =
            sb.ueberzeugung * klassenGewicht(clamped, symbol) * regimeGroessenFaktor(regime) * kiFaktor;
          const budget = kiAllein ? null : hebelBudget(konfluenz, {
            bucket: filterBuckets[sb.tech] ?? null,
            side: 'short',
            symbol,
            edgeMultiple: kostenVielfaches(symbol, data.atrPct),
          });
          const r = await executeTrade(
            {
              uid,
              symbol,
              side: 'sell',
              price: data.price,
              source: 'engine',
              assetClass: classify(symbol),
              openShort: true,
              stopDistancePct: stopAbstand(symbol, data.atrPct),
              einstiegAtrPct: data.atrPct,
              bucket,
              sizeFactor,
              ...(budget ? { margin: budget } : {}),
              signalContext: {
                typ: 'konfluenz',
                votes: sig.votes,
                konfluenz,
                minKonfluenz: clamped.signals.minConfluence,
                ...(vote ? { forecast: { dir: vote.dir, weight: vote.weight } } : {}),
                ...kiEtikett('sell'),
                regime,
              },
            },
            clamped,
            scanId,
          );
          absageNachAusfuehrung(symbol, 'short', 'konfluenz', r.executed);
          if (r.executed) {
            executed += 1;
            await zaehleKiEinstieg('sell');
            gebundeneKaufkraft += (r.trade?.qty ?? 0) * (r.trade?.price ?? data.price);
            positions.set(symbol, {
              symbol,
              qty: r.trade?.qty ?? 0,
              avgEntry: r.trade?.price ?? data.price,
              side: 'short',
              stopLoss: null,
              takeProfit: null,
              openedAt: r.trade?.executedAt ?? now.toISOString(),
            });
            merkeSizing(r, sizeFactor, symbol);
            logger.info(`Engine-Short ${uid} ${symbol} @ ${data.price}`);
          }
        }
      }

      // Risk-Exit-Cooldowns persistieren (ein Write je User und Scan, nur
      // bei Änderung). update() ersetzt GENAU dieses Feld durch die
      // bereinigte Map — set/merge würde weggeräumte Einträge liegen lassen,
      // set ohne merge das ganze User-Doc (Wallet!) plattmachen.
      if (cooldownUpdates.length > 0) {
        await (userDoc.ref.update as (...a: unknown[]) => Promise<unknown>)(
          ...cooldownUpdates,
        ).catch(() => undefined);
      }

      // „Warum NICHT gekauft" (Task 21): EIN merge-Write je Konto und Scan,
      // nur wenn es Absagen gab — parallel, erst am Laufende abgewartet und
      // abgefangen: Ein Schreibfehler hier berührt keinen Trade.
      if (absagen.size > 0) {
        absagenSchreiben.push(
          Promise.resolve()
            .then(() => userDoc.ref.collection('absagen').doc(handelstagET(now))
              .set(absagenFeld(absagen, handelstagET(now), now.toISOString(), (n) => FieldValue.increment(n)), { merge: true }))
            .catch((err: unknown) => logger.warn(`Absagen für ${uid} nicht geschrieben`, err)),
        );
      }

      // Schatten-Flotte des Auto-Tuners (MT2): Jede Parameter-Variante rechnet
      // denselben Scan auf ihrem eigenen virtuellen Konto mit. Das kostet
      // KEINEN zusätzlichen Fetch — die Marktdaten liegen schon hier — und
      // liefert Out-of-Sample-Evidenz, aus der autoTune täglich entscheidet.
      // Ein Fehler hier darf den echten Handel niemals stören, deshalb der
      // eigene Fang.
      if (userDoc.get('settings.autoTune') !== false) {
        try {
          // DIESELBE Auswahl wie autoTune (flottenAuswahl, K-7): Die Flotte
          // führt Schattenkonten für genau die Varianten, die der Tuner
          // abends bewertet — vorher wählten beide verschieden, sobald
          // meta/tuneGlobal Priors hatte.
          const variants = flottenAuswahl(clamped, tunePriors);
          if (variants.length > 0) {
            const fleetRef = userDoc.ref.collection('tuning').doc('fleet');
            const vorher =
              ((await fleetRef.get()).get('variants') as FleetState | undefined) ?? {};
            // Die Flotte sieht GENAU dieselben Symbole wie der echte Pfad.
            // Das ist der ganze Zweck der Schatten-Rechnung: Eine Variante,
            // die auf einer anderen Symbolmenge liefe, wäre nicht
            // vergleichbar — und ein nicht vergleichbares Ergebnis ist
            // schlimmer als gar keines, weil es befördert werden könnte.
            const fleetSymbols = [...marketData.keys()];
            const { state, entfernt } = stepFleet(
              variants,
              marketData,
              vorher,
              fleetSymbols,
              now,
              // Hebel 2: Die Flotte misst unter denselben Cooldown-Bedingungen
              // wie der echte Pfad — cooldownMin ist eine Tuner-Grid-Achse,
              // und ein Varianten-Sieger, der live gebremst würde, wäre eine
              // Fehlmessung.
              regime,
            );
            await fleetRef.set(
              { variants: fleetSchreibfeld(state, entfernt), updatedAt: now.toISOString() },
              { merge: true },
            );
          }
        } catch (err) {
          logger.warn(`Schatten-Flotte für ${uid} übersprungen`, err);
        }
      }
    } catch (err) {
      logger.error(`Auto-Trading-Fehler für ${uid}`, err);
    }
  }
  await Promise.allSettled(absagenSchreiben);
  // Stufe 3: markieren, welche Urteile tatsächlich gestimmt haben — der
  // Bewertungslauf zählt nur diese als „wirksam" (nur Zeitstempel, kein Konto).
  if (kiGestimmt.size > 0) {
    const b = db.batch();
    for (const id of kiGestimmt) b.set(db.doc(`kiUrteile/${id}`), { gestimmtAt: new Date().toISOString() }, { merge: true });
    await b.commit().catch((err) => logger.warn('kiUrteile.gestimmtAt nicht geschrieben', err));
  }
  return {
    executed,
    gate,
    ki: kiLauf,
    regimeKante: kanteJeRegime(filterBuckets),
    konten,
    broker,
    sizing: fasseSizingSchatten(sizingAlle),
    nachbuchung: nachbuchungLauf,
  };
}

/** Obergrenze des zentralen Scan-Sets (Kosten-Guard). */
const MAX_SCAN_SYMBOLS = 40;

/**
 * Wie viele Schreibvorgänge ein Batch trägt, bevor er abgegeben wird.
 *
 * Firestore committet höchstens 500 Operationen je Batch. 450 lässt Luft für
 * den Zustands-Schreibvorgang am Ende und für künftige Felder, ohne dass
 * jemand nachrechnen muss.
 */
export const BATCH_MAX = 450;

/**
 * Ein Batch, der abgibt, bevor er überläuft.
 *
 * ── Der Audit-Befund vom 11.08. ───────────────────────────────────────────
 *
 * `supplyCatalog` sammelte ALLES in einem einzigen Batch: einen
 * Schreibvorgang je versorgtem Symbol, zwei je Tageskerze, plus den Zustand.
 * Bei 132 Katalog-Symbolen sind das ~153 Operationen — unauffällig. Die Zahl
 * wächst aber mit dem Universum, und `zuHolen` ist in der Katalogbreite
 * ungedeckelt (`zuVersorgende` deckelt nur die ERSTversorgung).
 *
 * Ab rund 479 offenen Symbolen reißt das Limit. Der Fehler wäre nicht laut,
 * sondern lähmend: Der `catch` in `runScan` schreibt `lastError` und macht
 * weiter — verloren geht der GESAMTE Batch, inklusive `versorgt` und
 * `barCursor`. Jeder Folgescan startet damit vom selben Zustand und scheitert
 * identisch. Die Marktübersicht fröre dauerhaft ein, während der Heartbeat
 * „läuft" meldet.
 *
 * Mit dem Alpaca-Universum (~10.000 Symbole) wären es rund 8.000 Operationen
 * in der US-Session. Der Fix gehört deshalb VOR den Ausbau, nicht danach.
 *
 * ── Was die Aufteilung kostet ─────────────────────────────────────────────
 *
 * Die Atomarität über den ganzen Lauf. Bricht ein mittlerer Block ab, sind
 * die vorigen geschrieben und der Zustand am Ende nicht — der nächste Lauf
 * holt dieselben Symbole erneut. Alle Schreibvorgänge hier sind `merge` auf
 * feste Dokument-Kennungen, also idempotent; ein doppelter Lauf schreibt
 * denselben Kurs zweimal. Das ist deutlich besser als „alles oder nichts",
 * wo „nichts" den Scan dauerhaft blockiert.
 */
export function sammelBatch(
  db: ReturnType<typeof getFirestore>,
  max = BATCH_MAX,
): {
  set: (ref: unknown, daten: unknown, opts?: unknown) => Promise<void>;
  fertig: () => Promise<void>;
  bloecke: () => number;
} {
  let batch = db.batch();
  let offen = 0;
  let abgegeben = 0;
  return {
    async set(ref, daten, opts): Promise<void> {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (batch.set as any)(ref, daten, opts ?? {});
      offen += 1;
      if (offen >= max) {
        await batch.commit();
        abgegeben += 1;
        batch = db.batch();
        offen = 0;
      }
    },
    async fertig(): Promise<void> {
      if (offen > 0) {
        await batch.commit();
        abgegeben += 1;
        offen = 0;
      }
    },
    bloecke: () => abgegeben,
  };
}

/**
 * Watchlist-Union aller laufenden Konten — je Konto geklemmt und gefiltert.
 *
 * Zweite Verteidigungslinie zum Firestore-Regel-Fix vom 11.08. Bis dahin
 * konnte ein Konto `settings.strategy` direkt schreiben und damit die beiden
 * Prüfungen aus `saveStrategy` umgehen, die hier zählen: die Länge
 * (MAX_WATCHLIST) und die Katalog-Zugehörigkeit.
 *
 * Warum das trotz geschlossener Regel noch nötig ist:
 *
 *  1. Bestandsdokumente. Was vor dem Fix geschrieben wurde, steht weiter da;
 *     eine Regel wirkt nur auf neue Schreibvorgänge.
 *  2. Die Watchlist steht in `selectScanSymbols` VOR Ranking, Defaults und
 *     Katalog. Ein einziges Konto mit überlanger Liste füllt damit das
 *     gesamte Kontingent und verdrängt die Symbole aller anderen Konten.
 *  3. `isTradable` prüft die KLASSE, nicht den Katalog: `classify` ordnet
 *     jedes unbekannte Kürzel `stocks_us` zu, also gilt auch `MUELLXYZ` als
 *     handelbar. Ohne diesen Filter gingen Fantasie-Symbole an die
 *     Kursquelle — Aufrufe, die nur kosten und nie etwas liefern.
 *
 * Dasselbe Muster wie `clampStrategyRisk`: Die Ausführung verlässt sich nicht
 * darauf, dass das Dokument in Ordnung ist.
 */
export function watchlistUnion(
  jeKonto: readonly unknown[],
  katalog: ReadonlySet<string> = new Set(allSymbols()),
  maxJeKonto: number = MAX_WATCHLIST,
): string[] {
  const union: string[] = [];
  for (const liste of jeKonto) {
    if (!Array.isArray(liste)) continue;
    let genommen = 0;
    for (const sym of liste as unknown[]) {
      if (genommen >= maxJeKonto) break;
      if (typeof sym !== 'string' || !katalog.has(sym)) continue;
      union.push(sym);
      genommen += 1;
    }
  }
  return union;
}

/**
 * Scan-Set = Default-Watchlist ∪ alle User-Watchlists (M3: der Picker macht
 * Symbole wählbar; der nächste Scan versorgt sie zentral mit Daten).
 */
/**
 * Welche Symbole der Scan beobachtet — die Reihenfolge IST die Priorität,
 * weil `max` abschneidet.
 *
 * Pur gehalten, damit die Rangfolge prüfbar ist: Sie entscheidet, was
 * überhaupt handelbar ist. Ein Fehler hier fällt nirgends auf — es fehlt
 * einfach ein Symbol, und niemand vermisst, was er nie gesehen hat.
 *
 *  1. **Offene Positionen** — immer und zuerst (Verkaufs-Sicherheit 26.07.).
 *     Eine Position, die aus der Beobachtung fiele, verlöre jeden
 *     Exit-Pfad: Stop-Loss, Take-Profit, Konfluenz-Verkauf. Sie muss
 *     beobachtet bleiben, bis sie geschlossen ist — auch wenn ihr Symbol
 *     im Ranking auf Platz 150 steht.
 *  2. **Die Rangliste** des täglichen Momentum-Laufs über den ganzen
 *     Katalog. Bis 27.07. standen hier die handverlesenen Watchlists der
 *     Nutzer — eine Vorauswahl ohne jede Begründung.
 *  3. **Defaults** als Boden. Greift am ersten Tag (noch kein Ranking) und
 *     wenn der Marktfilter die Rangliste kurz hält.
 *  4. **Katalog** als letzter Boden — nur, wenn 1–3 nichts Offenes hergeben.
 *
 * ── Marktzeit gehört in die AUSWAHL, nicht dahinter (Audit-Befund A1) ───────
 *
 * Bis 28.07. wählte diese Funktion die globalen Top-N und `runScan` warf
 * danach alles weg, dessen Klasse gerade geschlossen ist. Das Ergebnis war
 * live messbar: `lastRunSkipped: market_closed` um 12:35 UTC — obwohl Krypto
 * rund um die Uhr handelt und im Katalog steht. Die Default-Liste enthält
 * nur US-Aktien, also tat der Scan außerhalb 13:30–20:00 UTC gar nichts:
 * rund 70 % der Zeit plus Wochenenden.
 *
 * Der Fehler verschwindet nicht mit der ersten Rangliste. Sind deren Top-40
 * überwiegend Aktien — was bei einem aktienlastigen Katalog der Normalfall
 * ist —, bleibt der Scan nachts fast leer. Deshalb filtert `isOpen` schon
 * BEIM Füllen: Das Kontingent geht an die bestplatzierten Symbole, die
 * gerade auch handelbar sind.
 *
 * Positionen bleiben ausdrücklich UNGEFILTERT. Ob ihre Börse offen ist,
 * entscheidet später der Handelspfad; hier ausgesiebt zu werden hieße, eine
 * offene Position aus den Augen zu verlieren — genau das, was Punkt 1
 * verhindert.
 */
export function selectScanSymbols(args: {
  positions: string[];
  /** Watchlists der Konten mit laufender Engine (Fund 01.08.): Die Engine
   *  verspricht, „deine Watchlist" zu handeln — dann muss der Scan sie auch
   *  BEOBACHTEN. Vorher deckten nur Ranking + Default-Liste den Einstieg ab;
   *  ein Konto mit eigener Auswahl konnte nie einen Trade eröffnen. */
  watchlists?: string[];
  ranking: string[];
  defaults: string[];
  /** Letzter Boden (ganzer Katalog), falls 1–3 nichts Offenes liefern. */
  catalog?: string[];
  max: number;
  /** Ist die Asset-Klasse dieses Symbols gerade handelbar? Default: alles. */
  isOpen?: (symbol: string) => boolean;
  /**
   * Darf in dieser Anlageklasse überhaupt gehandelt werden? (05.08.)
   *
   * `false` heißt: KEIN laufendes Konto gewichtet sie über null — der Regler
   * steht überall auf 0. Solche Symbole bekommen nur noch das Kontingent
   * unten, statt die Tiefenplätze zu füllen.
   *
   * Default: alles aktiv (Verhalten wie vorher, wenn niemand etwas übergibt).
   */
  klasseAktiv?: (symbol: string) => boolean;
  /**
   * Wie viele Plätze abgeschaltete Klassen behalten (Anteil 0…1).
   *
   * Sie GANZ auszusperren wäre die naheliegende Sparmaßnahme und wäre der
   * fünfte Fall desselben Fehlers, den dieses Projekt schon viermal hatte:
   * Eine Sperre, die zugleich die Messung beendet, die sie korrigieren
   * würde. Ohne 5-min-Daten misst der Schatten nichts mehr, und ein
   * Abschalten wäre endgültig — auch wenn die Klasse wieder trägt.
   *
   * Mit Kontingent bleibt die Messung am Leben, und die Mehrheit der teuren
   * Tiefenplätze geht dorthin, wo tatsächlich gehandelt wird.
   */
  schattenAnteil?: number;
}): string[] {
  const offen = args.isOpen ?? ((): boolean => true);
  const aktiv = args.klasseAktiv ?? ((): boolean => true);
  const set = new Set<string>();
  for (const sym of args.positions) set.add(sym); // ungedeckelt: siehe 1.

  /* Zwei Durchgänge statt einem: erst die handelnden Klassen, dann — bis zum
   * Kontingent — die abgeschalteten. Ein einziger Durchgang in
   * Prioritätsreihenfolge würde sonst 13 Krypto-Symbole aus der Watchlist
   * vor das erste handelbare Symbol des Rankings setzen, nur weil die
   * Watchlist zuerst drankommt. */
  const schattenPlaetze = Math.max(
    0,
    Math.floor(args.max * Math.min(1, Math.max(0, args.schattenAnteil ?? 0.2))),
  );
  const gruppen = (): string[][] => [
    args.watchlists ?? [],
    args.ranking,
    args.defaults,
    args.catalog ?? [],
  ];
  let imSchatten = 0;

  /* Drei Durchgänge, in dieser Reihenfolge:
   *
   *  1. Handelnde Klassen bis `max − schattenPlaetze`.
   *  2. Abgeschaltete Klassen, aber HÖCHSTENS `schattenPlaetze` Stück.
   *  3. Auffüllen mit handelnden Klassen bis `max`.
   *
   * Der dritte Durchgang darf ausdrücklich KEINE abgeschalteten mehr
   * aufnehmen — sonst wäre das Kontingent aus Schritt 2 wirkungslos, und
   * genau das hat der Test gefunden, bevor es live ging. */
  for (const gruppe of gruppen()) {
    for (const sym of gruppe) {
      if (set.size >= args.max - schattenPlaetze) break;
      if (sym && isTradable(sym) && offen(sym) && aktiv(sym)) set.add(sym);
    }
  }
  for (const gruppe of gruppen()) {
    for (const sym of gruppe) {
      if (imSchatten >= schattenPlaetze || set.size >= args.max) break;
      if (!sym || !isTradable(sym) || !offen(sym) || aktiv(sym) || set.has(sym)) continue;
      set.add(sym);
      imSchatten += 1;
    }
  }
  for (const gruppe of gruppen()) {
    for (const sym of gruppe) {
      if (set.size >= args.max) break;
      // NICHT handelbare Symbole fliegen aus der Tiefenanalyse (Befund
      // 28.07.): Am 28.07. waren 25 der 40 tief analysierten Symbole
      // Aktienindizes, die kein Broker verkauft. Wir haben also Indikatoren,
      // Prognosen und Intraday-Kerzen für Dinge gerechnet, die niemals eine
      // Position werden können — und die 40 Plätze denen weggenommen, die es
      // könnten. Beobachtet werden sie weiterhin (Katalog-Versorgung, Charts,
      // Marktfilter); nur die teure Tiefe bekommen sie nicht mehr.
      //
      // Offene Positionen sind oben schon drin und bleiben es — auch wenn
      // ein Symbol nachträglich als nicht handelbar gilt. Eine Position ohne
      // frische Daten verlöre ihren Stop-Loss.
      if (sym && isTradable(sym) && offen(sym) && aktiv(sym)) set.add(sym);
    }
  }
  if (imSchatten > 0) {
    logger.info(`Scan-Set: ${imSchatten} Platz/Plätze für abgeschaltete Klassen (Schatten misst weiter)`);
  }
  return [...set];
}

/**
 * Union der aktiven Klassen über die Regler-Maps aller laufenden Konten.
 *
 * `null` heißt „kein Filter — alles aktiv": entweder hat gar kein Konto
 * Regler, oder mindestens eines hat keine — und ein Konto ohne Regler
 * handelt in allen Klassen, womit die Frage gegenstandslos ist.
 *
 * Sparse-Map-Falle (05.08.): Die Map darf LÜCKEN haben — das UI-Formular
 * schreibt zwar alle Klassen, aber der Auto-Regler schreibt `{...bestand}`
 * zurück und ältere Konten kennen neu hinzugekommene Klassen nicht. Beim
 * HANDELN gilt ein fehlender Regler als 1 (`klemmeGewicht(undefined)`);
 * zählte der Scan nur explizite `> 0`-Einträge, wären dieselben Klassen im
 * Scan abgeschaltet und im Handel aktiv — das Konto würde still auf die
 * Schatten-Quote verengt. Deshalb: fehlend = aktiv, exakt wie beim Handeln.
 * Inaktiv ist nur, was ausdrücklich auf 0 steht.
 */
export function aktiveKlassenAusGewichten(
  maps: Array<Record<string, number> | undefined>,
): Set<string> | null {
  const gefunden = new Set<string>();
  let mitReglern = 0;
  for (const w of maps) {
    if (!w || Object.keys(w).length === 0) return null;
    mitReglern += 1;
    for (const kl of Object.keys(CATALOG)) {
      const g = w[kl];
      if (g === undefined || g > 0) gefunden.add(kl);
    }
  }
  return mitReglern > 0 ? gefunden : null;
}

async function collectScanSymbols(now: Date, uhrOffen: boolean | null = null): Promise<string[]> {
  const db = getFirestore();

  let positions: string[] = [];
  try {
    const posSnap = await db.collectionGroup('positions').select().get();
    positions = posSnap.docs.map((d) => d.id);
  } catch (err) {
    logger.warn('Positions-Symbole nicht lesbar — Scan ohne Positions-Union', err);
  }

  // Bewertet werden ALLE Katalog-Symbole — das tut `momentumRun` täglich
  // über die volle Tages-Historie. Was hier ausgewählt wird, ist etwas
  // anderes: welche Symbole der 5-Minuten-Scan intraday BEOBACHTET. Beides
  // gleichzusetzen wäre teuer und brächte nichts — 166 Symbole alle fünf
  // Minuten mit 5-min-Bars, RSI, MACD und Bollinger zu holen, kostet das
  // Vielfache und liefert für Rang 120 eine Information, auf die niemand
  // handelt. Breit bewerten, schmal beobachten.
  let ranking: string[] = [];
  try {
    const top = (await db.doc('meta/momentum').get()).get('top') as
      | Array<{ symbol?: unknown }>
      | undefined;
    ranking = (top ?? [])
      .map((e) => e?.symbol)
      .filter((sym): sym is string => typeof sym === 'string' && sym.length > 0);
  } catch (err) {
    logger.warn('Momentum-Ranking nicht lesbar', err);
  }

  // Watchlists aller Konten mit laufender Engine — Einstiegs-Kandidaten
  // haben Vorrang vor dem Ranking (das Ranking ist ein Vorschlag, die
  // Watchlist eine Entscheidung des Users).
  let watchlists: string[] = [];
  /**
   * Klassen, in denen MINDESTENS EIN laufendes Konto handeln darf (05.08.).
   *
   * Der Scan ist geteilt, die Regler sind es nicht — deshalb die
   * Oder-Verknüpfung: Eine Klasse gilt als aktiv, sobald irgendein Konto sie
   * über null gewichtet ODER gar keinen Regler für sie hat (Semantik in
   * `aktiveKlassenAusGewichten`). Alles andere wäre gegenüber dem einen
   * Nutzer unfair, der sie eingeschaltet hat.
   *
   * `null` heißt „konnte nicht ermittelt werden" — dann gilt wie bisher
   * alles als aktiv. Ein Lesefehler darf den Scan nicht verengen.
   */
  let aktiveKlassen: Set<string> | null = null;
  try {
    const engSnap = await db
      .collection('users')
      .where('settings.strategy.engine.running', '==', true)
      .select(
        'settings.strategy.watchlist',
        'settings.strategy.engine.classWeights',
        // Für den Zugangs-Filter unten — ohne dieses Feld läse
        // `accessLevelOf` überall „freigeschaltet" (s. dort).
        'accessLevel',
      )
      .get();
    /* NUR freigeschaltete Konten formen den gemeinsamen Scan (Befund 23.08.).
     *
     * Diese Abfrage filterte bis heute allein auf `engine.running` — und
     * `saveStrategy` verlangt fürs Einschalten nur eine bestätigte E-Mail,
     * nicht die Freischaltung. Wer sich anmeldete, die Mail bestätigte und
     * die Engine einschaltete, konnte damit OHNE je freigeschaltet zu sein:
     *
     *   - Symbole ins gemeinsame Scan-Set drücken. Die Watchlist steht im
     *     Symbol-Kontingent VOR Ranking und Katalog, verdrängt also die
     *     Symbole aller anderen.
     *   - Über `classWeights` eine Anlageklasse für ALLE aktivieren — die
     *     Verknüpfung darüber ist bewusst ein ODER.
     *
     * Beides ist Einfluss auf fremde Konten, den ein Wartender nicht haben
     * soll. Der Zugangs-Filter gehört deshalb hierher und nicht nur dorthin,
     * wo gehandelt wird.
     *
     * `mayTrade` liest ein FEHLENDES `accessLevel` als freigeschaltet — das
     * ist für Bestandskonten richtig und bleibt so. */
    const zugelassen = engSnap.docs.filter((d) => mayTrade(d.data()));
    watchlists = watchlistUnion(
      zugelassen.map((d) => d.get('settings.strategy.watchlist') as unknown),
      // Katalog ∪ Alpaca-Universum (Stufe 3, Task 121): `saveStrategy` lässt
      // Universums-Symbole inzwischen auf die Watchlist — der Scan muss sie
      // also auch BEOBACHTEN, sonst gäbe es nie einen Kurs und damit nie
      // einen Trade. Der Fantasie-Filter (MUELLXYZ) bleibt voll wirksam:
      // Das Universum enthält nur broker-verifizierte Papiere, und bei
      // Lesefehlern ist es leer — dann gilt wie bisher nur der Katalog.
      new Set([...allSymbols(), ...(await ladeUniversumSymbole())]),
    );
    aktiveKlassen = aktiveKlassenAusGewichten(
      // Dieselbe Menge wie oben: Wer nicht handeln darf, schaltet auch keine
      // Klasse für andere frei.
      zugelassen.map(
        (d) =>
          d.get('settings.strategy.engine.classWeights') as
            | Record<string, number>
            | undefined,
      ),
    );
  } catch (err) {
    logger.warn('Watchlists nicht lesbar — Scan ohne Watchlist-Union', err);
  }
  return schmiedeAuswahl(aktiveKlassen);

  /** Auswahl mit dem ermittelten Klassen-Filter bauen (eine Stelle, ein Aufruf). */
  function schmiedeAuswahl(aktiv: Set<string> | null): string[] {
    const symbols = selectScanSymbols({
      positions,
      watchlists,
      ranking,
      defaults: [...DEFAULT_STRATEGY.watchlist],
      catalog: allSymbols(),
      max: MAX_SCAN_SYMBOLS,
      isOpen: (sym) => offenMitUhr(sym, now, uhrOffen),
      ...(aktiv ? { klasseAktiv: (sym: string): boolean => aktiv.has(classify(sym)) } : {}),
    });
    logger.info(
      `Scan-Set: ${symbols.length} Symbole (${positions.length} Positionen, `
        + `${ranking.length} im Ranking, aktive Klassen: ${aktiv ? [...aktiv].join('/') : 'alle'})`,
    );
    return symbols;
  }
}

/**
 * Wie viele Tageskerzen je Scan exakt nachgezogen werden.
 *
 * Die Kurse kommen seit dem Batch-Umbau für den GANZEN Katalog aus einem
 * Spark-Request-Bündel. Was Spark nicht liefert, ist die Tageskerze mit
 * Open/High/Low/Volume — dafür braucht es weiter einen Chart-Fetch je Symbol.
 * Der ist reine Historie (Sparklines, Mini-Charts) und darf deshalb langsam
 * rotieren: 10 Symbole je Scan = voller Katalog gut jede Stunde.
 */
const BAR_CHUNK = 10;

/**
 * Wie viele noch nie versorgte Symbole ein Lauf höchstens nachholt.
 *
 * Der Deckel schützt gegen den einen Fall, der sonst dauerhaft Last macht:
 * ein Symbol, das Yahoo überhaupt nicht kennt. Es käme nie in die
 * `versorgt`-Liste und würde bei jedem Scan neu abgefragt. Mit 40 je Lauf
 * ist ein frischer Katalog nach vier Scans (20 Minuten) vollständig, und ein
 * hartnäckiger Ausfall kostet nur seinen Anteil an einem Spark-Bündel.
 */
const ERSTVERSORGUNG_MAX = 40;

/**
 * Katalog-Versorgung — seit 28.07. BATCH statt Rotation.
 *
 * Owner-Frage: „kann das tool nicht alles immer parallel beobachten? markt ist
 * ja dynamisch und ändert sich stetig!" Vorher nicht: `getQuickQuote` kostet
 * einen Yahoo-Fetch je Symbol, also lief der Katalog in 15er-Häppchen mit
 * einem 50-min-Frische-Gate durch — ein Symbol war im schlechtesten Fall eine
 * Stunde alt, und das Momentum-Ranking sah entsprechend alte Kurse.
 *
 * Jetzt: EIN Spark-Bündel (9 Requests für 166 Symbole, gemessen 2,5 s) je
 * Scan. Jedes Symbol des Katalogs ist damit alle 5 Minuten frisch.
 *
 * Geschrieben wird trotzdem nur, was sich bewegen KANN: Symbole mit
 * geschlossener Asset-Klasse überspringt die Schleife. Das ist der ganze
 * Kostenhebel — Firestore-Writes sind teurer als Yahoo-Fetches, und ein
 * geschlossener Markt liefert bis zur Eröffnung denselben Kurs.
 */
/**
 * Welche Symbole dieser Lauf mit einem Kurs versorgt.
 *
 * Zwei Gruppen, und nur die erste ist offensichtlich:
 *
 *   1. Alles, dessen Markt gerade OFFEN ist — dort kann sich der Kurs
 *      bewegt haben.
 *   2. Alles, was noch NIE einen Kurs bekommen hat, unabhängig von der
 *      Marktzeit. Für ein Symbol ohne Bestand ist der letzte Schlusskurs
 *      nicht redundant, sondern genau das Fehlende.
 *
 * Rein gehalten, weil hier zwei Fehler lauern, die im Betrieb schwer zu
 * sehen sind: ohne Gruppe 2 bleibt ein frisch aufgenommenes Symbol bis zur
 * nächsten Marktöffnung leer (bei US-Aktien über ein Wochenende gut zwei
 * Tage), ohne den Deckel wird ein Symbol, das die Kursquelle nicht kennt,
 * bei jedem Scan aufs Neue abgefragt.
 */
export function zuVersorgende(
  catalog: readonly string[],
  offen: readonly string[],
  versorgt: ReadonlySet<string>,
  max: number = ERSTVERSORGUNG_MAX,
): string[] {
  const erstmals = catalog.filter((s) => !versorgt.has(s)).slice(0, Math.max(0, max));
  return [...new Set([...offen, ...erstmals])];
}

async function supplyCatalog(
  scannedSet: Set<string>,
  now: Date,
  uhrOffen: boolean | null = null,
): Promise<{ fresh: number; open: number }> {
  const db = getFirestore();
  const catalog = allSymbols().filter((s) => !scannedSet.has(s));
  if (catalog.length === 0) return { fresh: 0, open: 0 };

  // Nur offene Klassen: ein geschlossener Markt kann keinen neuen Kurs haben.
  const offen = catalog.filter((s) => offenMitUhr(s, now, uhrOffen));

  const stateRef = db.doc('meta/catalogSupply');
  const stateSnap = await stateRef.get();
  const cursor = (stateSnap.get('barCursor') as number | undefined) ?? 0;

  /* ── Erstversorgung: der Satz oben gilt nur für Symbole, die schon einen
   *    Kurs HABEN (Owner-Screenshot 11.08., 08:31 deutscher Zeit) ──────────
   *
   * „Ein geschlossener Markt kann keinen neuen Kurs haben" ist richtig — für
   * ein Symbol mit Bestand. Für ein Symbol OHNE Kurs ist es genau falsch
   * herum: Der letzte Schlusskurs ist dort nicht redundant, er ist das, was
   * fehlt.
   *
   * Sichtbar wurde das beim Alpaca-Katalog-Umbau: 54 neue US-Aktien kamen
   * gestern Abend dazu, seither war der US-Markt durchgehend geschlossen —
   * also blieben sie in der Oberfläche alle auf „--". Das ist kein Randfall,
   * sondern der Normalfall für jeden europäischen Nutzer, der die App
   * morgens öffnet: Von 132 Symbolen zeigten vier einen Kurs.
   *
   * Gedeckelt, weil ein Symbol, das Yahoo dauerhaft nicht kennt, sonst bei
   * JEDEM Scan erneut abgefragt würde. Nur erfolgreich geholte kommen in die
   * Liste; 40 je Lauf heißt, der ganze Katalog ist nach vier Scans versorgt
   * (20 Minuten), und ein hartnäckiger Ausfall kostet nur seinen Anteil.
   */
  const versorgt = new Set((stateSnap.get('versorgt') as string[] | undefined) ?? []);
  const zuHolen = zuVersorgende(catalog, offen, versorgt);

  const quotes: Map<string, SparkQuote> =
    zuHolen.length > 0 ? await getSparkBatch(zuHolen) : new Map();

  const batch = sammelBatch(db);
  let fetched = 0;
  for (const sym of zuHolen) {
    const q = quotes.get(sym);
    if (!q) continue; // dieser Chunk hat gepatzt — nächster Scan in 5 min
    await batch.set(
      db.collection('market').doc(sym),
      {
        symbol: sym,
        name: resolveName(sym),
        assetClass: classify(sym),
        quote: { price: q.price, changePct: q.changePct, updatedAt: now.toISOString() },
      },
      { merge: true },
    );
    fetched++;
  }

  // Tages-Tier: exakte Kerzen (OHLCV) rotierend nachziehen — Spark kennt nur
  // Closes. Läuft über den GANZEN Katalog, auch über geschlossene Klassen:
  // Deren Schlusskerze entsteht ja gerade erst nach Handelsschluss.
  const barSyms: string[] = [];
  for (let n = 0; n < BAR_CHUNK; n++) barSyms.push(catalog[(cursor + n) % catalog.length]!);
  for (const sym of new Set(barSyms)) {
    try {
      const qq = await getQuickQuote(sym);
      await batch.set(db.collection('market').doc(sym).collection('bars').doc(qq.lastBar.date), {
        ...qq.lastBar,
      });
      await batch.set(
        db.collection('market').doc(sym),
        // Kennzahlen (Task 19) aus dem 5d-Abruf — ohne Ø-Volumen, das Feld
        // fehlt dann im merge und der Scan-Wert bleibt stehen.
        { lastBarDate: qq.lastBar.date, kennzahlen: kennzahlenFelder(qq.kennzahlen) },
        { merge: true },
      );
    } catch (err) {
      logger.warn(`Katalog-Tageskerze ${sym}`, err); // nächste Runde erneut
    }
  }

  await batch.set(
    stateRef,
    {
      barCursor: (cursor + BAR_CHUNK) % catalog.length,
      updatedAt: now.toISOString(),
      lastFetched: fetched,
      catalogSize: catalog.length,
      openSize: offen.length,
      // Nur was WIRKLICH einen Kurs bekommen hat — ein Fehlschlag darf das
      // Symbol nicht als erledigt markieren, sonst bliebe es bis zur
      // nächsten Marktöffnung leer.
      versorgt: [...new Set([...versorgt, ...quotes.keys()])],
    },
    { merge: true },
  );
  await batch.fertig();
  return { fresh: fetched, open: offen.length };
}

/** Ein kompletter Scan-Zyklus über die zentrale Watchlist. */
/**
 * Einmalige Migration (Owner 02.08.: „komplett alle Konten sind im Minus …
 * können wir das irgendwie ändern???"): Bestandskonten von 'intraday' auf
 * 'daily' umstellen.
 *
 * Die Messung war eindeutig und zweifach: Schon am 01.08. stand der
 * 5-min-Takt bei PF 0,18 mit Gebühren = 4,7× Brutto (deshalb ist 'daily'
 * seit dem der Default für NEUE Konten), und am 02.08. zeigte die
 * Steckbrief-Statistik JEDEN Intraday-Steckbrief negativ bei 720 Trades,
 * Gebührenanteil 5,6× Brutto. Die vier Altkonten churnten trotzdem weiter
 * intraday, weil der Default Bestandskonten nicht anfasst.
 *
 * Regeln der Migration: additiv + idempotent (Marker in meta/migrations,
 * §9); Konten mit abgewähltem Auto-Tuner (settings.autoTune === false)
 * werden NICHT angefasst — wer die Selbstverbesserung abbestellt hat, hat
 * das auch hier bestellt. Der Rest der Strategie bleibt unverändert.
 */
async function migrateTimeframeDaily(db: FirebaseFirestore.Firestore): Promise<void> {
  const MARKER = 'timeframeDaily_2026_08_02';
  try {
    const marker = db.doc('meta/migrations');
    if ((await marker.get()).get(MARKER) === true) return;
    const users = await db.collection('users').select('settings').get();
    for (const u of users.docs) {
      if (u.get('settings.autoTune') === false) continue;
      const tf = u.get('settings.strategy.signals.timeframe') as string | undefined;
      if (tf === 'daily' || u.get('settings.strategy') === undefined) continue;
      await u.ref.update(
        new FieldPath('settings', 'strategy', 'signals', 'timeframe'),
        'daily',
      );
      logger.info(`Migration ${MARKER}: ${u.id} intraday→daily`);
    }
    await marker.set({ [MARKER]: true, at: new Date().toISOString() }, { merge: true });
  } catch (err) {
    // Nächster Scan versucht es erneut — der Marker wird erst nach Erfolg gesetzt.
    logger.warn(`Migration ${MARKER} fehlgeschlagen`, err);
  }
}

/**
 * Sockel für BESTANDSKONTEN einschalten (Owner-Anweisung 04.08.: „bitte bei
 * jedem Konto automatisch als Standardeinstellung setzen").
 *
 * Der Kern-Satellit kam bewusst nur für NEUE Konten scharf — eine
 * Kapitalumschichtung sollte nicht die Nebenwirkung eines geänderten
 * Defaults sein. Der Betreiber hat das ausdrücklich anders entschieden, und
 * die Messung stützt es: Der Momentum-Sockel stand am 04.08. bei +4,0 %
 * seit dem 28.07. (null Trades im letzten Lauf), die vier aktiven Konten
 * zwischen −3,2 % und −6,3 %.
 *
 * Anders als die timeframe-Migration überspringt diese Migration KEINE
 * Konten: Der Sockel ist eine Plattform-Grundeinstellung, kein
 * Tuner-Experiment — das `settings.autoTune`-Opt-out betrifft die
 * Selbstverbesserung, nicht die Grundaufteilung des Depots.
 *
 * Angefasst wird ausschließlich `engine.corePct`, und nur dort, wo noch
 * kein eigener Wert > 0 steht: Wer den Sockel selbst eingestellt hat,
 * behält seine Zahl. Additiv + idempotent über den Marker in
 * meta/migrations (§9). Gekauft wird dadurch noch nichts — das entscheidet
 * der nächste Momentum-Lauf, und auch der nur, wenn der SMA200-Marktfilter
 * offen ist.
 */
async function migrateCorePctAll(db: FirebaseFirestore.Firestore): Promise<void> {
  const MARKER = 'corePctAll_2026_08_04';
  try {
    const marker = db.doc('meta/migrations');
    if ((await marker.get()).get(MARKER) === true) return;
    const users = await db.collection('users').select('settings').get();
    let gesetzt = 0;
    for (const u of users.docs) {
      if (u.get('settings.strategy') === undefined) continue;
      const vorhanden = u.get('settings.strategy.engine.corePct') as number | undefined;
      if (typeof vorhanden === 'number' && vorhanden > 0) continue; // eigener Wert bleibt
      await u.ref.update(
        new FieldPath('settings', 'strategy', 'engine', 'corePct'),
        DEFAULT_CORE_PCT,
      );
      gesetzt += 1;
      logger.info(`Migration ${MARKER}: ${u.id} corePct → ${DEFAULT_CORE_PCT}`);
    }
    await marker.set(
      { [MARKER]: true, at: new Date().toISOString(), konten: gesetzt },
      { merge: true },
    );
  } catch (err) {
    // Nächster Scan versucht es erneut — der Marker wird erst nach Erfolg gesetzt.
    logger.warn(`Migration ${MARKER} fehlgeschlagen`, err);
  }
}

/**
 * Kapital-Gewicht einer Anlageklasse (04.08.).
 *
 * `0` heißt: kein neuer Einstieg. Es heißt NICHT „kein Signal" — Signale,
 * Schatten-P&L und die Klassen-Kante entstehen weiter, damit eine
 * abgeschaltete Klasse messbar bleibt und sich zurückverdienen kann. Wer
 * das anders baut, kann eine einmal getroffene Entscheidung nie mehr
 * überprüfen (siehe `shared/src/classAdvisor.ts`).
 *
 * Bestehende Ausstiege bleiben unberührt: Eine offene Position wird immer
 * geschlossen, auch wenn ihre Klasse inzwischen auf 0 steht. Alles andere
 * hieße, jemanden in einer Position festzuhalten, die er nicht mehr will.
 */
/**
 * Hätte ein Signal die Kostenschwelle passiert? (MI2, 05.08.)
 *
 * Bewusst mit DEFAULT_STRATEGY statt einer Konto-Einstellung: Der
 * Signal-Schatten ist eine Systemmessung, keine Kontomessung — er läuft
 * einmal je Symbol, nicht einmal je Nutzer. Dieselbe Entscheidung wie beim
 * Rest des Schattens, der auch die Default-Konfluenz auswertet.
 *
 * Gerechnet wird mit Einfangquote (`capture`), also der SCHARFEN Fassung.
 * Die Frage lautet ja gerade: Was bliebe übrig, wenn man sie scharf
 * schaltet — und verdient das etwas?
 *
 * Ohne ATR ist die Schwelle nicht prüfbar. Dann gilt das Signal als
 * durchgelassen, genau wie im Einstiegs-Tor (`ohne_atr_durchgelassen`):
 * Nicht messen können ist kein Grund, es aus der Messung zu werfen.
 */
/**
 * Zeitbasis des SCHATTENS — die des Standard-Profils.
 *
 * Der Schatten misst eine Signalquelle, nicht ein Konto: Er läuft einmal je
 * Symbol und Scan, unabhängig davon, welche Zeitbasis einzelne Nutzer
 * eingestellt haben. Der ATR, den er einfriert, gehört deshalb zu genau
 * dieser Basis — und die Kerzenlänge muss mitkommen, sonst rechnet der
 * Nenner der Einfangquote mit fünf Minuten, wo Tage gemeint waren.
 */
const SCHATTEN_TF: 'intraday' | 'daily' = DEFAULT_STRATEGY.signals.timeframe ?? 'intraday';

function schattenKostenOk(symbol: string, atrPct: number | null | undefined): boolean {
  const klasse = classify(symbol);
  const befund = costGate({
    atrPct,
    // Auch der Schatten rechnet mit der Klassen-Mindesthalte (Hebel 1c) —
    // sonst bewertet er Signale unter Bedingungen, die live nie gelten.
    minHoldMin: wirksameMindesthalte(DEFAULT_STRATEGY.engine.minHoldMin, klasse),
    timeframe: SCHATTEN_TF,
    atrSessionMin: sessionMinutesForClass(klasse),
    feeRate: feeRateForClass(klasse),
    capture: captureForClass(klasse),
    ...(typeof DEFAULT_STRATEGY.signals.minEdgeMultiple === 'number'
      ? { multiple: DEFAULT_STRATEGY.signals.minEdgeMultiple }
      : {}),
  });
  return befund.ok || befund.reason === 'kein_atr';
}

/**
 * Rohsummen zweier Aggregate zusammenlegen — mit eigenem Zähler.
 *
 * Getrennt vom `n` der Netto-Summe, weil Altbestand keine Rohsumme trägt
 * (siehe SchattenKlasse.nRoh). Fehlen sie auf BEIDEN Seiten, kommt gar kein
 * Feld zurück: Dann liefert die Auswertung `null` — „nicht gemessen" statt
 * einer erfundenen Null.
 */
function summiereRoh(
  a: SchattenKlasse,
  b: SchattenKlasse,
): { summeRohPct?: number; nRoh?: number } {
  const nRoh = (a.nRoh ?? 0) + (b.nRoh ?? 0);
  if (nRoh <= 0) return {};
  return {
    summeRohPct: Math.round(((a.summeRohPct ?? 0) + (b.summeRohPct ?? 0)) * 10_000) / 10_000,
    nRoh,
  };
}

/**
 * Dasselbe für die beiden Summen der Einfangquote (11.08.).
 *
 * Getrennt von `summiereRoh`, weil es eine andere Signalmenge ist: Nur
 * Signale mit eingefrorenem ATR tragen hier bei. Beide Summen wandern
 * gemeinsam oder gar nicht — ein Bruch aus verschieden erhobenen Summen
 * wäre keine Quote (siehe classShadow.summeRohBeiErwartet).
 */
function summiereQuote(
  a: SchattenKlasse,
  b: SchattenKlasse,
): { summeErwartetPct?: number; summeRohBeiErwartet?: number; nErwartet?: number } {
  const nErwartet = (a.nErwartet ?? 0) + (b.nErwartet ?? 0);
  if (nErwartet <= 0) return {};
  const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;
  return {
    summeErwartetPct: r4((a.summeErwartetPct ?? 0) + (b.summeErwartetPct ?? 0)),
    summeRohBeiErwartet: r4((a.summeRohBeiErwartet ?? 0) + (b.summeRohBeiErwartet ?? 0)),
    nErwartet,
  };
}

/**
 * Und dasselbe für die Horizont-Summe (17.08.) — dritte Summe mit eigenem
 * Zähler, aus demselben Grund wie die beiden darüber: Ein Aggregat aus der
 * Zeit vor dem Feld trägt kein Alter, und durch `n` geteilt käme ein
 * Horizont von fast null heraus. Ausgerechnet die Zahl, die einen
 * Fünf-Minuten-Horizont ENTLARVEN soll, würde einen behaupten.
 */
function summiereAlter(
  a: SchattenKlasse,
  b: SchattenKlasse,
): { summeAlterMs?: number; nAlter?: number } {
  const nAlter = (a.nAlter ?? 0) + (b.nAlter ?? 0);
  if (nAlter <= 0) return {};
  return { summeAlterMs: (a.summeAlterMs ?? 0) + (b.summeAlterMs ?? 0), nAlter };
}

/**
 * Ein Klassen-Aggregat in Firestore-Inkremente übersetzen.
 *
 * Ausgelagert (17.08.), weil es seit dem Halte-Schatten ZWEI Aggregate mit
 * identischem Schema gibt (`klassen`, `klassenHalte`). Zwei Kopien dieser
 * Feldliste wären die sichere Art, beim nächsten neuen Summenfeld eine davon
 * zu vergessen — und ein Aggregat, dem ein Zähler fehlt, rechnet still
 * falsch weiter.
 */
function schattenInkremente(
  je: Record<string, SchattenKlasse>,
): Record<string, Record<string, FirebaseFirestore.FieldValue>> {
  const out: Record<string, Record<string, FirebaseFirestore.FieldValue>> = {};
  for (const [kl, k] of Object.entries(je)) {
    out[kl] = {
      n: FieldValue.increment(k.n),
      summePct: FieldValue.increment(k.summePct),
      treffer: FieldValue.increment(k.treffer),
      // Rohbewegung mit eigenem Zähler (05.08.) — trennt „Signal trägt
      // keine Information" von „Gebühren fressen die Information".
      summeRohPct: FieldValue.increment(k.summeRohPct ?? 0),
      nRoh: FieldValue.increment(k.nRoh ?? 0),
      // Einfangquote (11.08.): erwartete Bewegung als Nenner, dazu die
      // Rohbewegung DERSELBEN Signale als Zähler. Wieder eigener
      // Zähler — nur Signale mit eingefrorenem ATR tragen bei.
      summeErwartetPct: FieldValue.increment(k.summeErwartetPct ?? 0),
      summeRohBeiErwartet: FieldValue.increment(k.summeRohBeiErwartet ?? 0),
      nErwartet: FieldValue.increment(k.nErwartet ?? 0),
      // Gemessener Horizont (17.08.) — die Einheit der Kante.
      summeAlterMs: FieldValue.increment(k.summeAlterMs ?? 0),
      nAlter: FieldValue.increment(k.nAlter ?? 0),
    };
  }
  return out;
}

/**
 * Alter Stand + Beitrag dieses Scans, klassenweise ausgewertet — die Zahlen
 * für den Heartbeat.
 *
 * Rechnet genau das nach, was der `increment`-Write gerade festgeschrieben
 * hat. Eine zweite Leserunde nach dem Write wäre teurer und würde bei einem
 * parallelen Scan trotzdem einen anderen Stand sehen.
 */
function schattenStandAus(
  alt: Record<string, SchattenKlasse>,
  neu: Record<string, SchattenKlasse>,
): Record<string, ReturnType<typeof werteSchattenAus>> {
  const leer: SchattenKlasse = { n: 0, summePct: 0, treffer: 0 };
  const out: Record<string, ReturnType<typeof werteSchattenAus>> = {};
  for (const kl of new Set([...Object.keys(alt), ...Object.keys(neu)])) {
    const a = alt[kl] ?? leer;
    const b = neu[kl] ?? leer;
    out[kl] = werteSchattenAus({
      n: a.n + b.n,
      summePct: Math.round((a.summePct + b.summePct) * 10_000) / 10_000,
      treffer: a.treffer + b.treffer,
      ...summiereRoh(a, b),
      ...summiereQuote(a, b),
      ...summiereAlter(a, b),
    });
  }
  return out;
}

/**
 * Buch-Kontostand fuer den Abgleich — Cash exakt, Equity bewusst neutral.
 *
 * Eigene Funktion statt Inline-Objekt, damit die Regel an EINER Stelle steht
 * und ein spaeterer Aufrufer sie nicht versehentlich anders formuliert.
 * Die Broker-Equity ist beim Aufruf noch nicht bekannt; `Number.NaN` als
 * Equity waere ein Signal, aber `kontoAbgleich` verwirft dann den ganzen
 * Vergleich. Deshalb 0 auf beiden Seiten: Der Aufrufer setzt die
 * Broker-Equity gleich, sobald er sie hat.
 */
function kontoStandFuerAbgleich(
  userDoc: FirebaseFirestore.QueryDocumentSnapshot,
): { cash: number; equity: number } {
  return { cash: (userDoc.get('wallet.paperBalance') as number | undefined) ?? 0, equity: 0 };
}

function klassenGewicht(strategy: Strategy, symbol: string): number {
  return klemmeGewicht(strategy.engine.classWeights?.[classify(symbol)]);
}


export async function runScan(force = false): Promise<ScanResult> {
  const now = new Date();
  const scanId = now.toISOString().slice(0, 16) + 'Z'; // Minute = idempotent
  /* Richtungs-Verteilung der Signale dieses Scans (04.08.).
   *
   * Anlass: Am Nachmittag des 04.08. blockte das Einstiegs-Tor 13 von 23
   * geprüften Einstiegen mit `regime_gegen_trend` — also SHORTS in einem
   * Aufwärtstrend. Die Ampel tut damit genau ihre Arbeit; die Frage, die sie
   * aufwirft, beantwortet sie aber nicht: WARUM will die Engine in einem
   * steigenden Markt überwiegend verkaufen?
   *
   * Die Blockade-Zähler allein können das nicht zeigen. Sie sehen nur, was
   * am Tor ankommt — nicht, was die Konfluenz überhaupt produziert. Ein Scan
   * mit lauter Hold-Signalen und einer mit lauter geblockten Shorts sehen im
   * Log identisch aus: beide „keine Trades". */
  const signalDirs = { buy: 0, sell: 0, hold: 0 };
  /** Schatten-Kante je Anlageklasse (MG4) — läuft auch für abgeschaltete Klassen. */
  const schattenKlassen: Record<string, SchattenKlasse> = {};
  /**
   * Dieselbe Kante, aber über die HALTEDAUER der Klasse gemessen (17.08.).
   *
   * Ein EIGENES Aggregat und keine Umstellung des bestehenden: `schatten-
   * Klassen` trägt 1 087 Signale, die über fünf Minuten und mit 2 × Taker
   * gerechnet wurden. Die neue Rechnung — Fenster = `wirksameMindesthalte`,
   * Kosten = Maker + Taker — in dieselbe Summe zu schieben, ergäbe einen
   * Mittelwert über zwei verschiedene Messvorschriften. Genau davor warnt
   * `SchattenKlasse.nRoh` seit dem 05.08.: Ein Bruch aus verschieden
   * erhobenen Summen ist keine Kennzahl, sondern eine Zahl, die zufällig
   * entsteht — und an ihr hängt Kapital.
   *
   * Das alte Aggregat bleibt als Diagnose stehen; ENTSCHEIDEN darf ab jetzt
   * nur dieses (siehe snapshotEquity).
   */
  const schattenHalteKlassen: Record<string, SchattenKlasse> = {};
  /**
   * Schatten-Kante je SIGNAL-LESART (MI): die gehandelte Logik in mehreren
   * Bewertungs-Varianten (Kostenschwelle, Tages-Horizont, Exit-Stil).
   * Dieselbe Messung, mehrere Lesarten — damit ein Umschalten der
   * Signal-Logik eine Zahl hinter sich hat und nicht nur eine Vermutung.
   * (Die regime-gerechte Variante lief hier bis 07.08. mit und wurde nach
   * n=5187 als Verlierer eingestellt — siehe Kommentar in der Symbol-Schleife.)
   */
  const schattenVarianten: {
    live?: SchattenKlasse;
    /** Nur die Live-Signale, die die scharfe Kostenschwelle passiert hätten. */
    live_kosten?: SchattenKlasse;
    /** Dieselben Live-Signale, am NÄCHSTEN Tag bewertet (Task 94, 05.08.). */
    live_tag?: SchattenKlasse;
    /**
     * Dieselben Live-Signale, über die KLASSEN-HALTEDAUER bewertet (17.08.).
     *
     * Unterscheidet sich von `live_tag` genau dort, wo eine Klasse einen
     * eigenen Mindesthalte-Boden hat: Krypto 48 h statt 24 h. Für alle
     * anderen Klassen fällt der Horizont mit dem Tages-Horizont zusammen —
     * dann sind beide Varianten dieselbe Messung mit unterschiedlicher
     * Kostenrechnung (`live_tag`: 2 × Taker, `live_halte`: Maker + Taker).
     */
    live_halte?: SchattenKlasse;
    /* Exit-Stil-Messung (Owner-Go 06.08.): dieselben Beiträge, aufgeteilt
     * nach Signaltyp × Horizont. Die Hypothese, die hier eine Zahl bekommt:
     * Trend-Signale verdienen im TAGES-Horizont (laufen lassen), Umkehr-
     * Signale im 5-MINUTEN-Horizont (abräumen). Erst wenn beide Diagonalen
     * stimmen, wird der Exit-Stil je Signaltyp scharf geschaltet. */
    live_trend?: SchattenKlasse;
    live_umkehr?: SchattenKlasse;
    live_tag_trend?: SchattenKlasse;
    live_tag_umkehr?: SchattenKlasse;
  } = {};
  /* Dieselben Varianten, aufgeschlüsselt nach Anlageklasse (05.08.).
   *
   * Der Anlass war eine Zahl, die zwei Deutungen zuließ: −0,496 % Kante je
   * Signal. Nachts handelt nur Krypto, und Krypto kostet 0,50 % Roundtrip —
   * die gemessene Kante war also praktisch identisch mit den Kosten EINER
   * Klasse. Ob dieselbe Signal-Logik in Aktien (0,10 % Roundtrip) trägt,
   * ließ sich aus der Gesamtsumme nicht ablesen; sie hätte eine
   * funktionierende Quelle mit der teuersten Klasse zusammen erledigt. */
  const schattenVariantenKlassen: Record<string, Record<string, SchattenKlasse>> = {};
  const zuVariante = (variante: string, klasse: string, beitrag: SchattenBeitrag): void => {
    const je = (schattenVariantenKlassen[variante] ??= {});
    je[klasse] = addiereSchatten(je[klasse], beitrag);
  };
  /** Richtungsverteilung je Indikator — s. Kommentar an der Zählstelle. */
  const voteDirs: Record<string, { buy: number; sell: number; hold: number }> = {};
  /** „hold", dem genau EINE Stimme zur Konfluenz fehlte. */
  let knappVerfehlt = 0;
  /** Kauf-Signale, die es ohne die Ampel-gedeckte Trendstimme nicht gäbe. */
  let soloSignale = 0;
  /* Börsen-Uhr des Brokers (Alpaca-Sync Punkt 2): kennt Feiertage und
   * Halbtage, die unsere Kalenderrechnung nicht kennt. `null` = keine
   * belastbare Ablesung → überall gilt die eigene Rechnung wie bisher.
   * Ein Uhr-Problem darf den Scan nie anhalten, deshalb alles im try. */
  let uhrOffen: boolean | null = null;
  try {
    const laufende = await getFirestore()
      .collection('users')
      .where('settings.strategy.engine.running', '==', true)
      .select()
      .limit(10)
      .get();
    await aktualisiereBoersenUhr(laufende.docs.map((d) => d.id), now.getTime());
    uhrOffen = await boersenOffen(now.getTime());
  } catch (err) {
    logger.warn('Börsen-Uhr nicht verfügbar — eigene Marktzeit-Rechnung gilt', err);
  }
  const scanSet = await collectScanSymbols(now, uhrOffen);
  // Depot-Vision (2026-07-24): gescannt wird je Symbol, dessen ASSET-KLASSE
  // gerade offen ist — Krypto 24/7, Forex/Rohstoffe ~24/5, Rest US-Zeiten.
  //
  // Das Filtern steht seit dem Audit-Befund A1 (28.07.) NICHT mehr allein da:
  // `collectScanSymbols` wählt bereits nur Offenes aus. Hier bleibt es als
  // zweiter Riegel — und für die Positionen, die die Auswahl bewusst
  // ungefiltert durchlässt. Ohne die Auswahl davor war dieses Filter der
  // Grund, warum der Scan ~70 % der Zeit nichts tat: Es warf weg, was die
  // globale Top-N-Wahl vorher blind eingesammelt hatte.
  const symbols = force
    ? scanSet
    : scanSet.filter((s) => offenMitUhr(s, now, uhrOffen));
  if (symbols.length === 0) {
    logger.info(`Alle Märkte geschlossen — Scan übersprungen (${scanId})`);
    // Heartbeat auch im No-Op: „Scheduler lebt" ≠ „Markt offen" (M7-Monitoring)
    await getFirestore()
      .doc('meta/health')
      .set({ lastRunAt: now.toISOString(), lastRunSkipped: 'market_closed' }, { merge: true })
      .catch(() => undefined);
    return { scanId, scanned: [], errors: {}, trades: 0, skipped: 'market_closed' };
  }

  await seedUniverse();
  const db = getFirestore();
  const scanned: string[] = [];
  const errors: Record<string, string> = {};
  const marketData = new Map<string, SymbolData>();
  // Intraday-Selbstdiagnose (Chart-Feedback): landet im öffentlichen
  // meta/health, weil Cloud-Logging ohne GCP-Konsole unsichtbar ist.
  let intradayOk = 0;
  let intradayError: string | null = null;
  // Tages-Slot-Bestand dieses Scans (live_tag-Selbstdiagnose, 07.08.)
  const tagZaehler = { leer: 0, wartet: 0, reif: 0, verfallen: 0, gesetzt: 0, geloescht: 0 };
  /* Derselbe Bestand für den HALTE-Slot (17.08.) — und zwar aus einem
   * konkreten Grund: `live_tag` stand nach zwölf Tagen bei n=10, obwohl die
   * Mechanik ~13 Beobachtungen am Tag zulassen sollte. Woran es liegt, ist
   * ohne Zähler nicht zu sehen: Slots nie gesetzt (kein buy/sell), zu früh
   * überschrieben, oder verfallen, weil das Symbol zwischenzeitlich aus dem
   * Scan-Set fiel. Diese sechs Zahlen unterscheiden die Fälle. Ohne sie wäre
   * die Wartezeit bis zur Beweisschwelle eine Vermutung. */
  const halteZaehler = { leer: 0, wartet: 0, reif: 0, verfallen: 0, gesetzt: 0, geloescht: 0 };
  // News-Refresh-Deckel je Scan: Bei 4 je Lauf und 45-min-TTL ist jedes der
  // ~13 beobachteten Symbole grob alle 15–20 Minuten frisch — mehr braucht
  // ein 12-h-Veto-Fenster nicht, und der Scan bleibt von den Feeds entkoppelt.
  const NEWS_REFRESH_PER_SCAN = 4;
  let newsFetched = 0;

  // Genauigkeitsgewichtetes Forecast-Vote (Prognose 2.0 Teil 4): Das
  // Stimmgewicht der Prognose folgt ihrer REALISIERTEN Kante über den
  // Münzwurf — einmal je Scan aus der öffentlichen Lernstatistik gelesen.
  // Startwert 0, nicht das Basisgewicht: Ist die Statistik nicht lesbar,
  // gibt es keine Evidenz — und ohne Evidenz stimmt die Prognose nicht mit
  // (Beweislast-Umkehr 28.07., siehe accuracyWeightedVote).
  let fcVote = { weight: 0, factor: null as number | null };
  try {
    const statsSnap = await db.doc('meta/forecastStats').get();
    fcVote = accuracyWeightedVote(DEFAULT_STRATEGY.signals.forecastWeight, {
      scored: statsSnap.get('scored') as number | undefined,
      dirAccuracy: statsSnap.get('dirAccuracy') as number | null | undefined,
    });
  } catch (err) {
    logger.warn('forecastStats nicht lesbar — Prognose stimmt nicht mit', err);
  }
  const effSignals = { ...DEFAULT_STRATEGY.signals, forecastWeight: fcVote.weight };

  // Regime-Ampel (31.07.). Steht seit 04.08. VOR der Symbol-Schleife statt
  // dahinter: Die Schatten-Variante liest dieselben Indikatoren
  // regime-gerecht (MI) und braucht den Zustand deshalb schon beim Bilden
  // des Signals, nicht erst beim Handeln. Quelle sind der S&P 500 (^GSPC,
  // Tages-Closes) und der VIX — beide Gratis-Größen. Ein Fetch-Fehler ergibt
  // die konservative Mitte 'seitwaerts', nie Alarm.
  let regime: ReturnType<typeof marketRegime> = {
    state: 'seitwaerts',
    aboveSma200: null,
    realizedVolPct: null,
    vix: null,
  };
  try {
    const [spy, vixQuote] = await Promise.all([
      getMarketSnapshot('^GSPC', '1y'),
      getQuickQuote('^VIX').catch(() => null),
    ]);
    regime = marketRegime(
      spy.bars.map((b) => b.close),
      vixQuote && vixQuote.price > 0 ? vixQuote.price : null,
    );
  } catch (err) {
    logger.warn('Regime-Messung fehlgeschlagen — seitwaerts angenommen', err);
  }

  for (const symbol of symbols) {
    try {
      const snap = await getMarketSnapshot(symbol, DEFAULT_STRATEGY.signals.period);
      const closes = snap.bars.map((b) => b.close);
      const lastDate = snap.bars[snap.bars.length - 1]!.date;

      const symRef = db.collection('market').doc(symbol);
      const symDoc = await symRef.get();
      const batch = db.batch();

      // News-Lage (News-Rückkehr 29.07.): gespeicherte lesen, bei
      // Überalterung sparsam erneuern — nur handelbare Symbole (das Veto
      // betrifft Einstiege, und Indizes kauft ohnehin niemand). Ein
      // Feed-Ausfall lässt die alte Lage stehen; das Veto-Fenster läuft
      // über die Item-Zeitstempel ab, nicht über den Abruf.
      let news = (symDoc.get('news') as NewsSnapshot | undefined) ?? null;
      const nowSec = Math.floor(now.getTime() / 1000);
      if (
        isTradable(symbol)
        && newsFetched < NEWS_REFRESH_PER_SCAN
        && (!news || nowSec - news.fetchedT > NEWS_TTL_SEC)
      ) {
        try {
          news = await fetchNewsSnapshot(symbol, nowSec);
          newsFetched += 1;
          batch.set(symRef, { news }, { merge: true });
        } catch (err) {
          logger.warn(`News ${symbol}`, err); // alte Lage bleibt; fails open
        }
      }

      // Prognose als reine Preis-Regression + Shadow-Grid
      let forecast: LiveForecast | null = null;
      try {
        forecast = await runForecast(symbol, closes, lastDate, news);
      } catch (err) {
        logger.warn(`Forecast-Fehler ${symbol}`, err);
      }
      // ATR(14) in % — Basis für volatilitätsadaptive Stops (MA6). Wird nur
      // berechnet, nicht erzwungen: Ohne atrStopMult bleibt alles wie gehabt.
      const atrPctVal = atrPct(snap.bars.map((b) => ({ high: b.high, low: b.low, close: b.close })), 14);
      // Task 19 Teil 2c: Profil (Finnhub-Nachtlauf) aus dem Dokument, Kennzahlen
      // FRISCH aus dem Abruf (Red-Team N2: das Dokument trägt den Vor-Scan) —
      // hier beurteilt, im Einstiegs-Tor nur GEZÄHLT. Nur Profil-Klassen:
      // Krypto-Volumen ist schon in Quote-Währung, × Kurs wäre Unsinn (N3).
      const fundamental = PROFIL_KLASSEN.includes(classify(symbol))
        ? fundamentalBefund(
          symDoc.get('profil') as Parameters<typeof fundamentalBefund>[0],
          snap.kennzahlen ?? (symDoc.get('kennzahlen') as Parameters<typeof fundamentalBefund>[1]),
          snap.price,
          budgetTag(now),
        )
        : null;
      marketData.set(symbol, { closes, price: snap.price, forecast, atrPct: atrPctVal, news, fundamental });

      const sig = computeSignal(
        closes,
        snap.price,
        DEFAULT_STRATEGY.indicators,
        effSignals,
        forecast,
        // Dieselbe Ampel-Deckung wie im Handelspfad (17.08.). Sie MUSS auch
        // hier stehen: Dieses Signal speist Schatten und Anzeige — rechnete
        // es mit einer anderen Einstiegsschwelle als die Engine, würde der
        // Schatten eine Logik messen, die niemand handelt.
        { regime: regime.state },
      );

      /* Die Regime-LESART (MI) ist EINGESTELLT (vorregistrierte Regel,
       * entschieden 05.08., vollzogen 07.08.): Endstand n=5187 mit Kante
       * −0,29 %/Signal und ROH −0,004 % gegen live −0,247 %/+0,021 % — die
       * Variante schlägt die gehandelte Logik nicht, der Stillstand war die
       * richtige Antwort. Die Regime-AMPEL (Einstiegs-Sperren) bleibt davon
       * unberührt; das historische Aggregat in meta/signalShadow bleibt stehen. */

      /* Tages-Horizont-Slot (Task 94): Das Signal reift 24 h, statt beim
       * nächsten Scan ersetzt zu werden. `wartet` → Slot nicht anfassen;
       * `reif` wird unten im Schatten-Block bewertet und danach IMMER
       * verbraucht — neu belegt bei frischem buy/sell, sonst gelöscht
       * (tagSlotAktion): Ein liegen gebliebener reifer Slot würde sonst
       * alle fünf Minuten erneut gezählt, bis irgendwann ein buy/sell kommt. */
      const tagSlot = pruefeTagSlot(symDoc.get('lastSignalTag'), now.getTime());
      const slotAktion = tagSlotAktion(tagSlot.status, sig.direction);
      // Selbstdiagnose (07.08.): live_tag stand nach >24 h auf null Einträgen,
      // und ohne GCP-Konsole war unsichtbar, WO die Pipeline hängt — Slots nie
      // gesetzt, alle noch am Reifen, oder Bewertung defekt. Die Zähler machen
      // den Slot-Bestand im Heartbeat ablesbar (Muster: intradayOk).
      tagZaehler[tagSlot.status] += 1;
      if (slotAktion === 'neu') tagZaehler.gesetzt += 1;
      else if (slotAktion === 'loeschen') tagZaehler.geloescht += 1;

      /* HALTE-Slot (17.08.): dieselbe Mechanik, aber mit dem Horizont, den
       * die Klasse live wirklich halten MUSS — 48 h bei Krypto, 24 h sonst.
       * Der Fünf-Minuten-Schatten misst ein Fenster, das es im Handel seit
       * dem 15.08. nicht mehr gibt, und entscheidet trotzdem darüber, ob
       * eine abgeschaltete Klasse zurückkommen darf.
       *
       * Bewusst `wirksameMindesthalte(DEFAULT_STRATEGY…)` und nicht die
       * Einstellung eines Kontos: Der Schatten ist eine Systemmessung, er
       * läuft einmal je Symbol, nicht je Nutzer — dieselbe Entscheidung wie
       * bei `schattenKostenOk` und `SCHATTEN_TF`. */
      const halteHorizontMs =
        wirksameMindesthalte(DEFAULT_STRATEGY.engine.minHoldMin, classify(symbol)) * 60_000;
      const halteSlot = pruefeHalteSlot(
        symDoc.get('lastSignalHalte'),
        now.getTime(),
        halteHorizontMs,
      );
      const halteAktion = tagSlotAktion(halteSlot.status, sig.direction);
      halteZaehler[halteSlot.status] += 1;
      if (halteAktion === 'neu') halteZaehler.gesetzt += 1;
      else if (halteAktion === 'loeschen') halteZaehler.geloescht += 1;
      /** Trend/Umkehr/gemischt — Grundlage der Exit-Stil-Messung (06.08.). */
      const sigTyp = bestimmeSignalTyp(sig.votes, sig.direction);

      batch.set(
        symRef,
        {
          name: resolveName(symbol),
          assetClass: classify(symbol),
          ...(slotAktion === 'neu'
            ? {
                lastSignalTag: {
                  direction: sig.direction,
                  price: sig.price,
                  at: now.toISOString(),
                  ...(sigTyp ? { typ: sigTyp } : {}),
                  ...(typeof atrPctVal === 'number' && Number.isFinite(atrPctVal) && atrPctVal > 0
                    ? { atrPct: atrPctVal, barMin: BAR_MINUTES.daily }
                    : {}),
                },
              }
            : slotAktion === 'loeschen'
              ? { lastSignalTag: FieldValue.delete() }
              : {}),
          /* Halte-Slot: identische Buchführung, eigener Slot. Zwei Slots und
           * nicht einer, weil die Horizonte auseinanderlaufen — ein
           * gemeinsamer Slot müsste sich für einen entscheiden, und die
           * Tages-Reihe (n=10, Kante +0,41 %) ist die einzige, die heute
           * überhaupt etwas zeigt. Sie wird nicht abgeräumt, um die neue zu
           * starten.
           *
           * ── Warum beide Slots seit dem 22.08. den ATR einfrieren ───────
           *
           * Weil sie es vorher NICHT taten und deshalb keine Einfangquote
           * liefern konnten. `leseSchattenSignal` verlangt `atrPct` und
           * `barMin`, sonst bleibt `erwartetPct` leer und `nErwartet` steht
           * für immer auf 0. Genau das stand am 22.08. live im Herzschlag:
           * `einfangquoten` (Fünf-Minuten-Reihe) trug 11 503 Krypto-Signale,
           * `einfangquotenHalte` bei allen sechs Klassen n=0.
           *
           * Das ist mehr als eine Lücke in einer Anzeige. Die Halte-Reihe
           * ist die Reihe, die über den Rückweg einer abgeschalteten Klasse
           * ENTSCHEIDET (17.08.) — und seit dem 22.08. auch die, aus der das
           * Kosten-Tor seine gemessene Quote zieht. Eine Messreihe, die
           * strukturell nie eine Zahl produzieren kann, ist keine Messung,
           * sondern eine Zusage. Der ATR ist später nicht rekonstruierbar,
           * also muss er hier mit — wie beim Fünf-Minuten-Slot auch.
           *
           * `BAR_MINUTES.daily`, weil `atrPctVal` auf TAGES-Kerzen gerechnet
           * ist (Einheiten-Fix, Audit HOCH-4). */
          ...(halteAktion === 'neu'
            ? {
                lastSignalHalte: {
                  direction: sig.direction,
                  price: sig.price,
                  at: now.toISOString(),
                  ...(sigTyp ? { typ: sigTyp } : {}),
                  ...(typeof atrPctVal === 'number' && Number.isFinite(atrPctVal) && atrPctVal > 0
                    ? { atrPct: atrPctVal, barMin: BAR_MINUTES.daily }
                    : {}),
                },
              }
            : halteAktion === 'loeschen'
              ? { lastSignalHalte: FieldValue.delete() }
              : {}),
          // Grundlage der Schatten-Kante beim NÄCHSTEN Scan (MG4): Richtung,
          // Kurs und Zeitpunkt dieses Signals. Bewusst am Haupt-Dokument und
          // nicht in einer eigenen Sammlung — es wird ohnehin geschrieben.
          // Der Zeitstempel ist kein Beiwerk: Ohne ihn ließe sich ein Signal
          // von gestern nicht von einem aus dem letzten Lauf unterscheiden
          // (siehe SCHATTEN_MAX_ALTER_MS).
          lastSignal: {
            direction: sig.direction,
            price: sig.price,
            at: now.toISOString(),
            ...(sigTyp ? { typ: sigTyp } : {}),
            /* Hätte dieses Signal die Kostenschwelle passiert? (MI2, 05.08.)
             *
             * Der Anlass ist eine Messung, die die Diagnose umdreht: Die
             * gehandelte Konfluenz trägt Information — Rohbewegung +0,072 %
             * bei n=25 — verdient damit aber die Reibung nicht (stocks_us:
             * 0,10 % Roundtrip). Nicht die Signalquelle ist das Problem,
             * sondern dass im 5-Minuten-Horizont zu wenig passiert.
             *
             * Genau dagegen ist die Kostenschwelle gebaut. Was fehlte, war
             * die Zahl, die ihre Freischaltung rechtfertigt: die Kante der
             * Signale, die sie DURCHLÄSST. `kante_wuerde_blocken` zählt nur,
             * wie viele betroffen wären — das sagt nichts darüber, ob die
             * übrigen verdienen.
             *
             * Mit diesem Feld wird beim nächsten Scan eine dritte Variante
             * bewertet: dieselben Live-Signale, aber nur die geprüften. Ist
             * ihre Kante positiv, ist die Schwelle der Hebel; ist sie es
             * nicht, hilft auch schärferes Filtern nicht — und das zu
             * wissen, ist genauso viel wert. */
            kostenOk: schattenKostenOk(symbol, atrPctVal),
            /* ── Nenner der Einfangquote (11.08.) ────────────────────────
             *
             * Der ATR zum Signalzeitpunkt, dazu die Kerzenlänge, auf der er
             * gerechnet wurde. Beide sind später nicht mehr rekonstruierbar:
             * Beim Bewerten steht ein anderer ATR im Speicher, und ein
             * Nenner aus einem anderen Moment macht die Quote falsch, ohne
             * dass man es ihr ansieht.
             *
             * Wozu: `costGate` multipliziert die erwartete Bewegung mit
             * einer Einfangquote, die bisher eine Konstante aus einer
             * einzigen Messwoche war — mit dem Hinweis im Quelltext, dass
             * sie nachgeführt gehört, sobald Daten da sind. Genau die
             * entstehen hier. */
            ...(typeof atrPctVal === 'number' && Number.isFinite(atrPctVal) && atrPctVal > 0
              // Die Kerzenlänge gehört zum ATR, nicht zur Signal-Zeitbasis
              // (Einheiten-Fix, Audit HOCH-4): `atrPctVal` ist auf
              // TAGES-Kerzen gerechnet — mit barMin=5 rechnete der Nenner
              // der Einfangquote 288× zu viele Kerzen in ein Signal-Alter.
              ? { atrPct: atrPctVal, barMin: BAR_MINUTES.daily }
              : {}),
          },
          // Die Regime-Lesart (lastSignalRegime) ist eingestellt — alte
          // Felder verfallen über SCHATTEN_MAX_ALTER_MS von selbst.
          quote: {
            price: snap.price,
            changePct: snap.changePct,
            updatedAt: now.toISOString(),
          },
          // Kennzahlen (Task 19) aus demselben 1y-Abruf — hier MIT Ø-Volumen.
          kennzahlen: kennzahlenFelder(snap.kennzahlen),
          source: snap.source,
          // Live-Prognose fürs Chart-Overlay (Punkte + Band + Kennwerte)
          forecast: forecast
            ? {
                points: forecast.points,
                band: forecast.band,
                lookback: forecast.lookback,
                predictedPct: Math.round(forecast.predictedPct * 100) / 100,
                baseDate: lastDate,
                calib: forecast.calib,
              }
            : null,
        },
        { merge: true },
      );

      // Bars: Erst-Backfill komplett, danach nur der letzte Bar.
      // v2 (Chart-Feedback 24.07.): Historie 1y statt 3mo — Bestandssymbole
      // werden über den Versions-Marker einmalig neu backgefüllt.
      const backfilled = symDoc.get('barsBackfillV') === 2;
      const barsToWrite = backfilled ? snap.bars.slice(-1) : snap.bars;
      for (const bar of barsToWrite) {
        batch.set(symRef.collection('bars').doc(bar.date), {
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
        });
      }
      if (!backfilled) {
        batch.set(
          symRef,
          { barsBackfillV: 2, barsBackfilledAt: now.toISOString() },
          { merge: true },
        );
      }

      // Tiefe Historie (Chart-Audit 2, 25.07.): einmalig Tages-Bars als EIN
      // Doc je Jahr (ohlcDaily/{JAHR}) — nahtloses Rausscrollen im Chart bei
      // ~1 Read je Jahr. Additiv + idempotent (Versions-Marker); die
      // bars-Collection (rollierendes Jahr) bleibt unangetastet.
      // V2 (Zoom-Kontinuum 06.08.): volle Yahoo-Historie (range=max) statt
      // 5 Jahre — Bestandssymbole werden über den Marker einmalig vertieft.
      // EIGENER Batch-Commit: Ein alter Index bringt ~100 Jahres-Docs mit,
      // und die würden das 500-Ops-Budget des Sammel-Batches sprengen.
      if (symDoc.get('deepBackfillV') !== DEEP_BACKFILL_V) {
        try {
          const deep = await getDeepDailyBars(symbol);
          const deepBatch = db.batch();
          for (const [year, days] of chunkBarsByYear(deep)) {
            deepBatch.set(
              symRef.collection('ohlcDaily').doc(year),
              { days, updatedAt: now.toISOString() },
              { merge: true },
            );
          }
          deepBatch.set(
            symRef,
            { deepBackfillV: DEEP_BACKFILL_V, deepBackfilledAt: now.toISOString() },
            { merge: true },
          );
          await deepBatch.commit();
        } catch (e) {
          logger.warn(`deepBackfill ${symbol}`, e); // nächster Scan versucht es erneut
        }
      }

      // Intraday (5m): Yahoo liefert ~5 Handelstage. Erst-Backfill alle Tage,
      // danach nur der jüngste Tag (1 Chunk-Doc je ET-Tag, idempotent).
      try {
        const intraday = await getIntradayBars(symbol);
        const days = [...intraday.keys()].sort();
        // 5-min-Closes ins Marktbild: Signal-Basis des 'intraday'-Zeitrahmens
        const md = marketData.get(symbol);
        if (md) md.closes5m = days.flatMap((d) => intraday.get(d) ?? []).map((b) => b.c);
        const writeDays = symDoc.get('intradayBackfilledAt') ? days.slice(-1) : days;
        for (const day of writeDays) {
          batch.set(symRef.collection('ohlc5m').doc(day), {
            date: day,
            bars: intraday.get(day),
            updatedAt: now.toISOString(),
          });
        }
        if (!symDoc.get('intradayBackfilledAt')) {
          batch.set(symRef, { intradayBackfilledAt: now.toISOString() }, { merge: true });
        }
        intradayOk += 1;

        // Intraday-Kurzfrist-Prognose (Prognose 2.0 Teil 2): Projektion der
        // nächsten Stunde, bei JEDEM Scan neu berechnet (maximale Update-Rate);
        // Shadow-Gitter loggt nur bei offenem Markt (Session-Gate im Forecaster).
        try {
          const flat = days.flatMap((d) => intraday.get(d) ?? []);
          const ifc = await runIntradayForecast(
            symbol,
            flat,
            offenMitUhr(symbol, now, uhrOffen),
            news,
          );
          if (md) md.intradayPct = ifc?.predictedPct ?? null;
          batch.set(
            symRef,
            {
              forecastIntraday: ifc
                ? {
                    points: ifc.points,
                    band: ifc.band,
                    lookback: ifc.lookback,
                    predictedPct: Math.round(ifc.predictedPct * 100) / 100,
                    baseT: ifc.points[0]!.t - 300,
                    updatedAt: now.toISOString(),
                    calib: ifc.calib,
                  }
                : null,
            },
            { merge: true },
          );
        } catch (err) {
          logger.warn(`Intraday-Forecast-Fehler ${symbol}`, err);
        }
      } catch (err) {
        logger.warn(`Intraday-Fehler ${symbol}`, err);
        intradayError ??= `${symbol}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 180);
      }

      // Indikator-Snapshot des letzten Handelstags (1 Doc/Tag, überschreibend).
      // `date` zusätzlich als Feld: Firestore kann nicht absteigend über
      // Doc-IDs sortieren (kein descending key scan) — Clients sortieren
      // deshalb über dieses Feld.
      batch.set(symRef.collection('indicators').doc(lastDate), {
        ...sig.snapshot,
        date: lastDate,
      });

      // Schatten-Kante je Klasse (MG4, 04.08.): Das Signal des VORIGEN Scans
      // steht am Markt-Dokument; jetzt liegt der Kurs vor, den es
      // vorhergesagt hat. Die Differenz — vorzeichenrichtig zur Richtung,
      // abzüglich Roundtrip-Kosten — ist die Kante dieser Signalquelle.
      //
      // Der Punkt daran: Sie entsteht UNABHÄNGIG davon, ob gehandelt wurde.
      // Steht eine Klasse per Regler auf 0, misst der Schatten weiter, und
      // sie kann sich zurückverdienen. Ohne das wäre jedes Abschalten
      // endgültig (siehe shared/src/classShadow.ts).
      //
      // Kostet nichts: Das Markt-Dokument wird ohnehin gelesen und
      // geschrieben — es kommt nur ein Feld dazu.
      // BEWUSST 2× Taker, obwohl Krypto-Einstiege seit Hebel 1b Maker
      // zahlen: Dieses Aggregat trägt >1 000 Alt-Signale, die mit 2× Taker
      // gerechnet wurden — ein Satzwechsel mittendrin mischte zwei
      // Gebührenordnungen in eine Zahl. Die Reihe mit den ECHTEN Kosten ist
      // die HALTE-Reihe unten (roundtripFeeRateForClass), und nur sie
      // entscheidet den Regler-Rückweg (classAdvisor, 17.08.).
      const kosten = feeRateForClass(classify(symbol)) * 2;
      const vorher = leseSchattenSignal(symDoc.get('lastSignal'), now.getTime());
      if (vorher) {
        const kl = classify(symbol);
        const beitrag = bewerteSchattenSignal(vorher, sig.price, kosten);
        schattenKlassen[kl] = addiereSchatten(schattenKlassen[kl], beitrag);
        schattenVarianten.live = addiereSchatten(schattenVarianten.live, beitrag);
        zuVariante('live', kl, beitrag);
        /* Dieselben Signale, gefiltert (MI2). Fehlt das Feld, stammt das
         * Signal aus der Zeit vor der Messung — dann NICHT mitzählen statt
         * `true` anzunehmen: Eine ungefilterte Zahl in einem Zähler namens
         * „gefiltert" wäre schlimmer als ein leerer Zähler. */
        if (vorher.kostenOk === true) {
          schattenVarianten.live_kosten = addiereSchatten(schattenVarianten.live_kosten, beitrag);
          zuVariante('live_kosten', kl, beitrag);
        }
        // Exit-Stil-Messung (06.08.): dieselben Beiträge, nach Signaltyp
        // getrennt. `gemischt` läuft bewusst in KEINE der beiden — die
        // Hypothese handelt von den klaren Fällen.
        if (vorher.typ === 'trend') {
          schattenVarianten.live_trend = addiereSchatten(schattenVarianten.live_trend, beitrag);
        } else if (vorher.typ === 'umkehr') {
          schattenVarianten.live_umkehr = addiereSchatten(schattenVarianten.live_umkehr, beitrag);
        }
      }
      /* Tages-Horizont bewerten (Task 94): Das gereifte Signal gegen den
       * HEUTIGEN Kurs — dieselbe Kosten- und Richtungsrechnung wie beim
       * 5-Minuten-Schatten, nur der Horizont ist ein anderer. Trägt die
       * Kante hier die Kosten, heißt der Hebel „länger halten". */
      if (tagSlot.status === 'reif') {
        const beitragTag = bewerteSchattenSignal(tagSlot.signal, sig.price, kosten);
        schattenVarianten.live_tag = addiereSchatten(schattenVarianten.live_tag, beitragTag);
        zuVariante('live_tag', classify(symbol), beitragTag);
        if (tagSlot.signal.typ === 'trend') {
          schattenVarianten.live_tag_trend
            = addiereSchatten(schattenVarianten.live_tag_trend, beitragTag);
        } else if (tagSlot.signal.typ === 'umkehr') {
          schattenVarianten.live_tag_umkehr
            = addiereSchatten(schattenVarianten.live_tag_umkehr, beitragTag);
        }
      }
      /* Halte-Horizont bewerten (17.08.) — die Messung, die ab jetzt über den
       * Rückweg einer abgeschalteten Klasse entscheidet.
       *
       * Zwei Korrekturen gegenüber dem Fünf-Minuten-Schatten, und beide sind
       * Korrekturen der MESSUNG, keine Lockerung einer Schwelle:
       *
       *  1. Das Fenster ist die Haltedauer der Klasse statt des
       *     Scan-Intervalls (`pruefeHalteSlot` oben).
       *  2. Die Kosten sind Maker (Einstieg) + Taker (Ausstieg) statt
       *     zweimal Taker — bei Krypto 0,40 % statt 0,50 %, weil Einstiege
       *     seit dem 15.08. als Limit-Order laufen und Exits Market bleiben.
       *
       * Die Rückhol-Schwelle selbst (Kante > 0, n ≥ SCHATTEN_MIN_N, Rückkehr
       * nur mit halbem Gewicht) bleibt unangetastet. */
      if (halteSlot.status === 'reif') {
        const kl = classify(symbol);
        const beitragHalte = bewerteSchattenSignal(
          halteSlot.signal,
          sig.price,
          roundtripFeeRateForClass(kl),
        );
        schattenHalteKlassen[kl] = addiereSchatten(schattenHalteKlassen[kl], beitragHalte);
        schattenVarianten.live_halte = addiereSchatten(schattenVarianten.live_halte, beitragHalte);
        zuVariante('live_halte', kl, beitragHalte);
      }
      signalDirs[sig.direction] += 1;
      /* Wie oft die Ampel-gedeckte Trendstimme entschieden hat (17.08.).
       *
       * Erkennbar daran, dass ein Kauf-Signal mit WENIGER Stimmen zustande
       * kam, als die Konfluenz sonst verlangt. Ohne diesen Zähler ließe sich
       * die Wirkung der Regel nicht von einem allgemein lebhafteren Markt
       * unterscheiden — und dann wäre nicht zu belegen, ob sie hilft oder
       * nur zufällig mit besseren Tagen zusammenfiel. */
      if (sig.direction === 'buy' && sig.buyVotes < DEFAULT_STRATEGY.signals.minConfluence) {
        soloSignale += 1;
      }
      // Stimmen je INDIKATOR (04.08.). Warum das nötig wurde: `signalDirs`
      // zeigte über Stunden `buy: 0, sell: 2, hold: 37` — die Konfluenz
      // erzeugt im Aufwärtstrend fast nur Verkaufssignale, und die
      // Regime-Ampel blockt sie folgerichtig als Shorts gegen den Trend.
      // Ergebnis: Stillstand. Ob das an EINEM Indikator liegt oder an allen
      // dreien, ließ sich aus der Summe nicht ablesen — und ohne diese
      // Unterscheidung wäre jede Änderung an der Konfluenz geraten.
      for (const [name, richtung] of Object.entries(sig.votes)) {
        const eintrag = voteDirs[name] ?? { buy: 0, sell: 0, hold: 0 };
        if (richtung === 'buy' || richtung === 'sell' || richtung === 'hold') {
          eintrag[richtung] += 1;
        }
        voteDirs[name] = eintrag;
      }
      // Wie knapp war es? Ein Signal, dem EINE Stimme zur Konfluenz fehlte,
      // ist etwas anderes als eines, das weit daneben lag: Im ersten Fall
      // würde eine niedrigere Schwelle Trades freisetzen, im zweiten nicht.
      if (sig.direction === 'hold') {
        const beste = Math.max(sig.buyVotes, sig.sellVotes);
        if (beste > 0 && beste === sig.requiredConfluence - 1) knappVerfehlt += 1;
      }
      // Konfluenz-Signal dieses Scans
      batch.set(symRef.collection('signals').doc(scanId), {
        direction: sig.direction,
        confluence: sig.confluence,
        buyVotes: sig.buyVotes,
        sellVotes: sig.sellVotes,
        requiredConfluence: sig.requiredConfluence,
        votes: sig.votes,
        price: sig.price,
        at: now.toISOString(),
        // Transparenz: effektives Prognose-Stimmgewicht dieses Scans
        forecastVote: {
          base: Math.trunc(DEFAULT_STRATEGY.signals.forecastWeight),
          weight: fcVote.weight,
          factor: fcVote.factor,
        },
      });

      await batch.commit();
      scanned.push(symbol);
    } catch (err) {
      errors[symbol] = err instanceof Error ? err.message : String(err);
      logger.error(`Scan-Fehler ${symbol}`, err);
    }
  }

  // Auto-Trades pro User (1 Marktdaten-Fetch oben, N Auswertungen hier).
  // Geguarded: Ein Fehler hier darf den Heartbeat nicht verhindern — sonst
  // bleibt meta/health stehen und die Ursache ist ohne GCP-Konsole unsichtbar.
  let trades = 0;
  let entryGate: EntryGateStats = {
    geprueft: 0,
    nicht_handelbar: 0,
    cluster_voll: 0,
    news_veto: 0,
    ki_veto: 0,
    unter_kosten: 0,
    kante_wuerde_blocken: 0,
    short_zins_blockt: 0,
    klasse_aus: 0,
    breaker_aktiv: 0,
    abgleich_drift: 0,
    fremdbestand: 0,
    pdt_schutz: 0,
    ohne_atr_durchgelassen: 0,
    filter_blockiert: 0,
    regime_gegen_trend: 0,
    regime_stress: 0,
    hebel_frei: 0,
    pos_limit: 0,
    cooldown_aktiv: 0,
    sockel_besitz: 0,
    quote_wuerde_blocken: 0,
    gewinntermin_wuerde_blocken: 0,
    illiquide_wuerde_blocken: 0,
    kleinstwert_wuerde_blocken: 0,
  };
  let lastError: string | null = null;
  // null = Trade-Block ist gar nicht gelaufen (Fehler davor) — das ist eine
  // andere Aussage als „0 Konten laufend" und darf nicht gleich aussehen.
  let konten: KontenStats | null = null;
  // null = kein Konto hat einen Broker hinterlegt ODER der Block lief nicht.
  // Auch das ist eine Aussage: Ohne verbundenes Konto gibt es nichts zu routen.
  let brokerStats: BrokerStats | null = null;
  /* Sizing-Schatten des Laufs (Hebel 2, 21.08.) — `null`, wenn der
   * Trade-Block gar nicht lief. Eine 0 wäre hier zweideutig: „gemessen und
   * nichts gefunden" sieht sonst aus wie „nicht gemessen". */
  let sizingSchattenLauf: SizingSchattenSumme | null = null;
  /* Wie oben `null`, solange der Trade-Block nicht lief — sonst behauptete
   * eine 0 „nichts steckt fest", obwohl gar nicht nachgesehen wurde. */
  let nachbuchungLaufGesamt: NachbuchungsLauf | null = null;
  /* KI-Kaskade (Stufe 2b): `null`, solange der Trade-Block nicht lief —
   * dieselbe Unterscheidung wie oben. */
  let kiLaufGesamt: KiLaufStats | null = null;
  let regimeKanteGesamt: Record<string, RegimeKante> | null = null;
  /* Hebel 1a (22.08.): Der Stand des HALTE-Schattens VOR diesem Lauf — die
   * Grundlage der gemessenen Einfangquote im Kosten-Tor.
   *
   * Eigener Lesevorgang statt Mitbenutzung des Blocks weiter unten, und das
   * ist Absicht: Jener Block liest, schreibt und wertet in einem Zug, und er
   * läuft NACH dem Handel. Ihn hierher zu ziehen hieße, den Schatten-Write
   * an den Trade-Block zu koppeln — ein Fehler dort nähme dann die Messung
   * mit. Ein Dokument-Read je Scan ist der Preis dafür, dass beide Wege
   * unabhängig scheitern können.
   *
   * Fehler ⇒ leerer Stand ⇒ das Tor rechnet wie bisher mit der Konstante.
   * Eine Messung darf den Handel nie blockieren, auch nicht durch Ausfall. */
  let quotenStand: Record<string, SchattenAuswertung> = {};
  try {
    const vor = await db.doc('meta/classShadow').get();
    const halte = (vor.get('klassenHalte') as Record<string, SchattenKlasse> | undefined) ?? {};
    quotenStand = Object.fromEntries(
      Object.entries(halte).map(([kl, k]) => [kl, werteSchattenAus(k)]),
    );
  } catch (err) {
    logger.warn('Einfangquoten-Stand nicht lesbar — Tor rechnet mit der Konstante', err);
  }
  try {
    await migrateTimeframeDaily(db);
    await migrateCorePctAll(db);
    const res = await executeUserTrades(await ohneSplitKurse(marketData, now), regime.state, scanId, quotenStand);
    trades = res.executed;
    entryGate = res.gate;
    konten = res.konten;
    brokerStats = res.broker;
    sizingSchattenLauf = res.sizing;
    nachbuchungLaufGesamt = res.nachbuchung;
    kiLaufGesamt = res.ki;
    regimeKanteGesamt = res.regimeKante;
  } catch (err) {
    lastError = `trades: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400);
    logger.error('Trade-Block fehlgeschlagen', err);
  }

  // Katalog-Versorgung (alle Marktgruppen, rotierender Chunk) — geguarded,
  // damit ein Yahoo-/Firestore-Schluckauf nie den Kern-Scan gefährdet.
  let catalogQuotes = 0;
  let catalogOpen = 0;
  try {
    const supply = await supplyCatalog(new Set(scanned), now, uhrOffen);
    catalogQuotes = supply.fresh;
    catalogOpen = supply.open;
  } catch (err) {
    lastError = lastError ?? `catalog: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400);
    logger.warn('Katalog-Versorgung fehlgeschlagen', err);
  }

  // Intraday-Prognosen bewerten (Prognose 2.0 Teil 2): Kurzfrist-Horizonte
  // realisieren binnen einer Stunde — huckepack im Scan statt täglich 16:30.
  let intradayScored = 0;
  // Die Zwischenstände (offen/fällig/verfallen/noch nicht realisiert) landen
  // mit im Heartbeat: Eine 0 bei „bewertet" allein sagt nicht, WORAN es lag —
  // genau daran hing der Befund vom 27.07., als die Zahl tagelang stand,
  // während gleichzeitig Prognosen entstanden.
  let intradayEval: Record<string, number> | null = null;
  try {
    const res = await evaluateIntradayDue();
    intradayScored = res.scored;
    intradayEval = {
      pending: res.pending,
      due: res.due,
      expired: res.expired,
      unrealized: res.unrealized,
    };
  } catch (err) {
    lastError = lastError ?? `evalIntraday: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400);
    logger.warn('Intraday-Eval fehlgeschlagen', err);
  }

  // Schatten-Kante je Klasse fortschreiben (MG4). Ein Scan liefert ~13
  // Datenpunkte — die Aussage entsteht erst über Tage, also muss das
  // Aggregat dauerhaft leben. `increment` statt Lesen-Rechnen-Schreiben:
  // Ein manuell ausgelöster Scan parallel zum Zeitplan darf keine
  // Datenpunkte verschlucken.
  /* Verwaiste Depot-Bindungen freigeben (Owner-Direktive 12.08.:
   * „unkompliziert, mit moeglichst wenig Verwaltungsaufwand").
   *
   * Ohne diese Raeumung bliebe ein Depot nach einem geloeschten oder
   * zurueckgesetzten Konto dauerhaft belegt — niemand koennte es je wieder
   * verbinden, auch der urspruengliche Besitzer nicht, und jeder Fall
   * landete als Handarbeit beim Betreiber.
   *
   * Nie den Scan gefaehrden: Ein Fehler hier ist ein Aufraeum-Problem, kein
   * Handels-Problem. */
  let waisenGeraeumt = 0;
  try {
    waisenGeraeumt = (await raeumeWaisen(now)).length;
  } catch (err) {
    logger.warn('Depot-Bindungen: Waisen-Raeumung fehlgeschlagen', err);
  }

  let schattenStand: Record<string, ReturnType<typeof werteSchattenAus>> | null = null;
  /** Derselbe Stand, aber haltedauer-gerecht gemessen (17.08.). */
  let schattenHalteStand: Record<string, ReturnType<typeof werteSchattenAus>> | null = null;
  try {
    const ref = db.doc('meta/classShadow');
    const vorstand = await ref.get();
    const alt = (vorstand.get('klassen') as Record<string, SchattenKlasse> | undefined) ?? {};
    // Getrenntes Unterfeld am SELBEN Dokument: ein Read, ein Write, zwei
    // Messvorschriften, die nie in eine Summe geraten können.
    const altHalte =
      (vorstand.get('klassenHalte') as Record<string, SchattenKlasse> | undefined) ?? {};
    const etwasNeu =
      Object.keys(schattenKlassen).length > 0 || Object.keys(schattenHalteKlassen).length > 0;
    if (etwasNeu) {
      await ref.set(
        {
          ...(Object.keys(schattenKlassen).length > 0
            ? { klassen: schattenInkremente(schattenKlassen) }
            : {}),
          ...(Object.keys(schattenHalteKlassen).length > 0
            ? { klassenHalte: schattenInkremente(schattenHalteKlassen) }
            : {}),
          updatedAt: now.toISOString(),
          ...(vorstand.get('startedAt') ? {} : { startedAt: now.toISOString() }),
          // Eigener Startstempel: Die Halte-Reihe beginnt Tage bis Wochen
          // nach der Fünf-Minuten-Reihe. Ein gemeinsames `startedAt` würde
          // ihre Laufzeit — und damit die Erwartung, wann sie belastbar ist —
          // um genau diese Differenz zu groß aussehen lassen.
          ...(vorstand.get('halteStartedAt') || Object.keys(schattenHalteKlassen).length === 0
            ? {}
            : { halteStartedAt: now.toISOString() }),
        },
        { merge: true },
      );
    }
    schattenStand = schattenStandAus(alt, schattenKlassen);
    schattenHalteStand = schattenStandAus(altHalte, schattenHalteKlassen);
  } catch (err) {
    logger.warn('Schatten-Kante nicht fortgeschrieben', err); // nie den Scan gefährden
  }

  // Dasselbe für den Vergleich der beiden Signal-Lesarten (MI). Eigenes
  // Dokument, weil es eine andere Frage beantwortet: nicht „welche Klasse
  // trägt?", sondern „welche Signal-Logik trägt?".
  let variantenStand: Record<string, ReturnType<typeof werteSchattenAus>> | null = null;
  try {
    const ref = db.doc('meta/signalShadow');
    const vorstand = await ref.get();
    const alt = (vorstand.get('varianten') as Record<string, SchattenKlasse> | undefined) ?? {};
    const beitraege = Object.entries(schattenVarianten).filter(([, v]) => v) as Array<
      [string, SchattenKlasse]
    >;
    if (beitraege.length > 0) {
      const inkremente: Record<string, Record<string, unknown>> = {};
      for (const [name, k] of beitraege) {
        // Klassen-Aufschlüsselung DERSELBEN Beiträge — ein zweites
        // Unterfeld am selben Dokument, kein zweiter Write.
        const jeKlasse = schattenInkremente(schattenVariantenKlassen[name] ?? {});
        inkremente[name] = {
          n: FieldValue.increment(k.n),
          summePct: FieldValue.increment(k.summePct),
          treffer: FieldValue.increment(k.treffer),
          summeRohPct: FieldValue.increment(k.summeRohPct ?? 0),
          nRoh: FieldValue.increment(k.nRoh ?? 0),
          // Horizont (17.08.): Bei den Varianten ist er die halbe Aussage —
          // `live` und `live_halte` lesen dieselben Signale, der Unterschied
          // IST das Zeitfenster.
          summeAlterMs: FieldValue.increment(k.summeAlterMs ?? 0),
          nAlter: FieldValue.increment(k.nAlter ?? 0),
          ...(Object.keys(jeKlasse).length > 0 ? { klassen: jeKlasse } : {}),
        };
      }
      await ref.set(
        {
          varianten: inkremente,
          updatedAt: now.toISOString(),
          ...(vorstand.get('startedAt') ? {} : { startedAt: now.toISOString() }),
        },
        { merge: true },
      );
    }
    const namen = new Set([...Object.keys(alt), ...beitraege.map(([n]) => n)]);
    variantenStand = {};
    for (const name of namen) {
      const a = alt[name] ?? { n: 0, summePct: 0, treffer: 0 };
      const b = schattenVarianten[name as keyof typeof schattenVarianten]
        ?? { n: 0, summePct: 0, treffer: 0 };
      variantenStand[name] = werteSchattenAus({
        n: a.n + b.n,
        summePct: Math.round((a.summePct + b.summePct) * 10_000) / 10_000,
        treffer: a.treffer + b.treffer,
        ...summiereRoh(a, b),
        ...summiereAlter(a, b),
      });
    }
  } catch (err) {
    logger.warn('Varianten-Schatten nicht fortgeschrieben', err);
  }

  // Task 19 Teil 2c: Tagesaggregat der Fundamental-Messung. Nur Scans mit
  // US-Aktien schreiben das Feld (Red-Team H1: der Lagebericht um 18:25 ET
  // sähe sonst den Krypto-Scan von 18:20); gleicher ET-Tag summiert.
  const fsVorher = (await db.doc('meta/health').get().catch(() => null))?.get('fundamentalSchatten') as Parameters<typeof fundamentalSchattenTag>[0];
  const fundamentalSchatten = fundamentalSchattenTag(
    fsVorher,
    [...marketData.entries()].map(([s, d]) => ({ klasse: classify(s), befund: d.fundamental })),
    entryGate,
    budgetTag(now),
    now.toISOString(),
  );
  // Heartbeat für Monitoring-Alerts (SETUP.md §J): meta/health ist öffentlich
  // lesbar (meta-Rules) und enthält bewusst KEINE sensiblen Daten.
  await db
    .doc('meta/health')
    .set(
      {
        lastScanAt: now.toISOString(),
        lastScanId: scanId,
        lastRunAt: now.toISOString(),
        lastRunSkipped: null,
        symbolsOk: scanned.length,
        symbolsFailed: Object.keys(errors).length,
        // Was gerade beobachtet wird — die Oberfläche zeigt genau diese
        // Symbole an. Ohne die Liste im Heartbeat müsste sie raten oder
        // eine eigene Auswahl treffen, und dann zeigte das Dashboard etwas
        // anderes, als die Engine handelt.
        watched: scanned,
        intradayOk,
        // live_tag-Selbstdiagnose (07.08.): Slot-Bestand je Scan — zeigt ohne
        // GCP-Konsole, ob Tages-Slots gesetzt werden und wann sie reifen.
        signalTag: tagZaehler,
        /* Slot-Bestand des HALTE-Schattens (17.08.). Dieselbe Diagnose wie
         * `signalTag`, und diesmal von Anfang an dabei: Bei `live_tag` stand
         * nach zwölf Tagen n=10, wo die Mechanik ~13 am Tag zulässt, und die
         * Ursache war ohne diese Zähler nicht zu belegen. Steht hier `leer`
         * dauerhaft bei fast allen Symbolen, fehlen keine Kurse, sondern
         * gerichtete Signale — dann ist der Engpass die Konfluenz und nicht
         * der Horizont. */
        signalHalte: halteZaehler,
        intradayError,
        intradayScored,
        intradayEval,
        trades,
        // Was an der Einstiegs-Prüfung passiert ist (Befund 28.07.). Ohne
        // diese Zahlen wäre der Effekt der Filter nicht messbar: Ein Scan
        // ohne Trades sieht mit und ohne Filter identisch aus. Der
        // Regelkreis: `unter_kosten` über Tage hoch bei `trades: 0` ⇒
        // Schwelle zu scharf; `ohne_atr_durchgelassen` hoch ⇒ die Schwelle
        // prüft gar nicht, und die Ursache liegt bei den Daten, nicht am
        // Parameter.
        entryGate,
        // Task 19 Teil 2c: Tagesaggregat — nur wenn dieser Scan US-Aktien hatte,
        // sonst bleibt der Stand des letzten US-Scans stehen (merge).
        ...(fundamentalSchatten ? { fundamentalSchatten } : {}),
        /* Broker-Anbindung (M13): Kommt das Order-Routing bis zum Broker?
         *
         * `verbunden: 0` heißt: Kein Konto hat einen Schlüssel hinterlegt —
         * dann ist Stille im Depot völlig richtig. `verbunden: 1, fehler: 1`
         * heißt etwas ganz anderes, sieht aber ohne diese Zahlen genauso
         * aus. Aggregiert und ohne Konto-Bezug, weil meta/health öffentlich
         * lesbar ist. */
        broker: brokerStats,
        /* Was die Konfluenz überhaupt PRODUZIERT (04.08.).
         *
         * Die Blockade-Zähler oben sehen nur, was am Tor ankommt. Erst diese
         * Verteilung sagt, ob ein Scan ohne Trades ein ruhiger Markt war
         * (viel `hold`) oder ein Markt, in dem die Engine gegen den Trend
         * wollte und dafür gestoppt wurde (viel `sell` bei Regime `trend`).
         * Im Log sehen beide Fälle identisch aus — als „keine Trades".
         *
         * Zusammen mit `regime` darunter ist das die Diagnose: Steht hier
         * dauerhaft `sell` weit über `buy`, während das Regime `trend`
         * meldet, sucht die Signal-Logik Umkehrpunkte in einem laufenden
         * Trend — und die Ampel blockt dann nicht zu viel, sondern rettet. */
        signalDirs,
        voteDirs,
        knappVerfehlt,
        /* Wirkung der Ampel-gedeckten Trendstimme (17.08.).
         *
         * `erzeugt` sind die Kauf-Signale dieses Scans, die es ohne die
         * Regel nicht gäbe; `ampel` sagt, ob sie überhaupt scharf war (nur
         * bei `trend`). Beide zusammen mit `knappVerfehlt` darüber: Sinkt
         * `knappVerfehlt` und steigt `erzeugt`, wirkt genau diese Regel —
         * und nicht ein zufällig lebhafterer Markt. */
        trendSolo: { erzeugt: soloSignale, ampel: regime.state },
        /* Schatten-Kante je Anlageklasse (MG4) — kumuliert, nicht je Scan.
         *
         * Die Zahl beantwortet die Frage, die die Trade-Kante nicht
         * beantworten kann: Wie gut sagen die Signale einer Klasse die
         * Richtung voraus, wenn dort gerade GAR NICHT gehandelt wird? Ohne
         * sie friert die Empfehlung einer abgeschalteten Klasse auf dem
         * Stand des Abschaltens ein — und die Entscheidung wird faktisch
         * endgültig, obwohl der Regler graduell gemeint ist. */
        schatten: schattenStand,
        /* ── Haltedauer-gerechte Schatten-Kante (17.08.) ─────────────────
         *
         * Die Zahl, die ab jetzt über den Rückweg einer abgeschalteten
         * Klasse ENTSCHEIDET (siehe snapshotEquity). `schatten` darüber
         * bleibt als Diagnose stehen, hat aber ein Zeitfenster, das es im
         * Handel nicht mehr gibt: fünf Minuten gegen eine Mindesthalte von
         * 48 h bei Krypto.
         *
         * `alterMin` je Klasse ist der Beweis, dass die Fenster jetzt
         * stimmen — steht dort 2 880 bei Krypto, misst der Schatten
         * dasselbe, was die Engine hält. Steht dort 5, ist der Umbau
         * zurückgefallen, und die Kante ist wieder eine Zahl ohne Einheit. */
        schattenHalte: schattenHalteStand,
        /* ── Einfangquote je Klasse (11.08.) ────────────────────────────
         *
         * Die Zahl, mit der `costGate` über jeden Einstieg entscheidet:
         * „erwartete Bewegung × Einfangquote — trägt das die Kosten?" Sie
         * war eine Konstante aus EINER Messwoche, und ausgerechnet die
         * Klasse mit der optimistischsten Annahme (`etf_thematic`, 0,5)
         * steht heute mit −1 812 $ als größter Verlustbringer im Buch.
         *
         * Hier steht, was die laufende Messung stattdessen sagt, und wie
         * weit sie noch von der Beweislast entfernt ist. Solange
         * `herkunft` auf `annahme_zu_wenig_daten` steht, rechnet die
         * Engine unverändert mit der Konstante — die Messung ist noch
         * keine Grundlage für eine Kapitalentscheidung. */
        // Depot-Bindungen: wie viele verwaiste Eintraege dieser Lauf
        // freigegeben hat. Bleibt die Zahl dauerhaft > 0, raeumt die
        // Selbstheilung immer wieder dasselbe — dann stimmt etwas anderes
        // nicht, und das soll sichtbar sein statt nur im Log zu stehen.
        depotWaisen: waisenGeraeumt,
        einfangquoten: schattenStand
          ? Object.fromEntries(
              Object.entries(schattenStand).map(([kl, a]) => {
                const b = wirksameEinfangquote(kl, a);
                return [kl, { quote: b.quote, herkunft: b.herkunft, gemessen: b.gemessen, n: b.n }];
              }),
            )
          : null,
        /* ── Dieselbe Quote, haltedauer-gerecht gemessen (Hebel 1a, 22.08.) ──
         *
         * Die Zeile darüber misst über fünf Minuten. Das Kosten-Tor rechnet
         * die erwartete Bewegung aber über die MINDESTHALTEDAUER hoch — bei
         * Krypto 2 880 Minuten. Eine Quote aus dem Fünf-Minuten-Fenster
         * gegen diese Rechnung zu halten, ist derselbe Kategorienfehler, den
         * der Halte-Schatten am 17.08. für die Klassen-Kante behoben hat.
         *
         * DIESE Zahl ist deshalb die, an der abzulesen ist, was ein
         * Scharfschalten der gemessenen Quote täte — zusammen mit dem
         * Gate-Zähler `quote_wuerde_blocken`. Die Zeile darüber bleibt als
         * Diagnose stehen; sie hat den längeren Datenschwanz. */
        einfangquotenHalte: schattenHalteStand
          ? Object.fromEntries(
              Object.entries(schattenHalteStand).map(([kl, a]) => {
                const b = wirksameEinfangquote(kl, a);
                return [kl, { quote: b.quote, herkunft: b.herkunft, gemessen: b.gemessen, n: b.n }];
              }),
            )
          : null,
        // Die Regime-Lesart (MI) ist eingestellt (05.08. entschieden, 07.08.
        // vollzogen) — das historische Aggregat bleibt in meta/signalShadow
        // stehen. Der Heartbeat wird mit merge geschrieben, deshalb reicht
        // Weglassen nicht: Die alten Felder müssen aktiv gelöscht werden,
        // sonst zeigt das Dokument für immer den letzten Stand vor der
        // Einstellung (Fund 07.08.: Felder standen nach dem Vollzug noch da).
        regimeDirs: FieldValue.delete(),
        regimeVoteDirs: FieldValue.delete(),
        signalSchatten: variantenStand,
        // Konten-Zähler (Owner-Fund 02.08.): WER am Handel teilnimmt und wer
        // still übersprungen wird — als Summen, ohne Konto-Bezug. Steht
        // `wartet_freischaltung` > 0 bei einem User mit „Engine an", ist die
        // fehlende Freischaltung die Ursache, nicht der Markt.
        konten,
        // Alter Name, bis die Oberfläche nachzieht — der Inhalt ist derselbe
        // wie `entryGate`, nur ohne die Durchlass-Zahl.
        entryBlocks: {
          nicht_handelbar: entryGate.nicht_handelbar,
          cluster_voll: entryGate.cluster_voll,
          unter_kosten: entryGate.unter_kosten,
        },
        // Katalog-Beobachtung (Owner-Frage 28.07. „alles immer parallel"):
        // `catalogQuotes` = in DIESEM Scan frisch bekurste Katalog-Symbole,
        // `catalogOpen` = wie viele überhaupt einen offenen Markt hatten.
        // Stehen die beiden auseinander, hat ein Spark-Chunk gepatzt — das
        // wäre sonst unsichtbar, weil fehlende Kurse einfach alte bleiben.
        catalogQuotes,
        catalogOpen,
        // News-Rückkehr 29.07.: wie viele Symbole in DIESEM Scan frische
        // Feeds bekamen. Steht die Zahl dauerhaft auf 0, sind die Feeds
        // tot — und das Veto damit still abgeschaltet (fails open). Genau
        // deshalb muss die Zahl hier stehen: Ein stilles Veto sieht sonst
        // aus wie ein Markt ohne Ereignisse.
        newsFetched,
        // Regime-Ampel: Zustand + Eingangsgrößen (Transparenz). Steuert in
        // Stufe 1 nichts — er wird gemessen und in die Steckbriefe des
        // Trade-Filters gestempelt, damit der je Regime getrennt lernt.
        regime,
        // Hebel 2 (15.08.): Was die Seitwärts-Bremse in DIESEM Lauf an
        // Frequenz und Größe gedämpft hat — deklarativ, damit die Wirkung
        // je Lauf nachlesbar ist statt nur im Code zu stehen.
        /* Hebel 2, Messung (08.10.): die Kante je Regime aus den
         * Steckbriefen — damit die Seitwärts-Bremse eine Zahl bekommt,
         * gegen die man sie halten kann. Keine neuen Lesevorgänge; die
         * Zähler liegen ohnehin öffentlich in meta/tradeFilter. */
        regimeKante: regimeKanteGesamt,
        regimeBremse: {
          state: regime.state,
          cooldownFaktor: regime.state === 'seitwaerts' ? SEITWAERTS_COOLDOWN_FAKTOR : 1,
          cooldownMindestMin: regime.state === 'seitwaerts' ? SEITWAERTS_COOLDOWN_MIN : null,
          groessenFaktor: regimeGroessenFaktor(regime.state),
          /* Stand die Ampel auf `seitwaerts`, WEIL nichts gemessen werden
           * konnte? (Kapital-Panel 21.08., Hebel 1.) Der Fallback ohne
           * SMA-Lage und ohne realisierte Vol ist absichtlich konservativ —
           * aber er halbiert die Positionsgröße wie ein echtes
           * Seitwärts-Regime. Wie oft er greift, hat bisher NIEMAND
           * gemessen; das Red-Team hat genau deshalb abgelehnt, den
           * Fallback zu lockern: erst zählen, dann urteilen. */
          datenlos: regime.aboveSma200 === null && regime.realizedVolPct === null,
        },
        /* Was die Tranche auf EQUITY-Basis wäre (Hebel 2, 21.08.) — reine
         * Messung, keine Order ändert sich. `mehrPct` sagt, wie viel mehr
         * Kapital gearbeitet hätte; `kollisionsQuotePct`, wie oft der Cash
         * dafür nicht gereicht hätte. Erst wenn beide über 14 Tage und 20
         * Einstiege die vorregistrierten Schwellen halten, ist eine
         * Umstellung verhandelbar — mit Owner-Freigabe. */
        sizingSchatten: sizingSchattenLauf,
        /* Fill-Nachbuchung (Owner-Fund 21.08.: „5 Trades nicht
         * registriert"). `steckt > 0` heisst: Die Heilung hat aufgegeben,
         * hier hilft nur noch die Depot-Übernahme. Genau diese Zahl fehlte
         * bisher — deshalb konnte ein Rückstand tagelang unbemerkt liegen. */
        nachbuchung: nachbuchungLaufGesamt,
        /* KI-Kaskade Stufe 2b (06.10.): was die KI-Urteile in diesem Lauf
         * bewirkt haben — Stimmen, Probe-Einstiege, Vetos, Ausstiege, Stops.
         * Ohne Kosten und ohne Konto-Bezug (meta/health ist öffentlich). */
        ki: kiLaufGesamt,

        // Termin-Kalender (04.08., Schatten): Was steht an, und liegt der Tag
        // im Turn-of-the-Month-Fenster? Steuert noch NICHTS — erst wenn die
        // Auswertung über genug Termine zeigt, dass es sich lohnt. Bis dahin
        // ist es die Datengrundlage, an der sich das später messen lässt.
        kalender: calendarReading(now),
        lastError,
        lastErrorAt: lastError ? now.toISOString() : null,
      },
      { merge: true },
    )
    .catch((err) => logger.warn('Heartbeat-Write fehlgeschlagen', err));

  // Stufe 3, Untätigkeits-Alarm: je Scan zählen, ob eine handlungsfähige
  // KI-Lage vorlag und ob irgendeine KI-Aktion folgte. kiBewertung bildet
  // daraus Tagesdeltas; „Lage ja, Aktion nie" über zwei Handelstage ist der
  // Alarm. Nur Zähler, kein Konto-Bezug.
  if (kiLaufGesamt) {
    const aktionen =
      kiLaufGesamt.einstiege + kiLaufGesamt.verkauft + kiLaufGesamt.stops + kiLaufGesamt.vetoAufgehoben;
    await db
      .doc('meta/kiStats')
      .set(
        {
          wirkung: {
            lageScans: FieldValue.increment(kiLaufGesamt.lage > 0 ? 1 : 0),
            aktionen: FieldValue.increment(aktionen),
          },
        },
        { merge: true },
      )
      .catch((err) => logger.warn('kiStats.wirkung nicht fortgeschrieben', err));
  }

  logger.info(`Scan ${scanId}: ${scanned.length}/${symbols.length} Symbole ok, ${trades} Trade(s)`);
  return { scanId, scanned, errors, trades };
}

/** Alle 5 Minuten; der Gate macht außerhalb der Marktzeiten einen No-Op.
 *  512 MiB statt Default 256 (Live-OOM 25.07.: „Memory limit exceeded with
 *  259–274 MiB" — 5J-Backfill + Katalog-Versorgung + volle Watchlist brauchen
 *  Luft); 180 s Timeout für den Erst-Backfill mehrerer Symbole. */
export const scanMarket = onSchedule(
  {
    schedule: 'every 5 minutes',
    timeZone: 'America/New_York',
    retryCount: 0,
    /* 1GiB seit 15.08.: Cloud Logging zeigte ab 14:55 UTC „Memory limit of
     * 512 MiB exceeded with 513/525 MiB used" — die Instanz wurde mitten im
     * Scan abgeschossen und neu gestartet. Der Scan ist über die scanId
     * idempotent, aber ein halber Lauf ist trotzdem ein Loch in der
     * Messung. Das Set ist organisch gewachsen (30 Symbole, 25 Positionen,
     * Schatten-Varianten, Flotte) — das Limit war schlicht zu knapp. */
    memory: '1GiB',
    timeoutSeconds: 180,
    // Kein KI-Secret mehr: Der Scan ruft seit 28.07. keine Claude-API auf —
    // Der Scan ruft kein Sprachmodell mehr auf (MILESTONES M6).
    // Tresor-Schlüssel für `v1:`-verschlüsselte Broker-Zugangsdaten (s. appcheck.ts).
    secrets: ['BROKER_MASTER_KEY'],
  },
  async () => {
    try {
      await runScan(false);
    } catch (err) {
      // Selbstdiagnose ohne GCP-Konsole: Die Fehlermeldung (nie Secrets —
      // unsere Fehlerpfade loggen keine Keys) landet im öffentlichen
      // meta/health, damit ein roter Lauf von außen erklärbar ist. Der
      // Fehler wird rethrown, damit Cloud Logging + Monitoring ihn sehen.
      const msg = (err instanceof Error ? err.message : String(err)).slice(0, 400);
      logger.error('runScan fehlgeschlagen', err);
      await getFirestore()
        .doc('meta/health')
        .set({ lastError: `scan: ${msg}`, lastErrorAt: new Date().toISOString() }, { merge: true })
        .catch(() => undefined);
      throw err;
    }
  },
);

/**
 * Manueller Trigger — NUR im Emulator (lokale Verifikation, MILESTONES M2
 * Abnahme). In Produktion hart 403, damit niemand Scan-Kosten erzeugen kann.
 */
export const scanNow = onRequest(EMULATOR_TRIGGER_OPTS, async (req, res) => {
  if (process.env.FUNCTIONS_EMULATOR !== 'true') {
    res.status(403).json({ error: 'scanNow ist nur im Emulator verfügbar' });
    return;
  }
  const force = req.query.force === '1';
  const result = await runScan(force);
  res.status(200).json(result);
});
