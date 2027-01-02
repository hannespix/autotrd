/**
 * Datenschicht — ausschließlich Firestore (`onSnapshot`/`getDocs`) und
 * Callables; kein fetch-Polling, kein /api/* (MILESTONES M3).
 */

import {
  accessLevelOf,
  type AccessLevel,
  type ErkenntnisChronik,
  type GlobalAxisStats,
  type KiBerichtDoc,
  type KanteJeTrade,
  type Position,
  type Quote,
  type ReibungJeKlasse,
  type ReifeBefund,
  type SchattenKlasse,
  type Steuerbericht,
  type Strategy,
  type Wallet,
  absagenAusTag,
} from '@autotrd/shared';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot as fsOnSnapshot,
  orderBy,
  query,
  setDoc,
  startAfter,
  updateDoc,
  where,
  documentId,
  type QueryDocumentSnapshot,
  type Unsubscribe,
} from 'firebase/firestore';

// ── Listener-Buchhaltung (M9): jeder onSnapshot läuft über diesen Wrapper,
// damit Panel-Wechsel nachweislich keine Listener leaken (E2E-Zähler).
// Der Zähler liegt in listeners.ts statt hier, damit ihn auch Module
// hochzählen können, die data.ts nicht importieren.
import { listenerCount, trackListener } from './listeners.js';

export { listenerCount };

const onSnapshot = ((...args: Parameters<typeof fsOnSnapshot>): Unsubscribe =>
  trackListener(
    (fsOnSnapshot as (...a: unknown[]) => Unsubscribe)(...args),
  )) as typeof fsOnSnapshot;
import { connectFunctionsEmulator, getFunctions, httpsCallable } from 'firebase/functions';
import { getApp } from 'firebase/app';
import { db } from './firebase.js';
import { muxWatch } from './mux.js';
import type { ChartBar } from './chart.js';
import type { UmkehrKontoPlan, UmkehrStatus } from './umkehrKarte.js';

export interface MarketDocData {
  name?: string;
  assetClass?: string;
  quote?: Quote;
  /** Kennzahlen aus dem Chart-Abruf (Task 19): Vortag, Spannen, Volumen, Name, Börse. */
  kennzahlen?: Partial<import('@autotrd/shared').Kennzahlen> | null;
  /** Firmenprofil und Fundamentaldaten (Task 19, Teil 2) aus dem täglichen Profil-Lauf. */
  profil?: Partial<import('@autotrd/shared').Profil> | null;
  /** News-Lage (News-Rückkehr 29.07.): Veto-Grundlage + Schlagzeilen-Anzeige. */
  news?: import('@autotrd/shared').NewsSnapshot | null;
  forecast?: {
    points: Array<{ time: string; value: number }>;
    band: Array<{ time: string; upper: number; lower: number }>;
    lookback: number;
    predictedPct: number;
    baseDate: string;
    /** Band-Kalibrierung aus realisierter Fehlerverteilung (null = ±1σ Regression). */
    calib?: { s: number; maePct: number; n: number } | null;
  } | null;
  /** Kurzfrist-Prognose (nächste Stunde, 5-min-Raster) — je Scan erneuert. */
  forecastIntraday?: {
    points: Array<{ t: number; value: number }>;
    band: Array<{ t: number; upper: number; lower: number }>;
    lookback: number;
    predictedPct: number;
    baseT: number;
    updatedAt: string;
    calib?: { s: number; maePct: number; n: number } | null;
  } | null;
}

/** Aggregat je Lookback-Fenster — Rohmaterial des Self-Tunings. */
export interface ComboStatRow {
  n: number;
  hits: number;
  maeSum: number;
}

export interface ForecastStatsDoc {
  scored?: number;
  dirAccuracy?: number | null;
  best?: { lookback: number };
  tuningActive?: boolean;
  combos?: Record<string, ComboStatRow>;
  updatedAt?: string;
}

export function watchForecastStats(cb: (stats: ForecastStatsDoc | null) => void): Unsubscribe {
  return muxWatch(
    'forecastStats',
    (emit) =>
      onSnapshot(doc(db(), 'meta', 'forecastStats'), (snap) =>
        emit(snap.exists() ? snap.data() : null),
      ),
    (p) => cb(p as ForecastStatsDoc | null),
  );
}

/** Kurzfrist-Lernstatistik (meta/forecastStatsIntraday) — gleiche Struktur. */
export function watchForecastStatsIntraday(
  cb: (stats: ForecastStatsDoc | null) => void,
): Unsubscribe {
  return muxWatch(
    'forecastStatsIntraday',
    (emit) =>
      onSnapshot(doc(db(), 'meta', 'forecastStatsIntraday'), (snap) =>
        emit(snap.exists() ? snap.data() : null),
      ),
    (p) => cb(p as ForecastStatsDoc | null),
  );
}

/** Was die Engine im letzten Scan angefasst hat — zwei Tiefen, eine Quelle. */
export interface WatchScope {
  /** Tief analysiert: 5-min-Kerzen, Indikatoren, Prognose, Handelsentscheidung. */
  symbols: string[];
  /** Katalog-Symbole mit offenem Markt in diesem Scan. */
  catalogOpen: number;
  /** Davon frisch bekurst (Spark-Bündel). Weicht ab ⇒ ein Chunk hat gepatzt. */
  catalogQuotes: number;
}

/**
 * Die Symbole, die die Engine gerade beobachtet und handelt.
 *
 * Quelle ist der Heartbeat des Scans, nicht eine gespeicherte Auswahl: Was
 * das Dashboard zeigt, MUSS das sein, was die Engine tatsächlich anfasst.
 * Bis 28.07. war es eine handverlesene Watchlist — die Anzeige konnte also
 * Symbole zeigen, die längst nicht mehr gehandelt wurden, und umgekehrt.
 *
 * `symbols` ist dabei nur die TIEFE Stufe. Kurse bekommt seit dem
 * Batch-Umbau der ganze Katalog bei jedem Scan (Owner-Frage: „kann das tool
 * nicht alles immer parallel beobachten?"); `catalogOpen`/`catalogQuotes`
 * machen das sichtbar, statt es dem Nutzer als „nur xx Symbole" zu zeigen.
 */
export function watchWatchedSymbols(cb: (scope: WatchScope) => void): Unsubscribe {
  return muxWatch(
    'watched',
    (emit) =>
      onSnapshot(doc(db(), 'meta', 'health'), (snap) =>
        emit(
          snap.exists()
            ? {
                symbols: (snap.get('watched') as string[] | undefined) ?? [],
                catalogOpen: (snap.get('catalogOpen') as number | undefined) ?? 0,
                catalogQuotes: (snap.get('catalogQuotes') as number | undefined) ?? 0,
              }
            : { symbols: [], catalogOpen: 0, catalogQuotes: 0 },
        ),
      ),
    (p) => cb(p as WatchScope),
  );
}

/** Bewertete Shadow-Prognose (market/{sym}/forecasts) fürs Prognose-Labor. */
export interface EvaluatedForecastRow {
  baseDate: string;
  lookback: number;
  predictedPct: number;
  evaluated: boolean;
  evaluatedAt?: string;
  maePct?: number;
  dirHit?: boolean;
  nPoints?: number;
}

/**
 * Letzte bewertete Prognosen eines Symbols (Vorhersage vs. Realität).
 * orderBy(evaluatedAt) filtert implizit auf bewertete Docs — unbewertete
 * haben das Feld nicht und fehlen im Index (kein Composite-Index nötig).
 */
export function watchEvaluatedForecasts(
  symbol: string,
  cb: (rows: EvaluatedForecastRow[]) => void,
): Unsubscribe {
  return muxWatch(
    `fclab:${symbol}`,
    (emit) => {
      const q = query(
        collection(db(), 'market', symbol, 'forecasts'),
        orderBy('evaluatedAt', 'desc'),
        limit(8),
      );
      return onSnapshot(q, (snap) => emit(snap.docs.map((d) => d.data())));
    },
    (p) => cb(p as EvaluatedForecastRow[]),
  );
}

export interface SignalRow {
  direction: 'buy' | 'sell' | 'hold';
  buyVotes: number;
  sellVotes: number;
  requiredConfluence: number;
  /**
   * Stimme je Quelle. `forecast` gehört dazu, auch wenn es lange fehlte
   * (22.08.): Der Server schreibt den Schlüssel längst, der Client-Typ kannte
   * ihn nicht — und ohne ihn summieren die Einzelstimmen einer Erklärung
   * nicht auf die angezeigte Gesamtzahl.
   *
   * FEHLT ein Schlüssel, wurde diese Quelle NICHT gerechnet (bei `forecast`
   * etwa, weil ihr Gewicht 0 war). Das ist etwas anderes als `'hold'`, was
   * heißt: gerechnet, aber ohne Ausschlag. Wer beides gleich behandelt,
   * erfindet eine Begründung.
   */
  votes: Partial<Record<'rsi' | 'macd' | 'bollinger' | 'forecast', 'buy' | 'sell' | 'hold'>>;
  price: number;
  at: string;
  /** Genauigkeitsgewichtetes Prognose-Stimmgewicht dieses Scans (Teil 4). */
  forecastVote?: { base: number; weight: number; factor: number | null };
}

export interface IndicatorRow {
  rsi: number | null;
  macd: { line: number; signal: number; histogram: number } | null;
  bollinger: { upper: number; middle: number; lower: number; pctB: number } | null;
}

const useEmulators = import.meta.env.VITE_FIREBASE_USE_EMULATORS === '1';
let fnsEmulatorConnected = false;

function fns(): ReturnType<typeof getFunctions> {
  const f = getFunctions(getApp());
  if (!fnsEmulatorConnected && useEmulators) {
    connectFunctionsEmulator(f, '127.0.0.1', 5001);
    fnsEmulatorConnected = true;
  }
  return f;
}

/** Profil (users/{uid}) serverseitig anlegen, falls es noch fehlt. */
/**
 * Profil serverseitig sicherstellen (idempotent).
 *
 * `risiko` ist die Fassung des Risikohinweises, der der Nutzer gerade
 * zugestimmt hat. Für BESTANDSKONTEN spielt sie keine Rolle — der Server
 * kehrt vorher um. Für ein NEUES Konto ist sie Bedingung: Ohne sie wirft
 * er `srv.risikoBestaetigungFehlt`, und es entsteht gar kein Profil.
 */
export async function ensureProfile(risiko?: string): Promise<void> {
  await httpsCallable(fns(), 'ensureProfile')(risiko === undefined ? {} : { risiko });
}

/**
 * Handelshistorie, Positionen und Kennzahlen auf null — Kursdaten bleiben.
 *
 * Das Bestätigungswort geht mit auf die Leitung und wird SERVERSEITIG noch
 * einmal geprüft. Ein Client-Guard allein wäre bei einer unumkehrbaren
 * Aktion keine Sicherung, nur eine Bequemlichkeit.
 */
export async function resetWallet(
  confirm: string,
  /**
   * Startkapital vom verbundenen Broker holen statt aus den Einstellungen.
   *
   * Nur beim Reset moeglich, nicht laufend: Der Kontostand ist die
   * Bezugsgroesse jeder Kennzahl. Wechselt er mitten in der Messung, beziehen
   * sich alte und neue Zahlen auf verschiedene Kapitalbasen.
   */
  vomBroker = false,
): Promise<ResetWalletResult> {
  const r = await httpsCallable(fns(), 'resetWallet')({ confirm, vomBroker });
  return r.data as ResetWalletResult;
}

/** Tages-Notbremse von Hand entriegeln (M12). */
export async function resetBreaker(): Promise<{ ok: true; warAusgeloest: boolean }> {
  const r = await httpsCallable(fns(), 'resetBreaker')({});
  return r.data as { ok: true; warAusgeloest: boolean };
}

export interface ResetWalletResult {
  ok: true;
  deleted: Record<string, number>;
  balance: number;
  resetAt: string;
  /** Woher der Startwert kam — „100.000 $" ohne Herkunft lässt offen, ob der
   *  Broker gefragt wurde oder die Einstellung gegriffen hat. */
  kapitalQuelle: 'einstellung' | 'broker';
  /** Warnung, wenn beim Broker noch Positionen liegen — der Reset leert nur
   *  das Buch, nie das Depot (Vorfall 05.08.). */
  hinweis?: string;
}

export interface TaxReportResult {
  ok: true;
  bericht: Steuerbericht;
  csv: string;
  gelesen: number;
  historieUnvollstaendig: boolean;
}

/**
 * Jahres-Steuerbericht serverseitig rechnen lassen.
 *
 * Bewusst KEIN Client-Rechenweg: Der Bericht braucht die volle Historie
 * inklusive Archiv, und die liegt hinter den Firestore-Regeln. Ihn im Browser
 * zu rechnen hieße, alle Trades aller Jahre zu laden — teuer und langsam,
 * ohne dass der Nutzer etwas davon hätte.
 */
export async function callTaxReport(jahr: number, echtgeld: boolean): Promise<TaxReportResult> {
  const r = await httpsCallable(fns(), 'taxReport')({ jahr, echtgeld });
  return r.data as TaxReportResult;
}

/** Fehlende Wechselkurse historischer Trades einfrieren (Kurs des Handelstages). */
export interface FxNachtragErgebnis {
  ok: true;
  geprueft: number;
  nachgetragen: number;
  ohneKurs: number;
}
export async function callFxNachtragen(): Promise<FxNachtragErgebnis> {
  const r = await httpsCallable(fns(), 'fxNachtragen')({});
  return r.data as FxNachtragErgebnis;
}

export interface BrokerStatusResult {
  ok: true;
  modus: 'paper' | 'live';
  wunschLive: boolean;
  envFreigabe: boolean;
  schluesselVorhanden: boolean;
  reife: ReifeBefund;
  kante: KanteJeTrade;
  konto: {
    id: string;
    status: string;
    currency: string;
    cash: number;
    equity: number;
    buyingPower: number;
    tradingBlocked: boolean;
    accountBlocked: boolean;
    patternDayTrader: boolean;
  } | null;
  abweichungen: Array<{
    symbol: string;
    eigeneMenge: number;
    brokerMenge: number;
    differenz: number;
  }>;
  meldung: string;
  fehler?: string;
}

/**
 * Zustand der Broker-Anbindung prüfen, ohne zu handeln.
 *
 * Bewusst ein reiner Lese-Aufruf: Wer die Anbindung erst beim ersten Trade
 * testet, testet sie mit Geld.
 */
export async function callBrokerStatus(): Promise<BrokerStatusResult> {
  const r = await httpsCallable(fns(), 'brokerStatus')({});
  return r.data as BrokerStatusResult;
}

export interface ConnectResult {
  ok: true;
  maskiert: string;
  /** Papier- oder Echtgeldkonto — bestimmt, wie die Karte es anzeigt. */
  art: 'paper' | 'live';
  /** Liegt das Geheimnis verschlüsselt? Bei Echtgeld immer `true`. */
  verschluesselt: boolean;
  kontoStatus: string;
  cash: number;
  equity: number;
  meldung: string;
}

/**
 * Eigenes Alpaca-PAPIERKONTO verbinden.
 *
 * Die Schlüssel gehen einmal zum Server und kommen nie zurück — auch nicht
 * an den, der sie gerade gesetzt hat. Was zurückkommt, ist der Kontostatus
 * und eine maskierte Kennung. Echtgeld-Schlüssel (AK…) weist der Server ab.
 */
export async function callConnectBroker(
  apiKey: string,
  secretKey: string,
): Promise<ConnectResult> {
  const r = await httpsCallable(fns(), 'connectBroker')({ apiKey, secretKey });
  return r.data as ConnectResult;
}

export interface LiveModeStatus {
  reife: {
    bereit: boolean;
    erfuellt: number;
    gesamt: number;
    fazit: string;
    kriterien: { name: string; erfuellt: boolean; ist: string; soll: string }[];
  };
  brokerArt: 'paper' | 'live' | null;
  serverFreigabe: boolean;
}

export interface LiveModeErgebnis {
  ok: true;
  modus: 'paper' | 'live';
  meldung: string;
  status?: LiveModeStatus;
}

/**
 * Echtgeld-Schalter (M14) — abfragen oder umlegen.
 *
 * Der Server entscheidet, nicht der Client: Reife, verbundene Kontoart und
 * die Frische der Anmeldung werden dort geprüft. Die Oberfläche zeigt nur,
 * was zurückkommt — sonst gäbe es zwei Fassungen derselben Regel, und die
 * im Browser wäre die, die zuerst veraltet.
 */
export async function callLiveMode(
  arg: { action: 'status' } | { live: boolean; bestaetigung?: string },
): Promise<LiveModeErgebnis> {
  const r = await httpsCallable(fns(), 'setLiveMode')(arg);
  return r.data as LiveModeErgebnis;
}

export interface AdoptResult {
  ok: true;
  positionen: number;
  geloescht: number;
  trades: number;
  cash: number;
  meldung: string;
}

/**
 * Depot vom Broker ins Buch übernehmen (Vorfall 05.08.).
 *
 * Liest Bestand, Einstände, Barbestand und die eigene Order-Historie vom
 * Broker und schreibt das Buch darauf um — kauft und verkauft NICHTS. Der
 * Weg zurück zur einen Wahrheit, wenn Buch und Depot auseinandergelaufen
 * sind (z. B. nach „Neu anfangen" mit verbundenem Broker).
 */
export async function callAdoptBroker(): Promise<AdoptResult> {
  const r = await httpsCallable(fns(), 'adoptBroker')({});
  return r.data as AdoptResult;
}

/** Verbindung lösen — der Server löscht das Schlüsselpaar und storniert auf
 *  PAPIERkonten die eigenen offenen Orders (Schutz-Stops eingeschlossen).
 *  Genau einer der drei Zustände: `orders` (Sweep lief, Befund) ·
 *  `liveOrdersBleiben` (Echtgeld: bewusst nichts storniert) ·
 *  `sweepUnmoeglich` (Verbindung nicht mehr lesbar — Waisen bleiben). */
export interface DisconnectResult {
  ok: true;
  geloescht: boolean;
  orders?: {
    storniert: number;
    gefuellt: number;
    fehler: number;
    listeFehlgeschlagen: boolean;
    moeglicherweiseUnvollstaendig: boolean;
  };
  liveOrdersBleiben?: true;
  sweepUnmoeglich?: true;
}

export async function callDisconnectBroker(): Promise<DisconnectResult> {
  const r = await httpsCallable(fns(), 'connectBroker')({ action: 'disconnect' });
  return r.data as DisconnectResult;
}

/** Strategie serverseitig validieren + speichern (flaches Schema). */
export async function saveStrategy(strategy: Strategy): Promise<void> {
  await httpsCallable(fns(), 'saveStrategy')({ strategy });
}

/**
 * Kennzahlen-Cache (Task 19): Das Steckbrief-Kärtchen läuft synchron beim
 * Hover und darf NICHTS laden. Es liest, was Markt-Listener und -Übersicht
 * ohnehin schon hereingeholt haben — null zusätzliche Lesevorgänge.
 */
const kennzahlenCache = new Map<string, Partial<import('@autotrd/shared').Kennzahlen>>();
function merkeKennzahlen(symbol: string, d: MarketDocData | null | undefined): void {
  if (d?.kennzahlen && typeof d.kennzahlen === 'object') kennzahlenCache.set(symbol, d.kennzahlen);
}
export function kennzahlenAusCache(symbol: string): Partial<import('@autotrd/shared').Kennzahlen> | null {
  return kennzahlenCache.get(symbol) ?? null;
}

export function watchMarketDoc(
  symbol: string,
  cb: (data: MarketDocData | null) => void,
): Unsubscribe {
  return muxWatch(
    `marketDoc:${symbol}`,
    (emit) =>
      onSnapshot(doc(db(), 'market', symbol), (snap) => emit(snap.exists() ? snap.data() : null)),
    (p) => {
      merkeKennzahlen(symbol, p as MarketDocData | null);
      cb(p as MarketDocData | null);
    },
  );
}

export function watchBars(symbol: string, cb: (bars: ChartBar[]) => void): Unsubscribe {
  return muxWatch(
    `bars:${symbol}`,
    (emit) => {
      const q = query(collection(db(), 'market', symbol, 'bars'), orderBy(documentId()));
      return onSnapshot(q, (snap) =>
        emit(snap.docs.map((d) => ({ date: d.id, ...(d.data() as Omit<ChartBar, 'date'>) }))),
      );
    },
    (p) => cb(p as ChartBar[]),
  );
}

// Achtung: Firestore unterstützt KEINE absteigenden Key-Scans
// (orderBy(documentId(), 'desc')) — deshalb sortieren beide Queries über
// echte Felder (`at` bzw. `date`), die der Scan mitschreibt.
export function watchLatestSignal(
  symbol: string,
  cb: (sig: SignalRow | null) => void,
): Unsubscribe {
  return muxWatch(
    `signal:${symbol}`,
    (emit) => {
      const q = query(
        collection(db(), 'market', symbol, 'signals'),
        orderBy('at', 'desc'),
        limit(1),
      );
      return onSnapshot(q, (snap) => emit(snap.empty ? null : snap.docs[0]!.data()));
    },
    (p) => cb(p as SignalRow | null),
  );
}

export function watchLatestIndicators(
  symbol: string,
  cb: (row: IndicatorRow | null) => void,
): Unsubscribe {
  return muxWatch(
    `indicators:${symbol}`,
    (emit) => {
      const q = query(
        collection(db(), 'market', symbol, 'indicators'),
        orderBy('date', 'desc'),
        limit(1),
      );
      return onSnapshot(q, (snap) => emit(snap.empty ? null : snap.docs[0]!.data()));
    },
    (p) => cb(p as IndicatorRow | null),
  );
}

/** Optionale UI-Elemente (Options-Modal ⚙, settings.ui) — synct über Geräte. */
export interface UiPrefs {
  /** Prognose-Pfeil ✏ — Opt-in (Feedback 25.07.): default AUS, gilt auch für den Scan-Vote. */
  predArrow?: boolean;
  /** Vergleichs-Overlay-Eingabe im Chart (default an). */
  cmpOverlay?: boolean;
  /** Multi-Chart-Raster-Umschalter 1/2/4 (default an). */
  chartGrid?: boolean;
  /** Indikator-Extras: VWAP-Chip + RSI/MACD-Unterpanels (default an). */
  subPanels?: boolean;
  /** Marktgruppen-Filter (Taschenmesser Teil 2): Klassen-Key → sichtbar?
   *  Fehlender Eintrag = sichtbar (Opt-out-Filter, default alles an). */
  marketGroups?: Record<string, boolean>;
  /** Onboarding-Tour (MU2) gesehen? Auch Abbrechen zählt — der ?-Knopf im
   *  Header holt sie jederzeit zurück, aufgedrängt wird sie nur einmal. */
  tourGesehen?: boolean;
  /** Sidebar-Akkordeon (Owner 21.08.): Aufklappen schließt die Nachbar-
   *  Karten der Spalte. Fehlend = AN (heutiges Verhalten), false = aus. */
  akkordeon?: boolean;
}

export function watchUserDoc(
  uid: string,
  cb: (data: {
    strategy: Strategy | null;
    wallet: Wallet | null;
    /** Nutzer-Hotkeys (M9, settings.hotkeys) — z. B. { palette, buy, sell }. */
    hotkeys: Record<string, string> | null;
    ui: UiPrefs | null;
    /** Auto-Tuner-Schalter (MT5). Fehlt das Feld, ist der Tuner AN. */
    autoTune: boolean;
    /**
     * Zugangsstufe (Owner 26.07.): 'pending' = angelegt, wartet auf
     * Freischaltung — der Scan überspringt das Konto STILL. Genau deshalb
     * muss die Oberfläche es zeigen (Fund 01.08.: „Engine fängt bei neuem
     * Konto nicht an zu handeln" — sie lief, das Konto war nur nicht frei).
     * Fehlendes Feld = Bestandskonto = freigeschaltet.
     */
    accessLevel: AccessLevel;
    /** Kontotyp (Owner 02.08.): Admins sehen die Freischaltungs-Karte.
     *  Das Feld setzt NUR die Konsole bzw. das adminUsers-Callable —
     *  Client-Updates auf dem User-Doc erlauben die Rules nur für `settings`. */
    admin: boolean;
    /**
     * Zustand der Tages-Notbremse (M12) — `null`, solange sie nicht
     * ausgelöst ist. Gehört an dieselbe Stelle wie die Strategie, weil die
     * Oberfläche beides gemeinsam zeigt: die Grenze und ob sie greift.
     */
    breaker: { am: string; grund: string; verlustPct: number | null } | null;
    /**
     * Letzter automatischer Abgleich Buch ↔ Broker-Depot (M13) — `null`,
     * solange kein Broker verbunden ist oder noch kein Scan gelaufen ist.
     *
     * Die Anzeige ist der eigentliche Zweck der Verbindung, nicht Beiwerk:
     * Wer sein Konto verbindet, will sehen, ob die Order dort ankommt.
     * Ohne diese Zeile sieht ein sauberer Abgleich exakt aus wie gar keiner.
     */
    abgleich: {
      at: string;
      status: string;
      anzahl: number;
      /** Im Buch, aber nicht beim Broker — das ist die gefährliche Richtung. */
      fehlbestand: number;
      /** Nur beim Broker — Fremdbestand, sperrt nicht. */
      fremdbestand: number;
      verglichen: number;
      brokerPositionen: number;
      fehler: string;
      /** Die abweichenden Symbole mit Mengen (Drift-Paket 08.10.) — bis zu 10. */
      abweichungen: Array<{ symbol: string; eigeneMenge: number; brokerMenge: number; differenz: number }>;
    } | null;
    /**
     * Ein Admin hat für dieses Konto eine Depot-Übernahme VORGEMERKT
     * (22.08.) — `null`, wenn keine offen ist.
     *
     * Bewusst nur eine Vormerkung: Der Admin darf ein fremdes Buch nicht
     * selbst überschreiben. Käme die Abweichung aus einem Broker-Aussetzer,
     * zerstörte die „Heilung" korrekte Daten. Der Konto-Inhaber entscheidet
     * — er sieht hier, dass jemand eine Abweichung gemessen hat, und löst
     * die Übernahme selbst aus. Nach einer erfolgreichen Übernahme fällt
     * der Vermerk weg.
     */
    uebernahmeVorgemerkt: { at: string; fehlbestand: number; grund: string } | null;
  }) => void,
): Unsubscribe {
  return onSnapshot(doc(db(), 'users', uid), (snap) => {
    cb({
      /* Über die GETEILTE Normalisierung, nicht nachgebaut (24.08.): Die
       * Kopie hier hätte den neuen Zustand `archiviert` still zu `approved`
       * gemacht — ein dort fehlender Wert wird freigeschaltet. „EINE Wahrheit
       * für Scan, Callables und UI" gilt auch für diese Zeile. */
      accessLevel: accessLevelOf(snap.data()),
      admin: snap.get('admin') === true,
      strategy: (snap.get('settings.strategy') as Strategy | undefined) ?? null,
      wallet: (snap.get('wallet') as Wallet | undefined) ?? null,
      hotkeys: (snap.get('settings.hotkeys') as Record<string, string> | undefined) ?? null,
      ui: (snap.get('settings.ui') as UiPrefs | undefined) ?? null,
      // Dieselbe Default-Regel wie im Scheduler (`!== false`): Wer nie etwas
      // eingestellt hat, bekommt die Selbstverbesserung — abstellen ist eine
      // bewusste Entscheidung, nicht der Zufall eines fehlenden Feldes.
      autoTune: snap.get('settings.autoTune') !== false,
      breaker:
        typeof snap.get('risk.breakerAusgeloestAm') === 'string'
          ? {
              am: snap.get('risk.breakerAusgeloestAm') as string,
              grund: (snap.get('risk.breakerGrund') as string | undefined) ?? '',
              verlustPct: (snap.get('risk.breakerVerlustPct') as number | null | undefined) ?? null,
            }
          : null,
      abgleich: leseAbgleich(snap.get('risk.abgleich')),
      uebernahmeVorgemerkt: leseVormerkung(snap.get('risk.uebernahmeVorgemerkt')),
    });
  });
}

/**
 * `risk.uebernahmeVorgemerkt` in eine Form bringen, auf die sich die
 * Anzeige verlassen kann — oder `null`, wenn nichts offen ist.
 *
 * Streng geprüft, weil an diesem Feld eine Aufforderung hängt, die das
 * eigene Buch überschreibt: Ein halb geschriebener Vermerk darf keinen
 * Hinweis erzeugen, den niemand gesetzt hat.
 */
function leseVormerkung(
  roh: unknown,
): { at: string; fehlbestand: number; grund: string } | null {
  if (typeof roh !== 'object' || roh === null) return null;
  const v = roh as { at?: unknown; fehlbestand?: unknown; grund?: unknown };
  if (typeof v.at !== 'string' || v.at.length === 0) return null;
  return {
    at: v.at,
    fehlbestand:
      typeof v.fehlbestand === 'number' && Number.isFinite(v.fehlbestand) ? v.fehlbestand : 0,
    grund: typeof v.grund === 'string' ? v.grund : '',
  };
}

/** `risk.abgleich` in eine Form bringen, auf die sich die Anzeige verlassen kann. */
/** Ein Zustandswechsel im Broker-Verlaufsprotokoll (Owner-Meldung 05.08.). */
export interface AbgleichVerlaufEintrag {
  at: string;
  von: string | null;
  nach: string;
  fehlbestand: number;
  fremdbestand: number;
  fehler: string;
}

function leseAbgleich(roh: unknown): {
  at: string;
  status: string;
  anzahl: number;
  fehlbestand: number;
  fremdbestand: number;
  verglichen: number;
  brokerPositionen: number;
  fehler: string;
  verlauf: AbgleichVerlaufEintrag[];
  abweichungen: Array<{ symbol: string; eigeneMenge: number; brokerMenge: number; differenz: number }>;
} | null {
  if (!roh || typeof roh !== 'object') return null;
  const r = roh as Record<string, unknown>;
  if (typeof r['at'] !== 'string') return null;
  const zahl = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const verlauf: AbgleichVerlaufEintrag[] = Array.isArray(r['verlauf'])
    ? (r['verlauf'] as unknown[]).flatMap((e) => {
        if (!e || typeof e !== 'object') return [];
        const v = e as Record<string, unknown>;
        if (typeof v['at'] !== 'string' || typeof v['nach'] !== 'string') return [];
        return [{
          at: v['at'],
          von: typeof v['von'] === 'string' ? v['von'] : null,
          nach: v['nach'],
          fehlbestand: zahl(v['fehlbestand']),
          fremdbestand: zahl(v['fremdbestand']),
          fehler: typeof v['fehler'] === 'string' ? v['fehler'] : '',
        }];
      })
    : [];
  return {
    at: r['at'],
    status: typeof r['status'] === 'string' ? r['status'] : 'unbekannt',
    anzahl: zahl(r['anzahl']),
    fehlbestand: zahl(r['fehlbestand']),
    fremdbestand: zahl(r['fremdbestand']),
    verglichen: zahl(r['verglichen']),
    brokerPositionen: zahl(r['brokerPositionen']),
    fehler: typeof r['fehler'] === 'string' ? r['fehler'] : '',
    verlauf,
    abweichungen: Array.isArray(r['abweichungen'])
      ? (r['abweichungen'] as unknown[]).flatMap((e) => {
          if (!e || typeof e !== 'object') return [];
          const a = e as Record<string, unknown>;
          if (typeof a['symbol'] !== 'string') return [];
          return [{ symbol: a['symbol'], eigeneMenge: zahl(a['eigeneMenge']), brokerMenge: zahl(a['brokerMenge']), differenz: zahl(a['differenz']) }];
        })
      : [],
  };
}

/** UI-Präferenzen speichern — Rules erlauben Owner-Updates nur aufs settings-Feld. */
export async function saveUiPrefs(uid: string, ui: UiPrefs): Promise<void> {
  await updateDoc(doc(db(), 'users', uid), { 'settings.ui': ui });
}

/** Auto-Tuner an-/abschalten (MT5) — dasselbe Feld, das `tuneAll` prüft. */
export async function saveAutoTune(uid: string, on: boolean): Promise<void> {
  await updateDoc(doc(db(), 'users', uid), { 'settings.autoTune': on });
}

export function watchPositions(uid: string, cb: (positions: Position[]) => void): Unsubscribe {
  return onSnapshot(collection(db(), 'users', uid, 'positions'), (snap) => {
    cb(snap.docs.map((d) => d.data() as Position));
  });
}

export interface TradeRow {
  /** Doc-ID — zugleich die ID des Journal-Docs (broker.ts: „Doc-ID = Trade-ID"). */
  id?: string;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  executedAt: string;
  source: 'engine' | 'manual';
  pnl?: number;
  riskExit?: string;
  /**
   * Richtung des Geschäfts (Owner 21:3x: „Shorts und Longs besser
   * markieren"). `side` allein ist zweideutig — ein Leerverkauf ist ein
   * SELL, sein Eindecken ein BUY. Der Broker schreibt beide Marken seit
   * dem Short-Umbau mit: `short` am Leerverkauf, `cover` am Eindecken
   * (functions/src/core/broker.ts). Fehlen beide, ist es ein Long.
   */
  short?: boolean;
  cover?: boolean;
  /* Fakten, die der Broker beim Buchen mitschreibt — fürs Detail-Blatt
   * „Warum gekauft / verkauft" (Task 21). Alle optional: Altbestand und
   * nachgebuchte Trades tragen sie nicht. */
  bucket?: string;
  quelle?: string;
  entryPrice?: number;
  acquiredAt?: string;
  holdingDays?: number;
  peakPrice?: number;
  fee?: number;
  nachkauf?: boolean;
  teilSchluss?: boolean;
  sync?: boolean;
}

/** Seitengröße der Historie (Owner-Wunsch 28.07.: „über Pagination nachladen
 *  damit nicht immer alle direkt geladen werden"). */
export const TRADE_PAGE = 50;

/**
 * Der LIVE-KOPF der Handelshistorie: die neuesten `pageSize` Trades.
 *
 * Bewusst gedeckelt und bewusst NICHT die ganze Historie: Ein `onSnapshot`
 * ohne Limit hielte jede Zeile dauerhaft im Speicher und im Abrechnungs-
 * zähler — bei einem System, das alle fünf Minuten handeln soll, wächst das
 * unbegrenzt. Ältere Seiten kommen über `loadMoreTrades` als EINMALIGE
 * Abfrage dazu, ohne Listener.
 *
 * Sortiert wird über `executedAt` (ISO-String): lexikografisch identisch mit
 * chronologisch, einfeldrig — also ohne zusammengesetzten Index, und
 * derselbe Schlüssel, den die Seiten-Abfrage als Cursor benutzt. Über zwei
 * verschiedene Felder zu sortieren (`at` live, `executedAt` paginiert) wäre
 * die klassische Quelle für doppelte oder übersprungene Zeilen an der Naht.
 */
export function watchTrades(
  uid: string,
  cb: (trades: TradeRow[], cursor: TradeCursor | null) => void,
  pageSize = TRADE_PAGE,
): Unsubscribe {
  const q = query(
    collection(db(), 'users', uid, 'trades'),
    orderBy('executedAt', 'desc'),
    limit(pageSize),
  );
  return onSnapshot(q, (snap) => {
    cb(snap.docs.map((d) => ({ ...(d.data() as TradeRow), id: d.id })), snap.docs[snap.docs.length - 1] ?? null);
  });
}

/**
 * Seiten-Cursor der Handelshistorie: das LETZTE Dokument der geladenen Seite,
 * nicht dessen Zeitstempel.
 *
 * Warum das wichtig ist (Owner-Fund 04.08.: „warum kann man nicht mehr weitere
 * laden?"): Ein Zeitstempel-Cursor mit `startAfter(executedAt)` springt über
 * ALLE Zeilen mit exakt diesem Wert hinweg. Der Momentum-Sockel schreibt aber
 * bis zu 38 Orders in einem Rutsch — landen davon zwei in derselben
 * Millisekunde und fällt die Seitengrenze genau dazwischen, verschwinden
 * Zeilen lautlos, und im Extremfall besteht die nächste Seite nur aus schon
 * bekannten Zeilen: Der Knopf reagiert, es passiert nur nichts Sichtbares.
 * Ein Dokument-Cursor ist in Firestore eindeutig und kennt das Problem nicht.
 */
export type TradeCursor = QueryDocumentSnapshot;

export interface TradePage {
  rows: TradeRow[];
  /** Letztes Dokument dieser Seite — Cursor für die nächste. */
  cursor: TradeCursor | null;
  /** Keine weiteren Zeilen mehr (Seite kam unvollständig zurück). */
  done: boolean;
}

/**
 * Eine ÄLTERE Seite nachladen (einmalige Abfrage, kein Listener).
 *
 * `done` wird aus einer unvollständigen Seite abgeleitet, nicht aus einer
 * zusätzlichen Zählabfrage: Kommen weniger als `pageSize` Zeilen zurück, gibt
 * es keine älteren mehr. Das spart eine Abfrage pro Klick — und `count()`
 * über eine wachsende Historie zu rechnen, nur um einen Knopf auszugrauen,
 * wäre genau die Sorte Kosten, die niemand bemerkt.
 */
export async function loadMoreTrades(
  uid: string,
  after: TradeCursor,
  pageSize = TRADE_PAGE,
): Promise<TradePage> {
  const q = query(
    collection(db(), 'users', uid, 'trades'),
    orderBy('executedAt', 'desc'),
    startAfter(after),
    limit(pageSize),
  );
  const snap = await getDocs(q);
  return {
    rows: snap.docs.map((d) => ({ ...(d.data() as TradeRow), id: d.id })),
    cursor: snap.docs[snap.docs.length - 1] ?? null,
    done: snap.docs.length < pageSize,
  };
}

/* ── Portfolio-Kennzahlen (M12): schreibt NUR der tägliche snapshotEquity-
   Scheduler — das Dashboard liest genau ein Stats-Doc + die Equity-Serie. ── */

export interface PortfolioStatsDoc {
  equityDays: number;
  sharpe30: number | null;
  sharpe90: number | null;
  hwm: number | null;
  maxDDPct: number | null;
  currentDDPct: number | null;
  trades: number;
  wins: number;
  winRatePct: number | null;
  profitFactor: number | null;
  expectancy: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  bySymbol: Record<string, { pnl: number; n: number }>;
  byClass: Record<string, { pnl: number; n: number }>;
  /** Je Klasse und Einstiegsweg (Task 17), ungekürzt — nur das eigene Konto. */
  byClassQuelle?: Record<string, Record<string, { pnl: number; n: number; fees?: number; notional?: number; kantePct?: number | null }>>;
  /** Wie `byClassQuelle`, nur über die letzten 7 Tage (Task 18). */
  byClassQuelle7t?: Record<string, Record<string, { pnl: number; n: number; fees?: number; notional?: number; kantePct?: number | null }>>;
  /**
   * Ausstiegsgründe (MT1): stop_loss · take_profit · trailing_stop · signal.
   * Steht fast alles unter `signal`, sind Stop und Take reine Dekoration —
   * dann entscheidet nicht die Risikosteuerung, sondern eine gekippte
   * Indikator-Stimme über das Ergebnis.
   */
  exits?: Record<string, { n: number; pnl: number; wins: number }>;
  /** Kostenprofil (MT1) — hat die Strategie Luft über der Reibung? */
  costs?: {
    n: number;
    fees: number;
    grossPnl: number;
    feeSharePct: number | null;
    avgWinGrossPct: number | null;
    avgLossGrossPct: number | null;
    roundTripPct: number | null;
    edgeOverCost: number | null;
  };
  /**
   * Ausführungs-Reibung je Klasse (Task #144): gemessene Basispunkte
   * zwischen Entscheidungskurs und echtem Broker-Fill, getrennt nach
   * Einstieg und Ausstieg. Fehlt bei Konten ohne gebuchte Broker-Fills.
   */
  reibung?: Record<string, ReibungJeKlasse>;
  /** Über wie viele Buchungen die Kennzahlen laufen; `voll` heißt: Ältere fehlen. */
  fenster?: { buchungen: number; voll: boolean };
  /**
   * Investitionsquote (Owner 20.08.: „Geld arbeiten lassen") — Anteile der
   * Equity in Prozent: investiert gesamt, davon Sockel und aktiver Teil,
   * Rest Bargeld. `null`/fehlend, solange der Tageslauf das Feld noch nie
   * geschrieben hat.
   */
  kapital?: {
    investiertPct: number;
    sockelPct: number;
    aktivPct: number;
    cashPct: number;
  } | null;
  /**
   * Empfehlung je Anlageklasse (MG2) — fertig gerechnet vom Tageslauf.
   *
   * Die Oberfläche zeigt sie nur an; die Logik steht in `classAdvisor.ts`
   * und läuft serverseitig. Zwei Implementierungen derselben Regel wären
   * zwei Wahrheiten, sobald eine davon nachzieht.
   */
  classAdvice?: {
    raete: Array<{
      klasse: string;
      n: number;
      kantePct: number | null;
      gewicht: number;
      empfehlung: string;
      vorschlag: number;
      grund: string;
      /**
       * Woher der Beleg stammt (MG5) — optional, weil Dokumente aus der Zeit
       * vor dem 09.08. das Feld nicht tragen. Fehlt es, war es zwangsläufig
       * ein eigener Beleg: Damals gab es keine andere Quelle.
       */
      quelle?: 'eigen' | 'global' | 'schatten' | 'keine';
    }>;
    aenderungen: number;
    fazit: string;
    autoTune: boolean;
    bewegt?: Array<{ klasse: string; von: number; nach: number; grund: string }>;
    at: string;
  };
  updatedAt: string;
}

export function watchPortfolioStats(
  uid: string,
  cb: (stats: PortfolioStatsDoc | null) => void,
): Unsubscribe {
  return onSnapshot(doc(db(), 'users', uid, 'stats', 'main'), (snap) =>
    cb(snap.exists() ? (snap.data() as PortfolioStatsDoc) : null),
  );
}

export interface EquitySeriesPoint {
  date: string;
  equity: number;
  /**
   * Schlusskurs des Vergleichsindex an diesem Tag (Owner 18.08.).
   *
   * Der ROHE Kurs, nicht die fertige Vergleichslinie — die entsteht erst
   * durch `benchmarkKurve()`, weil sie von der Basis abhängt und die Basis
   * bei jedem Depot-Schnitt wandert. Fehlend = an dem Tag nicht erhoben.
   */
  benchClose?: number | null;
}

export function watchEquitySeries(
  uid: string,
  cb: (points: EquitySeriesPoint[]) => void,
): Unsubscribe {
  const q = query(
    collection(db(), 'users', uid, 'equity'),
    orderBy('date', 'desc'),
    limit(120),
  );
  return onSnapshot(q, (snap) => {
    cb(
      snap.docs
        .map((d) => ({
          date: d.get('date') as string,
          equity: d.get('equity') as number,
          benchClose: (d.get('benchClose') as number | undefined) ?? null,
        }))
        .reverse(),
    );
  });
}

/**
 * Eintrag im Änderungs-Journal des Auto-Tuners (MT5).
 *
 * Es steht bewusst JEDE Prüfung drin, auch die abgelehnten: Ein Journal, das
 * nur Erfolge zeigt, verschweigt das Interessante — wie viele Ideen
 * ausprobiert und verworfen wurden, und woran es lag.
 */
export interface TuneLogRow {
  at: string;
  variantId: string;
  /** Klartext: „Mindest-Haltedauer 60 → 120". */
  change: string;
  reason: string;
  promoted: boolean;
  p: number | null;
  edge: number;
  nCandidate: number;
  nIncumbent: number;
}

export function watchTuneLog(uid: string, cb: (rows: TuneLogRow[]) => void): Unsubscribe {
  const q = query(collection(db(), 'users', uid, 'tuneLog'), orderBy('at', 'desc'), limit(24));
  return onSnapshot(q, (snap) => cb(snap.docs.map((d) => d.data() as TuneLogRow)));
}

/**
 * Tages-Stand des Momentum-Rankings (meta/momentum).
 *
 * Öffentlich lesbar wie alle meta-Dokumente: Das Ranking ist keine
 * Nutzerdatei, sondern eine Eigenschaft des Marktes — und es kostet keinen
 * zusätzlichen Read, wenn alle dieselbe Zeile lesen.
 */
export interface MomentumDoc {
  at: string;
  date: string;
  /** Bewertbare Symbole (mit genug Historie) von `universum` insgesamt. */
  ranked: number;
  universum: number;
  /** Marktfilter: steht der Leitindex über seiner 200-Tage-Linie? */
  marktOffen: boolean;
  top: Array<{ symbol: string; score: number }>;
  ziel: string[];
  gehalten: string[];
  equity: number;
  trades: number;
  rebalanced: boolean;
  fehlendeHistorie: number;
  /** Start des Schattendepots (Task 36: nach einem Neustart ≠ 28.07.). */
  seit?: string;
}

export function watchMomentum(cb: (doc: MomentumDoc | null) => void): Unsubscribe {
  return onSnapshot(doc(db(), 'meta', 'momentum'), (snap) =>
    cb(snap.exists() ? (snap.data() as MomentumDoc) : null),
  );
}

/**
 * Kurzfrist-Umkehr (Task 34): öffentlicher Stand der drei Tagesläufe
 * (meta/umkehr — Anzahlen und Marktsignale, keine Kontodaten).
 */
export function watchUmkehr(cb: (doc: UmkehrStatus | null) => void): Unsubscribe {
  return onSnapshot(doc(db(), 'meta', 'umkehr'), (snap) =>
    cb(snap.exists() ? (snap.data() as UmkehrStatus) : null),
  );
}

/** Der Tagesplan des eigenen Kontos (users/{uid}/meta/umkehrPlan, nur Eigentümer). */
export function watchUmkehrPlan(uid: string, cb: (doc: UmkehrKontoPlan | null) => void): Unsubscribe {
  return onSnapshot(
    doc(db(), 'users', uid, 'meta', 'umkehrPlan'),
    (snap) => cb(snap.exists() ? (snap.data() as UmkehrKontoPlan) : null),
    // Vor dem Regel-Deploy (Frontend und Regeln deployen getrennt) ist das
    // Doc nicht lesbar; der Listener endet dann bis zum Neuladen. Sichtbar
    // machen statt still „kein Plan" (Red-Team 22.10.).
    (err) => {
      console.warn('umkehrPlan nicht lesbar', err);
      cb(null);
    },
  );
}

/**
 * Der Betriebszustand der Engine, wie ihn der Scan hinterlässt (meta/health).
 *
 * Warum das ins Dashboard gehört (Owner 04.08.: „das ist sehr langweilig
 * anzuschauen"): Seit dem 04.08. entscheiden fünf Mechaniken mit, ob ein
 * Trade zustande kommt — Regime-Ampel, Trade-Filter, News-Veto,
 * Kostenschwelle und Hebel-Ampel. Alle arbeiten unsichtbar. Ein Nutzer sieht
 * bisher nur, DASS nichts passiert, und das sieht bei einer scharfen Regel
 * genauso aus wie bei einem toten System. Diese Zahlen machen aus „es tut
 * sich nichts" ein „6 Leerverkäufe abgelehnt, weil der Markt steigt".
 */
export interface HealthDoc {
  lastScanAt?: string;
  /** Jeder Lauf stempelt das — auch der Skip-Pfad. Herzschlag des Wächters. */
  lastRunAt?: string;
  lastRunSkipped?: string | null;
  symbolsOk?: number;
  symbolsFailed?: number;
  /** Urteil des wachhund-Schedulers (Audit 13.08., K-4a). */
  alarm?: { aktiv?: boolean; grund?: string; text?: string; seit?: string; at?: string };
  /** Ausgebliebene Tagesläufe bzw. Abgleich Buch gegen Broker (wachhund, 02.01.2027). */
  laeufe?: { aktiv?: boolean; text?: string; seit?: string };
  abgleich?: { aktiv?: boolean; text?: string; seit?: string };
  trades?: number;
  entryGate?: Record<string, number>;
  /** Task 19 Teil 2c: Tagesaggregat der Fundamental-Messung (Prüfungen, kein Tor). */
  fundamentalSchatten?: {
    tag?: string;
    scans?: number;
    at?: string;
    usAktien?: number;
    mitProfil?: number;
    gewinnterminMessbar?: number;
    mitVolumen?: number;
    gewinnterminNah?: number;
    illiquide?: number;
    kleinstwert?: number;
  };
  /**
   * Richtungs-Verteilung der Signale des letzten Scans (04.08.).
   *
   * Beantwortet die Frage, die die Blockade-Zähler offenlassen: Ein Scan ohne
   * Trades kann ein ruhiger Markt sein (viel `hold`) oder einer, in dem die
   * Engine gegen den Trend wollte und gestoppt wurde (viel `sell` bei Regime
   * `trend`). Beides sieht sonst gleich aus.
   */
  signalDirs?: { buy?: number; sell?: number; hold?: number };
  /**
   * Wie oft die Konfluenz um GENAU EINE Stimme verfehlt wurde (17.08.) und
   * wie oft die Trend-Solo-Regel daraufhin ein Signal erzeugt hat.
   *
   * Der Scan schreibt beides längst; sichtbar war es nie. Zusammen
   * beantworten sie die Kapital-Frage vom 21.08. („nur 1–2 Positionen"):
   * Sinkt `knappVerfehlt` und steigt `trendSolo.erzeugt`, wirkt die Regel;
   * bleibt `knappVerfehlt` hoch, während die Ampel selten auf `trend` steht,
   * ist die Konfluenz-Schwelle die Bremse — und nicht der Positions-Deckel.
   */
  knappVerfehlt?: number;
  trendSolo?: { erzeugt?: number; ampel?: string };
  /**
   * Rückstand der Fill-Nachbuchung (Owner-Fund 21.08.: „5 Trades waren
   * nicht registriert").
   *
   * `steckt > 0` heisst: Fills liegen real beim Broker, im Buch fehlen sie,
   * und die Heilung hat sie aufgegeben — hier hilft nur die Depot-Übernahme.
   * Genau diese Zahl gab es vorher nirgends; deshalb sah ein Rückstand, der
   * seit Tagen stand, exakt so aus wie „nichts zu tun". `null` bedeutet
   * „nicht gemessen" (Trade-Block lief nicht) und ist nicht dasselbe wie 0.
   */
  /** KI-Kaskade Stufe 2b: Wirkung der KI-Urteile im letzten Lauf (nur
   *  Zähler, keine Kosten, kein Konto-Bezug). null, wenn der Trade-Block
   *  nicht lief. */
  ki?: {
    lage?: number;
    budgetErschoepft?: boolean;
    kontenAus?: number;
    einstiege?: number;
    probe?: number;
    lexikon?: number;
    vetoAufgehoben?: number;
    verkauft?: number;
    stops?: number;
    /** Stufe 3: gemessenes Gewicht der KI-Stimme (1 = unverändert, 0,25–1: die Messung dämpft nur, KI_GEWICHT_MAX). */
    gewicht?: number;
  } | null;
  /** KI-Kaskade Stufe 3: Stand der Urteils-Bewertung (Zähler, Gewicht,
   *  wirksame Fälle). null, wenn noch nie bewertet wurde. */
  kiBewertung?: {
    at?: string;
    bewertet?: number;
    offen?: number;
    verfallen?: number;
    gewicht?: number;
    faelleWirksam?: number;
    faelleGesamt?: number;
    /** Stufe 4a: Güte der wirksamen Fälle (Holdout-Arm A), nur Summen. */
    quotePct?: number | null;
    nettoAvgPct?: number | null;
    ueberMarktQuotePct?: number | null;
  } | null;
  /** KI-Kaskade Stufe 3: Untätigkeits-Alarm — Urteile liegen vor, aber über
   *  zwei Handelstage kam keine KI-Aktion zustande (GELB, nichts ist kaputt). */
  kiWirkung?: { aktiv?: boolean; text?: string; seit?: string; at?: string } | null;
  /** Ereigniskanal für Ausführungen (Drift-Paket 2, 08.10.). */
  fillSync?: {
    at?: string;
    konten?: number;
    gebucht?: number;
    fremd?: number;
    fehler?: number;
    uebersprungen?: number;
    ohnePosition?: number;
    zustand?: { aktiv?: boolean; text?: string; seit?: string; at?: string };
  } | null;
  nachbuchung?: {
    gebucht?: number;
    offen?: number;
    steckt?: number;
    /** Nachlauf offener Orders (08.10.). */
    nachlaufGebucht?: number;
    nachlaufOffen?: number;
    konten?: number;
  } | null;
  /**
   * Schatten-Kante je Signal-Variante. `rohPct` ist die Bewegung VOR
   * Gebühren — sie trennt „Signal ist Rauschen" von „Gebühren fressen die
   * Information" und fehlt bei Aggregaten aus der Zeit vor dem 05.08.
   */
  signalSchatten?: Record<
    string,
    {
      n: number;
      kantePct: number | null;
      rohPct?: number | null;
      /**
       * Mittlerer gemessener Horizont in Minuten (17.08.) — die EINHEIT der
       * Kante. Ohne sie ließ sich nicht sehen, dass die Krypto-Kante über
       * fünf Minuten entstand, während live 48 h gehalten werden muss.
       * Fehlend = Aggregat aus der Zeit vor der Messung.
       */
      alterMin?: number | null;
    } | null
  > | null;
  konten?: Record<string, number>;
  regime?: { state?: string; vix?: number | null; realizedVolPct?: number | null; aboveSma200?: boolean | null };
  /** Kante je Regime aus den Steckbriefen (Hebel 2, Messung 08.10.). */
  regimeKante?: Record<string, { n?: number; winRatePct?: number | null }> | null;
  kalender?: { bevorstehend?: string | null; stundenBis?: number | null; turnOfMonth?: boolean; fomcVeraltet?: boolean };
  watched?: string[];
}

export function watchHealth(cb: (doc: HealthDoc | null) => void): Unsubscribe {
  return onSnapshot(doc(db(), 'meta', 'health'), (snap) =>
    cb(snap.exists() ? (snap.data() as HealthDoc) : null),
  );
}

/** Auffällige Positionierungen des letzten Tageslaufs (meta/positioning). */
export interface PositioningDoc {
  at?: string;
  abgedeckt?: number;
  zustaende?: Record<string, number>;
  auffaellig?: Record<string, { state?: string; fundingAnnualPct?: number | null; oiChangePct?: number | null }>;
}

export function watchPositioning(cb: (doc: PositioningDoc | null) => void): Unsubscribe {
  return onSnapshot(doc(db(), 'meta', 'positioning'), (snap) =>
    cb(snap.exists() ? (snap.data() as PositioningDoc) : null),
  );
}

/**
 * Stand EINER Variante der Schatten-Flotte.
 *
 * Ohne diese Zeile zeigte das Journal nur fertige Urteile — und ein Urteil,
 * das „zu wenig Evidenz" lautet, wäre ohne den Fortschritt unlesbar: Man
 * sähe nicht, ob eine Variante gerade erst angefangen hat oder seit Wochen
 * kaum handelt (was selbst schon ein Befund ist).
 */
export interface TuneFleetRow {
  id: string;
  /** Abgeschlossene Schatten-Trades — die Stichprobe des Vergleichs. */
  trades: number;
  /** Summe der Ergebnisse dieser Trades. */
  pnl: number;
  /** Aktuell offene Schatten-Positionen. */
  open: number;
  startedAt: string;
}

interface FleetVariantDoc {
  book?: { positions?: Record<string, unknown> };
  pnls?: number[];
  startedAt?: string;
}

export function watchTuneFleet(uid: string, cb: (rows: TuneFleetRow[]) => void): Unsubscribe {
  return onSnapshot(doc(db(), 'users', uid, 'tuning', 'fleet'), (snap) => {
    const variants = (snap.get('variants') as Record<string, FleetVariantDoc> | undefined) ?? {};
    cb(
      Object.entries(variants)
        .map(([id, v]) => {
          const pnls = v.pnls ?? [];
          return {
            id,
            trades: pnls.length,
            pnl: pnls.reduce((a, b) => a + b, 0),
            open: Object.keys(v.book?.positions ?? {}).length,
            startedAt: v.startedAt ?? '',
          };
        })
        .sort((a, b) => b.trades - a.trades || a.id.localeCompare(b.id)),
    );
  });
}

/**
 * Trade-Journal-Zeile (M12): Die FAKTEN legt der Server bei der Buchung an
 * (Doc-ID = Trade-ID), die Review-Felder ergänzt der User — die Rules lassen
 * ihn ausschließlich `notes/tags/mistakes/review` ändern.
 */
export interface JournalRow {
  id: string;
  at: string;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  source: 'engine' | 'manual';
  assetClass?: string;
  art: 'entry' | 'exit';
  pnl?: number;
  riskExit?: string;
  bucket?: string;
  nachkauf?: boolean;
  /** Eingefrorene Momentaufnahme des Signals — warum die Engine gehandelt hat. */
  signalContext?: {
    typ?: string;
    votes?: Record<string, string>;
    konfluenz?: number;
    minKonfluenz?: number;
    forecast?: { dir?: string; weight?: number };
    regime?: string;
    /** KI-Kaskade Stufe 2b: mitstimmendes Urteil bzw. Grund eines `ki_news`-Ausstiegs. */
    ki?: { newsId?: string; richtung?: string; gewicht?: number; staerke?: number; eingepreist?: string | null; probe?: boolean };
    /** Lexikon-Rückfall bei erschöpftem KI-Budget. */
    lexikon?: { dir?: string; weight?: number; probe?: boolean };
  };
  /* Review-Felder des Users. */
  review?: string;
  notes?: string;
  tags?: string[];
  mistakes?: string[];
}

export function watchJournal(uid: string, cb: (rows: JournalRow[]) => void): Unsubscribe {
  const q = query(collection(db(), 'users', uid, 'journal'), orderBy('at', 'desc'), limit(12));
  return onSnapshot(q, (snap) =>
    cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<JournalRow, 'id'>) }))),
  );
}

/**
 * Das Journal-Doc zum exakten Ausführungszeitpunkt (Maschinen-Video):
 * Die geladene Trade-Historie trägt keine Doc-IDs, aber `at` ist der
 * ISO-Stempel des Trades — eine Gleichheits-Query findet das eingefrorene
 * Doc ohne Composite-Index.
 */
export async function ladeJournalZuZeit(uid: string, at: string): Promise<JournalRow | null> {
  const q = query(collection(db(), 'users', uid, 'journal'), where('at', '==', at), limit(1));
  const snap = await getDocs(q);
  const d = snap.docs[0];
  return d ? ({ id: d.id, ...(d.data() as Omit<JournalRow, 'id'>) } as JournalRow) : null;
}

/** Das Journal-Doc eines Trades über seine ID (Doc-ID = Trade-ID). */
export async function ladeJournal(uid: string, id: string): Promise<JournalRow | null> {
  const snap = await getDoc(doc(db(), 'users', uid, 'journal', id));
  return snap.exists() ? ({ id: snap.id, ...(snap.data() as Omit<JournalRow, 'id'>) } as JournalRow) : null;
}

/**
 * Review speichern — bewusst NUR die vier Felder, die die Rules erlauben.
 * Ein versehentlich mitgeschicktes Fakten-Feld ließe die ganze Änderung an
 * den Rules abprallen, und der User sähe ein stummes Nichts.
 */
export async function saveJournalReview(
  uid: string,
  id: string,
  patch: { review?: string; notes?: string; tags?: string[]; mistakes?: string[] },
): Promise<void> {
  const erlaubt: Record<string, unknown> = {};
  if (patch.review !== undefined) erlaubt.review = patch.review;
  if (patch.notes !== undefined) erlaubt.notes = patch.notes;
  if (patch.tags !== undefined) erlaubt.tags = patch.tags;
  if (patch.mistakes !== undefined) erlaubt.mistakes = patch.mistakes;
  await updateDoc(doc(db(), 'users', uid, 'journal', id), erlaubt);
}

/**
 * Prüf-Journal-Zeile der Struktursuche (MO Teil 2) — der Server schreibt
 * jede Prüfung mit ihren Zahlen ins State-Doc, damit „abgelehnt" eine
 * nachrechenbare Aussage ist und keine Behauptung.
 */
export interface StrukturJournalRow {
  at: string;
  art: 'start' | 'kandidat';
  /** Klartext der Mutation, z. B. „Operator gekippt: rsi lt→gt". */
  beschreibung: string;
  befoerdert: boolean;
  /** Such-Sharpe-Vorsprung des Kandidaten gegen den Amtierenden. */
  vorsprung: number | null;
  suchSharpe: number | null;
  testSharpe: number | null;
  /** Deflated-Sharpe-Wahrscheinlichkeit (Beförderung verlangt ≥ 0,95). */
  dsr: number | null;
  /** E[max SR] aus nVersuche Zufallsversuchen — die wachsende Latte. */
  latte: number | null;
  nVersuche: number;
  nSuch: number;
  nTest: number;
  gruende: string[];
}

/** State der Struktursuche (users/{uid}/tuning/struktur, server-geschrieben). */
export interface StrukturDoc {
  amtierendSeit?: string;
  /** KUMULATIV über die Lebenszeit der Suche — die DSR-Latte wächst mit. */
  nVersuche?: number;
  /** Zahl der Beförderungen; Generation 0 ist der kompilierte Startpunkt. */
  generation?: number;
  journal?: StrukturJournalRow[];
  /** Feuer-Statistik der Blätter des amtierenden Baums (je Tageslauf frisch). */
  bedingungen?: {
    at?: string;
    zeilen?: Array<{ seite?: string; label?: string; gefeuert?: number; amSignalTag?: number }>;
  };
  updatedAt?: string;
}

/**
 * Erkenntnis-Chronik (`meta/erkenntnisse`, Owner-Go 08.08.).
 *
 * Über den Mux wie die anderen `meta`-Dokumente: EIN Listener je Browser,
 * nicht je Tab. Der Inhalt ist bewusst öffentlich lesbar — Thesen, Quoten und
 * Zählwerte, keine Beträge und keine Kennungen.
 */
export function watchErkenntnisse(cb: (c: ErkenntnisChronik | null) => void): Unsubscribe {
  return muxWatch(
    'erkenntnisse',
    (emit) =>
      onSnapshot(doc(db(), 'meta', 'erkenntnisse'), (snap) =>
        emit(snap.exists() ? (snap.data() as ErkenntnisChronik) : null),
      ),
    (p) => cb(p as ErkenntnisChronik | null),
  );
}

/**
 * Täglicher KI-Lagebericht (`meta/aiBericht`) — ein Text, den ein Modell aus
 * der Chronik und den Messständen schreibt. Wie alle `meta`-Dokumente
 * öffentlich lesbar; er enthält keine Kontodaten, sondern nur das
 * Gesamtbild, das ohnehin im Heartbeat steht.
 */
export function watchAiBericht(cb: (d: KiBerichtDoc | null) => void): Unsubscribe {
  return muxWatch(
    'aiBericht',
    (emit) =>
      onSnapshot(doc(db(), 'meta', 'aiBericht'), (snap) =>
        emit(snap.exists() ? (snap.data() as KiBerichtDoc) : null),
      ),
    (p) => cb(p as KiBerichtDoc | null),
  );
}

/** Ein Halte-Horizont der Rückschau — gesamt und getrennt nach Richtung. */
export interface HorizontStand {
  klasse?: SchattenKlasse;
  buy?: SchattenKlasse;
  sell?: SchattenKlasse;
}

/**
 * Tages-Rückschau (`meta/tagRueckblick`) — die Kante über die Haltedauer.
 *
 * Bis jetzt lag diese Messung nur in Firestore und war nirgends zu sehen.
 * Sie ist die Antwort auf die Frage, an der die Profitabilität hängt: Wie
 * lange halten? Wie alle `meta`-Dokumente öffentlich lesbar — sie enthält
 * ausschließlich Quoten und Zählwerte, keine Beträge und keine Kennungen.
 */
export interface TagRueckblickDoc {
  gesamt?: SchattenKlasse;
  klassen?: Record<string, SchattenKlasse>;
  nachRichtung?: { buy?: SchattenKlasse; sell?: SchattenKlasse };
  horizonte?: Record<string, HorizontStand>;
  /** Zeitpunkt des letzten Beitrags — nicht der letzten Lauf-Auslösung. */
  at?: string;
  /** Rechnungs-Version; ein Wechsel verwirft das Aggregat (siehe Scheduler). */
  version?: number;
  /** Wie viele Basistage je Symbol bewertet wurden. */
  fenster?: number;
  /**
   * Wie viele Symbole in der Summe stecken.
   *
   * Ohne diese Zahl ist die Kante nicht lesbar: `n` zählt Basistage, und 534
   * Beobachtungen aus zwölf Index-Symbolen sehen genauso aus wie 534 aus dem
   * halben Katalog — sagen aber etwas völlig anderes.
   */
  symbole?: number;
}

export function watchTagRueckblick(cb: (d: TagRueckblickDoc | null) => void): Unsubscribe {
  return muxWatch(
    'tagRueckblick',
    (emit) =>
      onSnapshot(doc(db(), 'meta', 'tagRueckblick'), (snap) =>
        emit(snap.exists() ? (snap.data() as TagRueckblickDoc) : null),
      ),
    (p) => cb(p as TagRueckblickDoc | null),
  );
}

export function watchStruktur(uid: string, cb: (d: StrukturDoc | null) => void): Unsubscribe {
  return onSnapshot(doc(db(), 'users', uid, 'tuning', 'struktur'), (snap) =>
    cb(snap.exists() ? (snap.data() as StrukturDoc) : null),
  );
}

/**
 * Kollektives Vorwissen (`meta/tuneGlobal`) — öffentlich lesbar wie die
 * anderen `meta`-Dokumente, weil es ausschließlich Zählwerte enthält:
 * wie oft eine Einstellungs-Änderung geprüft und wie oft sie übernommen
 * wurde. Keine Trades, keine Beträge, keine Kennungen.
 */
export function watchTuneGlobal(cb: (stats: GlobalAxisStats) => void): Unsubscribe {
  return muxWatch(
    'tuneGlobal',
    (emit) =>
      onSnapshot(doc(db(), 'meta', 'tuneGlobal'), (snap) =>
        emit(snap.exists() ? ((snap.get('axes') as GlobalAxisStats | undefined) ?? {}) : {}),
      ),
    (p) => cb(p as GlobalAxisStats),
  );
}

/** Was wirklich ausgeführt wurde (Ausschnitt des gebuchten Trades). */
export interface HandelsErgebnis {
  qty: number;
  price: number;
  pnl?: number | null;
}

/** Manueller Paper-Trade über das trade-Callable (Preis kommt vom Server). */
export async function callTrade(input: {
  symbol: string;
  side: 'buy' | 'sell';
  qty?: number;
  /** Nur schließen: Ist die Position inzwischen weg, passiert nichts. */
  schliessen?: boolean;
}): Promise<HandelsErgebnis | null> {
  const r = await httpsCallable(fns(), 'trade')(input);
  // Der Server liefert den gebuchten Trade zurück — vorher wurde er verworfen,
  // und die Oberfläche konnte eine Teilausführung nicht zeigen.
  const trade = (r.data as { trade?: Partial<HandelsErgebnis> } | null)?.trade;
  return typeof trade?.qty === 'number' && typeof trade.price === 'number' ? (trade as HandelsErgebnis) : null;
}

/* ── Admin-Verwaltung (Owner 02.08.): Freischalten aus der App ── */

export interface AdminUserRow {
  uid: string;
  email: string | null;
  accessLevel: AccessLevel;
  requestedAt: string | null;
  admin: boolean;
  /** Gesamt-P&L (Equity − Kapitalbasis) — dieselbe Formel wie die
   *  Performance-Karte; null ohne Wallet/Kapitalbasis. */
  pnl: number | null;
  pnlPct: number | null;
  equity: number | null;
  /** Geschlossene Trades laut Konto-Statistik; null ohne Statistik. */
  trades: number | null;
  /** Live-Reife-Kurzform aus liveGate.reifeFuerKonto (Server rechnet). */
  reife: { bereit: boolean; erfuellt: number; gesamt: number; fazit: string };
  /**
   * Zustimmung zum Risikohinweis (22.08.) — `null` bei Bestandskonten, die
   * vor der Pflicht angelegt wurden. `version` sagt, WELCHEM Stand
   * zugestimmt wurde; ein blosses Ja bewiese das nicht.
   */
  risiko: { version: string; at: string } | null;
  /** Broker-Abgleich des Kontos (Owner 21.08.) — `null` ohne Broker/Vermerk.
   *  Die Sperr-Entscheidung kommt aus derselben Funktion wie im Scan. */
  abgleich: {
    sperre: boolean;
    fehlbestand: number;
    fremdbestand: number;
    kontoZustand: string | null;
    at: string | null;
  } | null;
}

/** Ergebnis eines vom Admin ausgelösten Abgleichs. */
export interface AdminAbgleichErgebnis {
  geprueft: boolean;
  zustand: string;
  sperre: boolean;
  fehlbestand: number;
  fremdbestand: number;
  grund: string | null;
}

/** Alle Konten (Wartende zuerst) — antwortet nur für Admin-Konten. */
export async function adminListUsers(): Promise<AdminUserRow[]> {
  const r = await httpsCallable(fns(), 'adminUsers')({ action: 'list' });
  return (r.data as { users: AdminUserRow[] }).users;
}

/** Zugangsstufe eines FREMDEN Kontos setzen (das eigene ist serverseitig tabu). */
export async function adminSetAccess(
  target: string,
  level: 'pending' | 'approved' | 'blocked' | 'archiviert',
): Promise<void> {
  await httpsCallable(fns(), 'adminUsers')({ action: 'set', target, level });
}

/**
 * Broker-Abgleich eines FREMDEN Kontos neu ausführen (Owner 21.08.).
 *
 * Hebt keine Sperre auf, sondern misst neu: Stimmen Buch und Broker-Depot
 * wieder überein, fällt die Sperre von selbst. Bleibt sie, sagt das
 * Ergebnis warum — dann führt der Weg über `adoptBroker`, den der
 * Konto-Inhaber bestätigt.
 */
export async function adminAbgleich(target: string): Promise<AdminAbgleichErgebnis> {
  const r = await httpsCallable(fns(), 'adminUsers')({ action: 'abgleich', target });
  return (r.data as { abgleich: AdminAbgleichErgebnis }).abgleich;
}

/**
 * Übernahme für ein FREMDES Konto vormerken (22.08.).
 *
 * Der Server misst zuerst frisch ab und legt den Vermerk NUR an, wenn der
 * Befund eine Sperre zeigt. `vorgemerkt: false` heisst also nicht
 * „fehlgeschlagen", sondern „es gab nichts vorzumerken" — die Antwort auf
 * genau die Frage, die der Admin mit dem Klick gestellt hat.
 */
export async function adminUebernahmeVormerken(
  target: string,
): Promise<{ vorgemerkt: boolean; abgleich: AdminAbgleichErgebnis }> {
  const r = await httpsCallable(fns(), 'adminUsers')({ action: 'uebernahmeVormerken', target });
  return r.data as { vorgemerkt: boolean; abgleich: AdminAbgleichErgebnis };
}

export interface FadenNachricht {
  von: 'kunde' | 'admin';
  text: string;
  at: string;
}

/** Eigenen Faden lesen -- geht auch fuer wartende Konten. */
export async function nachrichtenLesen(): Promise<FadenNachricht[]> {
  const r = await httpsCallable(fns(), 'nachricht')({ action: 'lesen' });
  return (r.data as { nachrichten: FadenNachricht[] }).nachrichten;
}

/** Nachricht an den Admin -- die erste ist die zur Anmeldung. */
export async function nachrichtSenden(text: string): Promise<void> {
  await httpsCallable(fns(), 'nachricht')({ action: 'senden', text });
}

/** Faden eines FREMDEN Kontos lesen (Admin). */
export async function adminNachrichten(target: string): Promise<FadenNachricht[]> {
  const r = await httpsCallable(fns(), 'adminUsers')({ action: 'nachrichten', target });
  return (r.data as { nachrichten: FadenNachricht[] }).nachrichten;
}

/** Antwort in den Faden eines FREMDEN Kontos (Admin). */
export async function adminAntworten(target: string, an: string): Promise<void> {
  await httpsCallable(fns(), 'adminUsers')({ action: 'antworten', target, an });
}

/** Admin-Recht eines FREMDEN Kontos vergeben/entziehen. */
export async function adminSetAdmin(target: string, admin: boolean): Promise<void> {
  await httpsCallable(fns(), 'adminUsers')({ action: 'setAdmin', target, admin });
}

/** Befund der endgültigen Löschung — was das Broker-Aufräumen ergeben hat. */
export interface AdminLoeschBefund {
  ok: true;
  uid: string;
  authGeloescht: boolean;
}

/**
 * Ein gesperrtes/archiviertes Konto ENDGÜLTIG löschen (DSGVO Art. 17,
 * Owner-Frage 24.08.). Unumkehrbar — der Server prüft zehn Vorbedingungen
 * frisch (Karenzzeit, offene Positionen, laufender Reset, Live-Verbindung,
 * …) und lehnt ab, statt zu raten.
 */
export async function adminDeleteAccount(
  target: string,
  confirm: string,
): Promise<AdminLoeschBefund> {
  const r = await httpsCallable(fns(), 'adminUsers')({ action: 'delete', target, confirm });
  return r.data as AdminLoeschBefund;
}

/** Zustand des Echtgeld-Not-Aus (M14) — nur für Admin-Konten. */
export interface KillSwitchStatus {
  killSwitch: boolean;
  at: string | null;
  von: string | null;
  /** KI-Tagesbudget (Stufe 2b-2) — null, wenn heute noch kein Topf existiert. */
  kiBudget?: KiBudgetStatus | null;
}

/** Tagesbudget der KI-Nachrichten, nur Summen (admin/kiBudget-{tag}). */
export interface KiBudgetStatus {
  tag: string;
  limitUsd: number;
  konten: number;
  verbrauchtUsd: number;
  reserviertUsd: number;
  aufrufe: number;
  at: string | null;
  erschoepft: boolean;
}

export async function adminLiveStatus(): Promise<KillSwitchStatus> {
  const r = await httpsCallable(fns(), 'adminUsers')({ action: 'liveStatus' });
  return r.data as KillSwitchStatus;
}

/** Not-Aus setzen/lösen: friert plattformweit alle Echtgeld-Order-Pfade ein. */
export async function adminSetKillSwitch(an: boolean): Promise<void> {
  await httpsCallable(fns(), 'adminUsers')({ action: 'setKillSwitch', an });
}

/* ── Bewährte Einstellungen (MU3, meta/bestPractice) ─────────────────────────
 * Täglicher, anonymisierter Snapshot des Kontos mit der besten
 * ENGINE-Attribution — öffentlich lesbar wie alle meta-Dokumente, weil er
 * weder User-Kennung noch Watchlist noch Kapital enthält. */

export interface BestPracticeKennzahlen {
  n: number;
  kantePct: number | null;
  pnl: number;
  fees: number;
  notional: number;
  zeitraumTage: number;
}

export interface BestPractice {
  at: string;
  stand: 'gekuert' | 'kein_kandidat';
  kriterien: { minTrades: number; minTage: number } | null;
  kennzahlen: BestPracticeKennzahlen | null;
  einstellungen: import('@autotrd/shared').BewaehrteEinstellungen | null;
  anwaerter: { kennzahlen: BestPracticeKennzahlen; fehlt: string[] } | null;
}

function parseKennzahlen(roh: unknown): BestPracticeKennzahlen | null {
  if (!roh || typeof roh !== 'object') return null;
  const o = roh as Record<string, unknown>;
  if (typeof o.n !== 'number') return null;
  return {
    n: o.n,
    kantePct: typeof o.kantePct === 'number' ? o.kantePct : null,
    pnl: typeof o.pnl === 'number' ? o.pnl : 0,
    fees: typeof o.fees === 'number' ? o.fees : 0,
    notional: typeof o.notional === 'number' ? o.notional : 0,
    zeitraumTage: typeof o.zeitraumTage === 'number' ? o.zeitraumTage : 0,
  };
}

export async function leseBestPractice(): Promise<BestPractice | null> {
  const snap = await getDoc(doc(db(), 'meta', 'bestPractice'));
  if (!snap.exists()) return null;
  const d = snap.data() as Record<string, unknown>;
  const stand = d.stand === 'gekuert' ? 'gekuert' : 'kein_kandidat';
  const krit = d.kriterien as { minTrades?: unknown; minTage?: unknown } | undefined;
  const anw = d.anwaerter as { kennzahlen?: unknown; fehlt?: unknown } | undefined;
  const anwKz = anw ? parseKennzahlen(anw.kennzahlen) : null;
  const einst = d.einstellungen as Record<string, unknown> | undefined;
  const einstOk =
    einst &&
    typeof einst.engine === 'object' &&
    typeof einst.signals === 'object' &&
    typeof einst.indicators === 'object';
  return {
    at: typeof d.at === 'string' ? d.at : '',
    stand,
    kriterien:
      krit && typeof krit.minTrades === 'number' && typeof krit.minTage === 'number'
        ? { minTrades: krit.minTrades, minTage: krit.minTage }
        : null,
    kennzahlen: parseKennzahlen(d.kennzahlen),
    einstellungen: einstOk
      ? (einst as unknown as import('@autotrd/shared').BewaehrteEinstellungen)
      : null,
    anwaerter:
      anwKz !== null
        ? {
            kennzahlen: anwKz,
            fehlt: Array.isArray(anw?.fehlt) ? anw.fehlt.filter((f) => typeof f === 'string') : [],
          }
        : null,
  };
}

/* ── Eigene Loadouts (MU4, users/{uid}/loadouts) ─────────────────────────────
 * Benannte Einstellungs-Schnappschüsse — reine Präferenz-KOPIEN, per Rules
 * nur vom Owner lesbar/schreibbar. Wirksam wird ein Loadout erst über
 * saveStrategy (Server-Validierung), nie durch das Speichern hier. */

export interface EigenesLoadout {
  id: string;
  name: string;
  at: string;
  einstellungen: import('@autotrd/shared').BewaehrteEinstellungen;
  hebel?: number;
}

export async function leseLoadouts(uid: string): Promise<EigenesLoadout[]> {
  const snap = await getDocs(collection(db(), 'users', uid, 'loadouts'));
  return snap.docs
    .flatMap((d) => {
      const name = d.get('name') as unknown;
      const at = d.get('at') as unknown;
      const e = d.get('einstellungen') as Record<string, unknown> | undefined;
      const hebel = d.get('hebel') as unknown;
      const ok =
        typeof name === 'string' &&
        typeof at === 'string' &&
        e &&
        typeof e.engine === 'object' &&
        typeof e.signals === 'object' &&
        typeof e.indicators === 'object';
      if (!ok) return [];
      return [
        {
          id: d.id,
          name,
          at,
          einstellungen: e as unknown as import('@autotrd/shared').BewaehrteEinstellungen,
          ...(typeof hebel === 'number' ? { hebel } : {}),
        },
      ];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function speichereLoadout(
  uid: string,
  name: string,
  einstellungen: import('@autotrd/shared').BewaehrteEinstellungen,
  hebel: number,
): Promise<void> {
  await setDoc(doc(collection(db(), 'users', uid, 'loadouts')), {
    name,
    at: new Date().toISOString(),
    einstellungen,
    ...(hebel > 1 ? { hebel } : {}),
  });
}

export async function loescheLoadout(uid: string, id: string): Promise<void> {
  await deleteDoc(doc(db(), 'users', uid, 'loadouts', id));
}

export interface UniverseEntry {
  symbol: string;
  name: string;
}
export interface UniverseClass {
  label: string;
  groups: Record<string, UniverseEntry[]>;
}

/** Katalog aus meta/universe (einmalig; ändert sich praktisch nie). */
export async function loadUniverse(): Promise<Record<string, UniverseClass> | null> {
  const snap = await getDoc(doc(db(), 'meta', 'universe'));
  if (!snap.exists()) return null;
  return (snap.data() as { classes: Record<string, UniverseClass> }).classes;
}

/* ── Workspace-Persistenz (M9): users/{uid}/workspaces/{wsId} ── */

export interface WorkspaceDocData {
  preset: string;
  /** Panel-Sichtbarkeit + Reihenfolge + Spalte (id → {hidden, order, col});
   *  fehlend = sichtbar, Reihenfolge = DOM-Default (Taschenmesser Teil 3).
   *  `col` seit 21.08. (Pointer-Drag): Karten dürfen zwischen linker und
   *  rechter Sidebar wechseln — fehlend = Markup-Spalte (abwärtskompatibel). */
  panels: Record<string, { hidden?: boolean; order?: number; col?: 'leftCol' | 'rightCol' }>;
  /** Link-Gruppen der verlinkbaren Panels (chart/news → 'A'|'B'|'C'). */
  groups: Record<string, string>;
  /** Zuletzt aktives Symbol je Link-Gruppe. */
  symbols: Record<string, string>;
  updatedAt: string;
}

export async function loadWorkspace(uid: string): Promise<WorkspaceDocData | null> {
  const snap = await getDoc(doc(db(), 'users', uid, 'workspaces', 'default'));
  return snap.exists() ? (snap.data() as WorkspaceDocData) : null;
}

export async function saveWorkspace(uid: string, data: WorkspaceDocData): Promise<void> {
  await setDoc(doc(db(), 'users', uid, 'workspaces', 'default'), data);
}

/** Quotes aller vorhandenen market/**-Docs (für die Markt-Übersicht). */
/**
 * Ein einzelnes market-Doc, einmalig (Task 23: Detailblatt für JEDES
 * angeklickte Symbol — nicht nur die, die das Markt-Raster schon geladen hat).
 * Füllt nebenbei den Kennzahlen-Cache für den Steckbrief.
 */
export async function ladeMarktDoc(symbol: string): Promise<MarketDocData | null> {
  const snap = await getDoc(doc(db(), 'market', symbol));
  const data = snap.exists() ? (snap.data() as MarketDocData) : null;
  merkeKennzahlen(symbol, data);
  return data;
}

/**
 * KI-Einordnungen zu EIGENEN Symbolen (Task 22): `users/{uid}/kiAnzeige/{sym}`,
 * je Konto geschrieben, damit niemand die Watchlist anderer ablesen kann.
 * Roh zurückgegeben — der Aufrufer prüft jeden Eintrag gegen die Whitelist.
 */
export async function ladeKiAnzeige(uid: string, symbol: string): Promise<unknown> {
  const snap = await getDoc(doc(db(), 'users', uid, 'kiAnzeige', symbol));
  return snap.exists() ? snap.get('verlauf') : null;
}

/** Eine abgewiesene Einstiegsprüfung samt Handelstag (Task 21, „Warum nicht gekauft"). */
export type AbsageZeile = import('@autotrd/shared').AbsageEintrag & { tag: string };

/**
 * Abgewiesene Signale der letzten `tage` Handelstage (users/{uid}/absagen,
 * Doc-ID = Handelstag). Jeder Eintrag wird gegen die Whitelist geprüft.
 */
export async function ladeAbsagen(uid: string, tage = 3): Promise<AbsageZeile[]> {
  // Firestore kann Schlüssel nicht absteigend scannen — deshalb ein Datumsfenster
  // (Doc-ID = Handelstag, lexikografisch = chronologisch); sortiert wird danach.
  const ab = new Date(Date.now() - (tage + 1) * 86_400_000).toISOString().slice(0, 10);
  const snap = await getDocs(query(collection(db(), 'users', uid, 'absagen'), where(documentId(), '>=', ab), limit(tage + 2)));
  return snap.docs
    .flatMap((d) => absagenAusTag(d.data()).map((e) => ({ ...e, tag: d.id })))
    .sort((a, b) => (a.zuletzt < b.zuletzt ? 1 : a.zuletzt > b.zuletzt ? -1 : 0));
}

/** Alle KI-Einordnungen des Kontos (fürs Abzeichen im Markt-Raster) — ein Symbol je Doc. */
export async function ladeKiAnzeigeAlle(uid: string): Promise<Map<string, unknown>> {
  const snap = await getDocs(collection(db(), 'users', uid, 'kiAnzeige'));
  return new Map(snap.docs.map((d) => [d.id, d.get('verlauf') as unknown]));
}

export async function loadMarketQuotes(): Promise<Map<string, MarketDocData>> {
  const snap = await getDocs(collection(db(), 'market'));
  const map = new Map<string, MarketDocData>();
  for (const d of snap.docs) {
    const data = d.data() as MarketDocData;
    map.set(d.id, data);
    merkeKennzahlen(d.id, data);
  }
  return map;
}

/** Tiefe Historie (Chart-Audit 2): EIN Jahres-Chunk market/{sym}/ohlcDaily/{JAHR}. */
export async function loadDailyChunk(symbol: string, year: number): Promise<ChartBar[]> {
  const snap = await getDoc(doc(db(), 'market', symbol, 'ohlcDaily', String(year)));
  if (!snap.exists()) return [];
  const days = (snap.data() as { days?: Record<string, { open: number; high: number; low: number; close: number; volume: number }> }).days ?? {};
  return Object.entries(days)
    .map(([date, b]) => ({ date, ...b }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** Kurz-Update fürs aktive Symbol — Server schreibt den frischen Kurs in
 *  market/{sym}.quote (alle Clients sehen ihn via onSnapshot). */
export async function callQuoteNow(symbol: string): Promise<void> {
  await httpsCallable(fns(), 'quoteNow')({ symbol });
}

/** Aktive User-Prognose (Chart-Pfeil) eines Symbols — null wenn keine. */
export async function loadPrediction(
  uid: string,
  symbol: string,
): Promise<import('@autotrd/shared').UserPrediction | null> {
  const snap = await getDoc(doc(db(), 'users', uid, 'predictions', symbol));
  return snap.exists() ? (snap.data() as import('@autotrd/shared').UserPrediction) : null;
}

export async function callSavePrediction(input: {
  symbol: string;
  targetPrice?: number;
  targetDate?: string;
  confidence?: number;
  basePrice?: number;
  clear?: boolean;
}): Promise<void> {
  await httpsCallable(fns(), 'savePrediction')(input);
}

/** Bars einmalig für die Studio-Vorschau (gecachte Tages-Bars, aufsteigend). */
export async function loadBarsOnce(symbol: string): Promise<ChartBar[]> {
  const q = query(collection(db(), 'market', symbol, 'bars'), orderBy(documentId()));
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ date: d.id, ...(d.data() as Omit<ChartBar, 'date'>) }));
}

/** ISO-Tag `tage` Kalendertage vor heute (UTC) — Schlüssel-Arithmetik für
 *  die ohlc5m-Chunk-Queries (Doc-IDs sind ET-Tage im Format YYYY-MM-DD). */
export function tagVorTagen(tage: number): string {
  return new Date(Date.now() - tage * 86_400_000).toISOString().slice(0, 10);
}

/** Ein geladener 5m-Chunk: ET-Handelstag + dessen Bars (aufsteigend). */
export interface IntradayChunk {
  day: string;
  bars: import('./chart.js').IntradayChartBar[];
}

/**
 * 5m-Chunks eines Schlüssel-Fensters [vonTag, bisTag] laden (Zoom-Kontinuum
 * 06.08.). Die Doc-IDs sind ET-Tage — ein Range-Scan über die documentId
 * liest also GENAU die gewünschten Tage statt der ganzen Collection. Das ist
 * die Grundlage des dynamischen Nachladens: Die Collection wächst um ein Doc
 * pro Handelstag, und ein Voll-Scan würde jeden Chart-Refresh mit der
 * gesamten Intraday-Geschichte bezahlen.
 */
export async function loadIntradayChunks(
  symbol: string,
  vonTag: string,
  bisTag: string,
): Promise<IntradayChunk[]> {
  const q = query(
    collection(db(), 'market', symbol, 'ohlc5m'),
    where(documentId(), '>=', vonTag),
    where(documentId(), '<=', bisTag),
    orderBy(documentId()),
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => {
    const data = d.data() as { bars?: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> };
    return {
      day: d.id,
      bars: (data.bars ?? []).map((b) => ({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v })),
    };
  });
}

/** 5m-Intraday-Bars der letzten N Handelstage aus market/{sym}/ohlc5m
 *  (Chunk-Doc je ET-Tag; Chart-Feedback 24.07.: „minutengenaue Daten").
 *  Cutoff mit Wochenend-/Feiertagspuffer, dann auf die letzten N Handelstage
 *  geschnitten — liest ein paar Tage mehr als nötig, nie die ganze Collection. */
export async function loadIntraday(
  symbol: string,
  days: number,
): Promise<import('./chart.js').IntradayChartBar[]> {
  const n = Math.max(days, 1);
  const chunks = await loadIntradayChunks(symbol, tagVorTagen(Math.ceil(n * 1.6) + 4), '9999-12-31');
  return chunks.slice(-n).flatMap((c) => c.bars);
}

