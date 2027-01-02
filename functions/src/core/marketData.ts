/**
 * Marktdaten-Provider — Port von reference/scripts/market_data.py.
 *
 * EINE Quelle: die Yahoo-Finance-Chart-API (v8, kein Key nötig). Sie liefert
 * Quote UND Tages-Bars in einem Request und versteht alle yfinance-Symbol-
 * konventionen des Katalogs (^GSPC, EURUSD=X, GC=F, BTC-USD).
 *
 * Bis 10.08. gab es hier einen zweiten Pfad: Alpaca Market Data mit
 * `feed=iex`, aktiv sobald Betreiber-Schlüssel in der Umgebung liegen und das
 * Symbol reine Großbuchstaben hat (55 von 164 Katalog-Symbolen — genau die
 * handelbaren US-Aktien und ETFs). Er ist entfernt, aus drei Gründen:
 *
 * 1. GESPALTENE MESSGRUNDLAGE. `market/{sym}/ohlcDaily` — die Reihe hinter
 *    dem Chart UND hinter der Tages-Rückschau (`tagRueckblick`) — kommt
 *    IMMER von Yahoo. Der Live-Scan holte seine Signal-Bars über
 *    `getMarketSnapshot`. Mit Alpaca-Schlüsseln hätte die Rückschau also
 *    Signale auf Yahoo-Bars gemessen, während die Engine Signale auf
 *    IEX-Bars handelt. Eine Kante, die auf anderen Zahlen gemessen wird als
 *    sie entsteht, ist keine Messung.
 * 2. `feed=iex` IST NICHT DAS KONSOLIDIERTE TAPE. Es sind nur die Trades der
 *    IEX-Börse (~2–3 % des US-Volumens). Der Tagesschluss einer an NYSE oder
 *    Nasdaq gelisteten Aktie entsteht in deren Schluss-Auktion — die läuft
 *    nicht auf IEX. Der „close" aus diesem Feed ist der letzte IEX-Trade,
 *    nicht der offizielle Schlusskurs. Ein systematischer Unterschied, kein
 *    Rauschen.
 * 3. AUCH KEINE AUSFÜHRUNGSTREUE. Alpaca routet Orders an den ganzen Markt;
 *    IEX ist nur die kostenlose Datenstufe. Der Pfad war weder genauer noch
 *    näher an der Ausführung — nur anders.
 *
 * Ehrlich dazu: Der tatsächliche Bar-Unterschied ist hier NICHT gemessen —
 * es liegen keine Alpaca-Schlüssel vor. Das Argument ist strukturell.
 *
 * Alpaca bleibt unangetastet für das, wofür es da ist: Orders, Positionen,
 * Börsenuhr, Asset-Metadaten (`alpacaBroker.ts`).
 */

import { kennzahlenAus, glatterSplit, splitFaktorGueltig, type Kennzahlen, type Split } from '../../../shared/src/index.js';

export interface DailyBar {
  date: string; // YYYY-MM-DD in der Börsen-Zeitzone des Symbols
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /**
   * Dividenden-/split-bereinigter Schluss (Yahoo `adjclose`), falls geliefert.
   * Nur die Kurzfrist-Umkehr liest ihn (Task 34, Red-Team M4): Auf Rohkursen
   * erzeugt jeder Ex-Dividenden-Tag ein Scheinsignal, das die Rückrechnung
   * (bereinigt) nie hatte. Alle anderen Leser bleiben beim Rohkurs; in
   * `ohlcDaily` wird er nicht gespeichert (`chunkBarsByYear`).
   */
  adjClose?: number;
}

export interface MarketSnapshot {
  symbol: string;
  price: number;
  changePct: number;
  bars: DailyBar[];
  /** Bewusst nur ein Wert: Signal-Bars und Chart-Historie teilen die Quelle. */
  source: 'yahoo';
  /** Kennzahlen aus demselben Abruf (Task 19) — Vortag, Spannen, Volumen, Name, Börse. */
  kennzahlen: Kennzahlen;
}

const YAHOO_BASE = 'https://query1.finance.yahoo.com/v8/finance/chart';

function fmtDate(tsSec: number, timeZone: string): string {
  // en-CA liefert YYYY-MM-DD
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(tsSec * 1000));
}

interface YahooChartResponse {
  chart: {
    result?: Array<{
      meta: {
        regularMarketPrice?: number;
        previousClose?: number;
        chartPreviousClose?: number;
        exchangeTimezoneName?: string;
        // Task 19: Kennzahlen-Felder, die der Chart-Abruf ohnehin mitliefert
        regularMarketDayHigh?: number;
        regularMarketDayLow?: number;
        fiftyTwoWeekHigh?: number;
        fiftyTwoWeekLow?: number;
        regularMarketVolume?: number;
        longName?: string;
        shortName?: string;
        fullExchangeName?: string;
        exchangeName?: string;
        currency?: string;
      };
      timestamp?: number[];
      indicators: {
        quote: Array<{
          open: (number | null)[];
          high: (number | null)[];
          low: (number | null)[];
          close: (number | null)[];
          volume: (number | null)[];
        }>;
        adjclose?: Array<{ adjclose?: (number | null)[] }>;
      };
    }>;
    error?: { code: string; description: string } | null;
  };
}

/** Nach dieser Zeit gilt ein Abruf als gescheitert. */
export const YAHOO_TIMEOUT_MS = 8_000;

/**
 * Abruf mit Zeitlimit (02.01.2027): `fetch` wartet von sich aus minutenlang.
 * Eine hängende Verbindung hielt bis dahin den ganzen Lauf auf, auch Puls und
 * Scan, die die Stops prüfen. Ein Abbruch läuft in dieselben Fehlerwege wie
 * ein HTTP-Fehler: das Symbol fehlt in diesem Lauf, der nächste holt es nach.
 */
function yahooAbruf(url: string): Promise<Response> {
  return fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (autotrd)' }, signal: AbortSignal.timeout(YAHOO_TIMEOUT_MS) });
}

/** Aktiensplits der letzten Tage laut Yahoo — zweite Quelle für `splitLauf`. */
export async function yahooSplits(symbol: string): Promise<Split[]> {
  const res = await yahooAbruf(`${YAHOO_BASE}/${encodeURIComponent(symbol)}?range=5d&interval=1d&events=split`);
  if (!res.ok) throw new Error(`Yahoo Splits ${symbol}: HTTP ${res.status}`);
  const r = ((await res.json()) as { chart?: { result?: Array<{ events?: { splits?: Record<string, { date?: number; numerator?: number; denominator?: number }> } }> } }).chart?.result?.[0];
  return Object.values(r?.events?.splits ?? {}).flatMap((e) => {
    const faktor = Number(e.numerator) / Number(e.denominator);
    // Abspaltungen stehen dort auch als „Split" — `glatterSplit` sortiert sie aus.
    if (!splitFaktorGueltig(faktor) || !glatterSplit(Number(e.numerator), Number(e.denominator)) || typeof e.date !== 'number') return [];
    return [{ symbol, faktor, exTag: new Date(e.date * 1000).toISOString().slice(0, 10) }];
  });
}

async function fetchYahoo(symbol: string, range: string): Promise<MarketSnapshot> {
  const url = `${YAHOO_BASE}/${encodeURIComponent(symbol)}?range=${range}&interval=1d`;
  const res = await yahooAbruf(url);
  if (!res.ok) throw new Error(`Yahoo ${symbol}: HTTP ${res.status}`);
  const json = (await res.json()) as YahooChartResponse;
  const result = json.chart.result?.[0];
  if (!result || json.chart.error) {
    throw new Error(`Yahoo ${symbol}: ${json.chart.error?.description ?? 'keine Daten'}`);
  }

  const tz = result.meta.exchangeTimezoneName ?? 'America/New_York';
  const quote = result.indicators.quote[0];
  const adj = result.indicators.adjclose?.[0]?.adjclose;
  const bars: DailyBar[] = [];
  const ts = result.timestamp ?? [];
  for (let i = 0; i < ts.length; i++) {
    const close = quote?.close[i];
    if (close === null || close === undefined) continue; // Feiertags-/Lückenzeilen
    const bar: DailyBar = {
      date: fmtDate(ts[i]!, tz),
      open: quote!.open[i] ?? close,
      high: quote!.high[i] ?? close,
      low: quote!.low[i] ?? close,
      close,
      volume: quote!.volume[i] ?? 0,
      ...(typeof adj?.[i] === 'number' && Number.isFinite(adj[i]) && adj[i]! > 0 ? { adjClose: adj[i]! } : {}),
    };
    /* Yahoo liefert bei FX für den laufenden Tag ZWEI Zeilen (Tageszeile
     * 23:00Z und Live-Tick) — heute hat die Tageszeile close null und fällt
     * oben heraus. Trägt sie einmal einen close, gäbe es zwei Kerzen eines
     * Datums: Vortag = eigener Schluss, changePct falsch, bars/{date}
     * doppelt. Je Datum gewinnt die SPÄTERE Zeile (Red-Team M3). */
    const vorige = bars[bars.length - 1];
    if (vorige && vorige.date === bar.date) bars[bars.length - 1] = bar;
    else bars.push(bar);
  }
  if (bars.length === 0) throw new Error(`Yahoo ${symbol}: leere Bar-Serie`);

  const price = result.meta.regularMarketPrice ?? bars[bars.length - 1]!.close;
  const prev =
    result.meta.previousClose ??
    (bars.length >= 2 ? bars[bars.length - 2]!.close : price);
  const changePct = prev > 0 ? (price / prev - 1) * 100 : 0;

  return {
    symbol,
    price,
    changePct,
    bars,
    source: 'yahoo',
    kennzahlen: kennzahlenAus(result.meta, bars, new Date().toISOString()),
  };
}

/**
 * Stand des Tiefen-Backfills am Symbol-Doc (`deepBackfillV`).
 *
 * Hier zentral, weil ZWEI Scheduler dieselben `ohlcDaily`-Docs schreiben:
 * `scanMarket` für die beobachteten Symbole, `momentumRun` rotierend für den
 * Rest des Katalogs. Bis 09.08. stand in scanMarket die 2 und in momentumRun
 * die 1 — der Momentum-Backfill markierte damit als „erledigt", was der Scan
 * gleich darauf noch einmal holte, und keiner der beiden konnte am Marker
 * ablesen, was der andere getan hatte.
 *
 * Erhöhen NUR, wenn sich der Inhalt ändert — dann holt jeder Schreiber alles
 * einmal neu.
 *
 *   V2 (06.08.) volle Historie statt 5 Jahre, über `range=max`.
 *   V3 (09.08.) ebenso, aber über `range=50y` — `max` lieferte MONATSKERZEN,
 *               siehe `getDeepDailyBars`. V2-Daten sind unbrauchbar und müssen
 *               überschrieben werden, deshalb der Sprung.
 */
export const DEEP_BACKFILL_V = 3;

/** Volle Tages-Historie fürs nahtlose Rausscrollen im Chart. */
export async function getDeepDailyBars(symbol: string): Promise<DailyBar[]> {
  /*
   * `range=50y`, NICHT `range=max` (Befund 09.08.).
   *
   * Yahoo ignoriert bei `range=max` das angeforderte `interval=1d` und
   * antwortet grober. Gemessen am 09.08.:
   *
   *   SPY   range=max → 404 Bars,  dataGranularity 1mo  (Abstände 28–31 Tage)
   *   ^GSPC range=max → 168 Bars,  dataGranularity 3mo  (!)
   *   SPY   range=50y → 8438 Bars, dataGranularity 1d,  ab 1993-01-29
   *
   * `50y` liefert also die VOLLE Historie und behält die Tagesauflösung; die
   * Obergrenze ist die Notierungshistorie des Papiers, nicht der Zeitraum
   * (40y und 50y geben bei SPY beide 8438 Bars ab dem ersten Handelstag).
   *
   * Seit dem Zoom-Kontinuum am 06.08. stand hier `max`. Damit landeten drei
   * Tage lang Monats- und Quartalskerzen in `ohlcDaily` — der Sammlung, die
   * das Chart beim Rausscrollen zeigt und aus der das Momentum-Ranking seine
   * Ersatz-Closes zieht. Aufgefallen ist es nicht im Chart, sondern weil die
   * Tages-Rückschau ihr Lücken-Gate zog: 204 von 204 Basistagen lagen mehr
   * als vier Kalendertage auseinander.
   */
  return (await fetchYahoo(symbol, '50y')).bars;
}

/** Nur der aktuelle Kurs — leichtgewichtig fürs Kurz-Intervall (quoteNow)
 *  und die Katalog-Versorgung (Taschenmesser Teil 2); lastBar = jüngste
 *  Tageskerze aus demselben 5d-Fetch (keine zweite Anfrage nötig). */
export async function getQuickQuote(
  symbol: string,
): Promise<{ price: number; changePct: number; lastBar: DailyBar; kennzahlen: Kennzahlen }> {
  const snap = await fetchYahoo(symbol, '5d');
  return { price: snap.price, changePct: snap.changePct, lastBar: snap.bars[snap.bars.length - 1]!, kennzahlen: snap.kennzahlen };
}

/** Tages-Bars nach Jahr bündeln (ein Firestore-Doc je Jahr — Lese-Kosten). */
export function chunkBarsByYear(bars: DailyBar[]): Map<string, Record<string, Omit<DailyBar, 'date'>>> {
  const byYear = new Map<string, Record<string, Omit<DailyBar, 'date'>>>();
  for (const bar of bars) {
    const year = bar.date.slice(0, 4);
    const days = byYear.get(year) ?? {};
    // `adjClose` NICHT persistieren: Er verändert sich rückwirkend mit jeder
    // Dividende — gespeichert wäre er nach dem nächsten Ex-Tag falsch.
    const { date: _d, adjClose: _a, ...ohlcv } = bar;
    days[bar.date] = ohlcv;
    byYear.set(year, days);
  }
  return byYear;
}

export interface IntradayBar {
  /** UNIX-Sekunden (UTC) des Bar-Starts. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/** Raster der 5-min-Serie in Sekunden — Bar-Starts sind Vielfache davon. */
export const INTRADAY_GRID_SEC = 300;

/**
 * Yahoo hängt bei OFFENEN Märkten einen Pseudo-Bar an, dessen Zeitstempel die
 * AKTUELLE UHRZEIT ist statt eines Bar-Starts — gemessen am 28.07.:
 * BTC-USD `1785224649` (%300 = 249), EURUSD=X `%300 = 200`, GC=F `%300 = 245`;
 * bei geschlossenen Märkten (AAPL, ^GSPC) liegt dagegen JEDER Bar auf dem
 * Raster. Er ist kein 5-min-Bar, sondern der Live-Kurs in Bar-Verkleidung.
 *
 * Er muss raus, und zwar an der Quelle: `runIntradayForecast` nimmt den
 * letzten Bar als `baseT`, und alle Prognosepunkte sind `baseT + k·300`. Ein
 * off-grid `baseT` verschiebt die GANZE Prognose neben das Kursraster — kein
 * einziger Punkt findet je einen realisierten Close. Genau das war der Befund
 * vom 28.07.: `intradayScored: 0` bei `unrealized: 150`. Weil Shadow-Prognosen
 * nur bei OFFENEM Markt entstehen, traf es nicht einzelne, sondern restlos
 * alle — 150 von 150.
 *
 * Der Preis dafür ist ein bis zu 5 Minuten alter letzter Close. Das ist der
 * richtige Preis: Signale und Prognosen sollen auf ABGESCHLOSSENEN Bars
 * stehen, nicht auf einem halben, der sich noch bewegt (Repainting). Der
 * Live-Kurs kommt ohnehin aus `quote`.
 */
export function isGridBar(t: number, stepSec: number = INTRADAY_GRID_SEC): boolean {
  return Number.isFinite(t) && t % stepSec === 0;
}

/** 5-Minuten-Bars je Handelstag (ET-Datum) — Chart-Feedback 24.07.:
 *  „minutengenaue Daten". Yahoo liefert 5m für die letzten ~5 Handelstage. */
export async function getIntradayBars(symbol: string): Promise<Map<string, IntradayBar[]>> {
  const url = `${YAHOO_BASE}/${encodeURIComponent(symbol)}?range=5d&interval=5m`;
  const res = await yahooAbruf(url);
  if (!res.ok) throw new Error(`Yahoo intraday ${symbol}: HTTP ${res.status}`);
  const json = (await res.json()) as YahooChartResponse;
  const result = json.chart.result?.[0];
  if (!result || json.chart.error) {
    throw new Error(`Yahoo intraday ${symbol}: ${json.chart.error?.description ?? 'keine Daten'}`);
  }
  const tz = result.meta.exchangeTimezoneName ?? 'America/New_York';
  const quote = result.indicators.quote[0];
  const ts = result.timestamp ?? [];
  const byDay = new Map<string, IntradayBar[]>();
  for (let i = 0; i < ts.length; i++) {
    const close = quote?.close[i];
    if (close === null || close === undefined) continue;
    if (!isGridBar(ts[i]!)) continue; // Yahoos „Jetzt"-Pseudo-Bar, s. isGridBar
    const day = fmtDate(ts[i]!, tz);
    const list = byDay.get(day) ?? [];
    list.push({
      t: ts[i]!,
      o: quote!.open[i] ?? close,
      h: quote!.high[i] ?? close,
      l: quote!.low[i] ?? close,
      c: close,
      v: quote!.volume[i] ?? 0,
    });
    byDay.set(day, list);
  }
  return byDay;
}

/* ── Batch-Beobachtung des ganzen Katalogs (Owner-Frage 28.07.) ─────────────
 * „kann das tool nicht alles immer parallel beobachten? markt ist ja dynamisch
 * und ändert sich stetig!" — konnte es nicht: `getQuickQuote` macht EINEN
 * Yahoo-Fetch je Symbol, deshalb rotierte die Versorgung in 15er-Häppchen mit
 * einem 50-min-Frische-Gate durch den Katalog. Ein Symbol war damit im
 * schlechtesten Fall eine Stunde alt.
 *
 * Gemessen am 28.07. (Katalog = 166 Symbole):
 *   v7/finance/quote  … HTTP 401 (query1 UND query2)
 *   v8/finance/spark  … HTTP 200, mehrere Symbole je Request
 *   Grenze: 20 Symbole ok, ab 22 kommt HTTP 400
 *   → 9 Requests, 165/166 Symbole, 2,5 s
 *
 * Damit ist der ganze Katalog bei JEDEM 5-min-Scan frisch — 9 statt 166
 * Fetches. Spark liefert nur Closes (kein OHLCV); für Kurs + Tagesänderung
 * reicht das genau, die exakten Tageskerzen kommen weiter aus der Chart-API.
 */
const SPARK_URL = 'https://query1.finance.yahoo.com/v8/finance/spark';
/** Gemessene harte Grenze ist 21; 20 lässt Luft, ohne Requests zu verschenken. */
export const SPARK_CHUNK = 20;

/**
 * Wie viele Spark-Anfragen gleichzeitig laufen dürfen.
 *
 * ── Warum es diese Grenze gibt (11.08.) ───────────────────────────────────
 *
 * Bis hierher war sie unnötig: 166 Katalog-Symbole sind 9 Chunks, und neun
 * gleichzeitige Anfragen nimmt Yahoo klaglos. Mit dem Alpaca-Universum
 * ändert sich die Größenordnung — mehrere tausend Symbole sind hunderte
 * Chunks, und `Promise.allSettled` über alle hieße, sie ALLE in derselben
 * Millisekunde abzufeuern.
 *
 * Yahoo hat für diesen Endpunkt kein veröffentlichtes Kontingent, aber eine
 * sichtbare Reaktion: Ab einer gewissen Rate kommen 429er, und zwar für die
 * ganze Herkunft, nicht nur für die überzähligen Anfragen. Der Lauf würde
 * also nicht teilweise, sondern ganz scheitern — und weil jeder Chunk
 * einzeln fehlschlägt, sähe das Ergebnis aus wie „Yahoo kennt diese Symbole
 * nicht" statt wie „wir haben zu schnell gefragt".
 *
 * Acht gleichzeitig ist die bisher unbeanstandete Größenordnung (die neun
 * Chunks des Katalogs liefen monatelang ohne 429). Der Durchsatz bleibt
 * hoch: 500 Chunks zu je ~0,3 s sind in unter einer Minute durch.
 */
export const SPARK_PARALLEL = 8;

/**
 * Aufgaben mit begrenzter Nebenläufigkeit abarbeiten.
 *
 * Absichtlich kein Wechsel auf eine Bibliothek: Das hier sind zwölf Zeilen,
 * und eine Abhängigkeit im Datenpfad will gepflegt und geprüft werden.
 * Jede Aufgabe wird genau einmal gestartet; ein Fehler in einer Aufgabe
 * beendet die anderen nicht (die Aufrufer benutzen `allSettled`-Semantik).
 */
export async function mitGrenze<T>(
  aufgaben: ReadonlyArray<() => Promise<T>>,
  grenze = SPARK_PARALLEL,
): Promise<Array<PromiseSettledResult<T>>> {
  const out = new Array<PromiseSettledResult<T>>(aufgaben.length);
  let next = 0;
  const arbeiter = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      const aufgabe = aufgaben[i];
      if (!aufgabe) return;
      try {
        out[i] = { status: 'fulfilled', value: await aufgabe() };
      } catch (reason) {
        out[i] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(grenze, aufgaben.length)) }, arbeiter),
  );
  return out;
}

export interface SparkQuote {
  symbol: string;
  price: number;
  changePct: number;
  /** Zeitstempel des letzten RASTER-Bars (0, wenn keiner geliefert wurde). */
  lastGridT: number;
}

export interface SparkEntry {
  symbol?: string;
  timestamp?: number[];
  close?: (number | null)[];
  previousClose?: number;
  chartPreviousClose?: number;
}

/**
 * Kurse für viele Symbole in wenigen Requests. Chunks laufen parallel; ein
 * fehlgeschlagener Chunk kostet nur seine 20 Symbole, nie den ganzen Lauf.
 *
 * Der letzte Spark-Punkt ist bei offenen Märkten derselbe off-grid
 * „Jetzt"-Punkt wie in der Chart-API (s. `isGridBar`) — als PREIS ist er
 * richtig und gewollt, nur als Bar-Zeitstempel wäre er falsch. `lastGridT`
 * meldet deshalb den letzten echten Rasterpunkt separat.
 */
export async function getSparkBatch(symbols: string[]): Promise<Map<string, SparkQuote>> {
  const out = new Map<string, SparkQuote>();
  const chunks: string[][] = [];
  for (let i = 0; i < symbols.length; i += SPARK_CHUNK) {
    chunks.push(symbols.slice(i, i + SPARK_CHUNK));
  }

  const results = await mitGrenze(
    chunks.map((chunk) => async () => {
      const url =
        `${SPARK_URL}?symbols=${chunk.map(encodeURIComponent).join(',')}` +
        `&range=1d&interval=5m`;
      const res = await yahooAbruf(url);
      if (!res.ok) throw new Error(`Yahoo spark: HTTP ${res.status} (${chunk.length} Symbole)`);
      return (await res.json()) as Record<string, SparkEntry>;
    }),
  );

  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const [symbol, entry] of Object.entries(r.value)) {
      const q = parseSparkEntry(symbol, entry);
      if (q) out.set(symbol, q);
    }
  }
  return out;
}

/**
 * TAGES-Closes für viele Symbole in wenigen Requests.
 *
 * Derselbe Spark-Endpoint, nur mit `interval=1d` — gemessen am 28.07.:
 * `range=1y` liefert ~251 Tageswerte je Symbol, `range=2y` ~500, weiterhin
 * 20 Symbole pro Request.
 *
 * Das entscheidet, wie schnell das Momentum-Ranking den Katalog überhaupt
 * bewerten kann. Vorher las `runMomentum` die Historie symbolweise aus
 * Firestore und holte fehlende über je einen Chart-Fetch nach — gedeckelt auf
 * 20 Symbole pro TAG. Bei 166 Katalog-Symbolen hätte der erste vollständige
 * Ranglisten-Lauf damit rund neun Tage gebraucht, und bis dahin rankte das
 * System nur die Handvoll Symbole, die zufällig schon Historie hatte.
 * „Breit bewerten, schmal beobachten" war also bis dahin bloß eine Absicht.
 *
 * Mit dem Bündel sind es 9 Requests für den ganzen Katalog — der erste Lauf
 * bewertet sofort alles.
 */
export async function getSparkDailyCloses(
  symbols: string[],
  range = '2y',
): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  const chunks: string[][] = [];
  for (let i = 0; i < symbols.length; i += SPARK_CHUNK) {
    chunks.push(symbols.slice(i, i + SPARK_CHUNK));
  }

  const results = await mitGrenze(
    chunks.map((chunk) => async () => {
      const url =
        `${SPARK_URL}?symbols=${chunk.map(encodeURIComponent).join(',')}` +
        `&range=${range}&interval=1d`;
      const res = await yahooAbruf(url);
      if (!res.ok) throw new Error(`Yahoo spark 1d: HTTP ${res.status} (${chunk.length} Symbole)`);
      return (await res.json()) as Record<string, SparkEntry>;
    }),
  );

  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    for (const [symbol, entry] of Object.entries(r.value)) {
      const closes = sparkCloses(entry);
      if (closes.length > 0) out.set(symbol, closes);
    }
  }
  return out;
}

/**
 * Die Close-Reihe eines Spark-Eintrags, bereinigt.
 *
 * Lücken (Feiertage, Handelspausen) kommen als `null` und fallen raus statt
 * als 0 zu zählen: Eine 0 im Kursverlauf ist kein fehlender Wert, sondern ein
 * Kurssturz auf null — sie würde jede Rendite-Rechnung darüber vergiften und
 * das Symbol im Momentum-Ranking auf den letzten Platz katapultieren.
 */
export function sparkCloses(entry: SparkEntry | undefined): number[] {
  return (entry?.close ?? []).filter((c): c is number => typeof c === 'number' && c > 0);
}

/** Ein Spark-Eintrag → Quote. Exportiert, damit die Zerlegung testbar ist,
 *  ohne Yahoo zu rufen. Liefert null, wenn kein brauchbarer Close dabei ist. */
export function parseSparkEntry(symbol: string, entry: SparkEntry | undefined): SparkQuote | null {
  const closes = entry?.close ?? [];
  const ts = entry?.timestamp ?? [];
  let price = 0;
  for (let i = closes.length - 1; i >= 0; i--) {
    const c = closes[i];
    if (typeof c === 'number' && c > 0) {
      price = c;
      break;
    }
  }
  if (price <= 0) return null;

  let lastGridT = 0;
  for (let i = ts.length - 1; i >= 0; i--) {
    const t = ts[i];
    if (typeof t === 'number' && isGridBar(t)) {
      lastGridT = t;
      break;
    }
  }

  const prev = entry?.previousClose ?? entry?.chartPreviousClose ?? 0;
  return {
    symbol,
    price,
    changePct: prev > 0 ? (price / prev - 1) * 100 : 0,
    lastGridT,
  };
}

/**
 * Quote + Tages-Bars für ein Symbol. `range` in Yahoo-Notation ('3mo', '1y').
 *
 * Bewusst ohne Anbieterwahl: Diese Bars tragen die Signale, die gehandelt
 * werden — und `ohlcDaily` (Chart + Rückschau) kommt aus derselben Quelle.
 * Ein zweiter Anbieter hier hieße, die Kante an anderen Zahlen zu messen als
 * an denen sie entsteht (Modulkopf). Wer eine zweite Quelle einführt, muss
 * `getDeepDailyBars` mitziehen — sonst driften Messung und Handel wieder
 * auseinander, und zwar lautlos.
 */
export async function getMarketSnapshot(symbol: string, range = '3mo'): Promise<MarketSnapshot> {
  return fetchYahoo(symbol, range);
}
