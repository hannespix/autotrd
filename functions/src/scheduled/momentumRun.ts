/**
 * momentumRun — Cross-Sectional Momentum über das ganze Universum, als
 * Schattenkonto neben der laufenden Strategie (Owner-Go 28.07.).
 *
 * ── Was hier passiert ───────────────────────────────────────────────────────
 *
 *  1. Tages-Closes für ALLE Katalog-Symbole in einem Spark-Bündel holen
 *     (~9 Requests für 166 Symbole) — der erste Lauf bewertet sofort das
 *     ganze Universum. Fällt Yahoo aus, greift die gespeicherte Historie.
 *  2. Tiefe OHLCV-Historie für die CHARTS rotierend nachfüllen (Spark kennt
 *     nur Closes) — mit hartem Deckel.
 *  3. Ranking + Marktfilter rechnen, Ergebnis täglich nach `meta/momentum`
 *     schreiben (das ist die Datengrundlage der späteren Optimierung).
 *  4. Wöchentlich das Schattendepot auf das Zielportfolio bringen.
 *
 * ── Warum Schatten und nicht sofort echt ────────────────────────────────────
 *
 * Weil die Literatur auf UNSEREN Daten nichts beweist. Der Umstieg läuft
 * über dieselbe Evidenzschwelle wie jede Tuner-Beförderung: genug Trades,
 * echter Vorsprung, statistisch abgesichert. Bis dahin kostet die Strategie
 * nichts außer ein paar Firestore-Reads pro Tag.
 *
 * ── Warum der Lauf täglich rechnet, aber wöchentlich handelt ────────────────
 *
 * Das Ranking täglich zu kennen ist gratis und macht die Entwicklung des
 * Universums sichtbar. Täglich zu HANDELN wäre dagegen genau der Fehler,
 * der die Konfluenz-Strategie ruiniert hat: Jede Umschichtung ist ein
 * Roundtrip an Kosten. Gerechnet wird oft, angefasst wird selten.
 */

import { getFirestore } from 'firebase-admin/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { logger } from 'firebase-functions/v2';
import {
  MOMENTUM_DEFAULTS,
  MOMENTUM_QUALITAET_FENSTER,
  MOMENTUM_TOP_N,
  SOCKEL_ZIEL,
  SOCKEL_ZIEL_VERSION,
  filtereRangliste,
  medianDollarUmsatz,
  qualitaetsMangel,
  type QualitaetsGrund,
  allSymbols,
  applyMomentumOrders,
  classify,
  emptyMomentumBook,
  momentumBuchStimmig,
  feeRateForClass,
  isStrategy,
  isTradable,
  istRebalanceFaellig,
  marketFilterPasses,
  momentumEquity,
  nachschubOrders,
  positionValue,
  messeBreite,
  rankMomentum,
  rebalanceOrders,
  targetPortfolio,
  type MomentumBook,
  type Position,
  type RankedSymbol,
  type Strategy,
  type TargetPosition,
  bucketKey,
  positioningSummary,
} from '../../../shared/src/index.js';
import { executeTrade, kapitalDeckel, offeneEinstiegsSymbole } from '../core/broker.js';
import { nurAusstiege } from '../core/liveGate.js';
import { kontoTore, symbolSperreAusVermerk } from '../core/kontoTore.js';
import { mayTrade } from '../core/access.js';
import { clampStrategyRisk, corePct, maxOpenPositions } from '../core/rulesTrading.js';
import {
  DEEP_BACKFILL_V,
  chunkBarsByYear,
  getDeepDailyBars,
  getMarketSnapshot,
  getSparkBatch,
  getSparkDailyCloses,
  mitGrenze,
} from '../core/marketData.js';
import { EMULATOR_TRIGGER_OPTS } from '../core/appcheck.js';
import { fetchPositioning } from '../core/positioning.js';
import { ladeUniversumNamen, ladeUniversumSymbole } from '../core/universumLeser.js';
import { mitStempel } from '../core/laufStempel.js';
import { brokerVerbindungLesend } from '../core/orderRouting.js';
import { boersenOffen, offenMitUhr } from '../core/marktUhr.js';

/**
 * Darf dieses Konto JETZT rebalancen? (Befund 05.10.)
 *
 * Der Lauf liegt um 18:00 ET — nach Börsenschluss. Für Konten mit Broker
 * hieß das bis heute: Jede Sockel-Order ging bei geschlossener Börse raus,
 * der Storno-Pfad für ungefüllte Einstiege (K-2c) nahm sie nach Sekunden
 * wieder zurück (03.10.: alle acht „canceled") — und der Lauf stempelte
 * trotzdem `lastRebalance`. Broker-Konten bekamen ihren Sockel praktisch nie.
 *
 * Jetzt verschiebt der Abendlauf Broker-Konten, ohne zu stempeln, und der
 * leichte Morgenlauf `momentumAusfuehrung` (09:45 ET) führt sie aus. Konten
 * OHNE Broker buchen im eigenen Buch und brauchen keine offene Börse — für
 * sie ändert sich nichts. Pur, damit die Regel testbar ist.
 */
export function rebalanceJetzt(hatBroker: boolean, aktienOffen: boolean): boolean {
  return !hatBroker || aktienOffen;
}

/**
 * Gilt das Rebalancing als erledigt? (Befund 05.10.)
 *
 * Ja, wenn keine Order VERSUCHT wurde (nichts zu tun, oder alles schon vorab
 * aussortiert: Menge unter 1, Positionslimit, Symbol anderweitig gehalten)
 * oder mindestens eine ausgeführt wurde. Nein nur, wenn Orders versucht
 * wurden und KEINE durchging — dann versucht es der nächste Lauf erneut,
 * statt eine ganze Woche Sockel still zu streichen. Gezählt werden bewusst
 * die Versuche, nicht die geplanten Orders: Sonst triebe eine nie
 * ausführbare Order den Lauf täglich neu an (Prüfbefund 05.10.).
 */
export function rebalanceErledigt(versucht: number, ausgefuehrt: number): boolean {
  return versucht === 0 || ausgefuehrt > 0;
}

/**
 * Qualitätsurteile für die Spitze der Rangliste (Befund 05.10.).
 *
 * Geprüft werden nur Universums-Kandidaten mit positivem Score, höchstens
 * `MOMENTUM_QUALITAET_FENSTER` — der Umsatz kostet je Symbol einen
 * Yahoo-Abruf. Katalog-Symbole sind handverlesen und gelten als zugelassen.
 * Universums-Symbole, die NICHT geprüft wurden (hinter dem Fenster) oder
 * deren Name fehlt, gelten als `keine_daten`: Ein ungeprüfter Exot darf
 * nicht durch die Hintertür ins Ziel rutschen, nur weil die Spitze verworfen
 * wurde. Das Ziel füllt sich dann aus dem Katalog — es bleibt voll.
 */
export async function qualitaetsUrteile(
  ranked: readonly RankedSymbol[],
  katalog: ReadonlySet<string>,
  closesMap: ReadonlyMap<string, number[]>,
): Promise<{
  mangel: (symbol: string) => QualitaetsGrund | null;
  geprueft: Map<string, QualitaetsGrund | null>;
  /** Namensliste leer oder JEDER Umsatz-Abruf gescheitert — das Urteil ist dann kein Urteil. */
  unsicher: boolean;
}> {
  const namen = await ladeUniversumNamen();
  const geprueft = new Map<string, QualitaetsGrund | null>();
  const kopf = ranked
    .filter((r) => r.score > 0 && !katalog.has(r.symbol))
    .slice(0, MOMENTUM_QUALITAET_FENSTER);
  const umsatzNoetig: string[] = [];
  for (const r of kopf) {
    const name = namen.get(r.symbol);
    if (name === undefined) {
      geprueft.set(r.symbol, 'keine_daten');
      continue;
    }
    const closes = closesMap.get(r.symbol);
    const vorab = qualitaetsMangel({
      imKatalog: false,
      name,
      letzterKurs: closes?.[closes.length - 1] ?? null,
      medianDollarUmsatz: Number.POSITIVE_INFINITY, // Umsatz kommt gleich
    });
    if (vorab !== null) geprueft.set(r.symbol, vorab);
    else umsatzNoetig.push(r.symbol);
  }
  const abrufe = await mitGrenze(umsatzNoetig.map((sym) => () => getMarketSnapshot(sym, '1mo')), 8);
  umsatzNoetig.forEach((sym, i) => {
    const a = abrufe[i];
    const umsatz = a?.status === 'fulfilled' ? medianDollarUmsatz(a.value.bars) : null;
    const closes = closesMap.get(sym);
    geprueft.set(
      sym,
      qualitaetsMangel({
        imKatalog: false,
        name: namen.get(sym) ?? '',
        letzterKurs: closes?.[closes.length - 1] ?? null,
        medianDollarUmsatz: umsatz,
      }),
    );
  });
  const mangel = (symbol: string): QualitaetsGrund | null =>
    katalog.has(symbol) ? null : geprueft.has(symbol) ? geprueft.get(symbol)! : 'keine_daten';
  const unsicher =
    (kopf.length > 0 && namen.size === 0)
    || (umsatzNoetig.length > 0 && abrufe.every((a) => a.status === 'rejected'));
  return { mangel, geprueft, unsicher };
}

/** Leitindex des Marktfilters — der breiteste verfügbare US-Index. */
const MARKET_INDEX = '^GSPC';
/** Startkapital des Schattendepots — gleich dem Paper-Default, damit die
 *  Ergebnisse mit den echten Konten vergleichbar bleiben. */
export const MOMENTUM_START_BALANCE = 25_000;
/**
 * Symbole je Lauf, für die tiefe OHLCV-Historie nachgeholt wird.
 *
 * Das betrifft seit dem Spark-Umbau nur noch die CHARTS, nicht mehr das
 * Ranking — der Deckel verzögert also keine Bewertung mehr, sondern nur, wie
 * schnell man in einem selten geöffneten Symbol weit zurückscrollen kann.
 * Vorher hing die Rangliste an genau dieser Zahl: 166 Symbole ÷ 20 pro Tag
 * ≈ neun Tage bis zum ersten vollständigen Lauf.
 */
const BACKFILL_PRO_LAUF = 60;
/*
 * Von 20 auf 60 erhöht (09.08.), zusammen mit dem Befund unten in Schritt 2.
 *
 * Die 20 stammen aus der Zeit, als hier die Ranking-Lücken standen — davon
 * gab es wenige. Jetzt steht hier der Rückstand an CHART-Historie, und den
 * tragen auf einen Schlag alle nicht handelbaren Symbole: Indizes, Devisen,
 * Futures und Auslandsbörsen hatte bisher überhaupt kein Schreiber. Bei 20 je
 * Lauf und einem Lauf pro Tag hätte es Tage gedauert, bis ein bestimmter Index
 * an der Reihe ist — der Owner-Befund war aber genau ein einzelner Index.
 *
 * Die Grenzen tragen das: Jedes Symbol bekommt seinen EIGENEN Batch (ein alter
 * Index bringt ~100 Jahres-Docs mit, das 500-Ops-Limit gilt je Batch), und 60
 * Yahoo-Abrufe bleiben klar unter den 540 s Zeitbudget dieser Funktion.
 * Danach läuft die Zahl ohnehin leer: Der Marker verhindert Wiederholungen.
 */

/**
 * Wem fehlt tiefe CHART-Historie? (Befund 09.08., Owner: „der ndx Index
 * liefert keine Daten")
 *
 * Bewusst über den ganzen Katalog und ohne jede Handelbarkeits-Prüfung:
 * `^NDX` ist nicht handelbar, wird aber angezeigt und angeklickt — genau
 * solche Symbole hatten vorher gar keinen Schreiber für ihre Chart-Daten.
 * Wer nicht handelbar ist, braucht trotzdem ein Chart.
 *
 * `stand` bildet Symbol → `deepBackfillV` ab (fehlend = nie geholt).
 */
export function chartHistorieFehlt(
  katalog: readonly string[],
  stand: ReadonlyMap<string, unknown>,
): string[] {
  return katalog.filter((sym) => stand.get(sym) !== DEEP_BACKFILL_V);
}

/** Zeitreihe eines Symbols aus den Jahres-Dokumenten zusammensetzen. */
function closesAusJahren(jahre: Array<Record<string, { close?: number }>>): number[] {
  const nachDatum = new Map<string, number>();
  for (const jahr of jahre) {
    for (const [datum, ohlc] of Object.entries(jahr)) {
      const c = ohlc?.close;
      if (typeof c === 'number' && Number.isFinite(c) && c > 0) nachDatum.set(datum, c);
    }
  }
  return [...nachDatum.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, c]) => c);
}

/** Tages-Closes eines Symbols laden (nur Reads, kein Netz). */
async function ladeCloses(symbol: string): Promise<number[]> {
  const db = getFirestore();
  const snap = await db.collection('market').doc(symbol).collection('ohlcDaily').get();
  if (snap.empty) return [];
  return closesAusJahren(snap.docs.map((d) => (d.get('days') ?? {}) as Record<string, { close?: number }>));
}

export interface MomentumRunResult {
  ranked: number;
  marktOffen: boolean;
  rebalanced: boolean;
  orders: number;
  equity: number;
  backfilled: number;
  /** Echte Paper-Wallets im Momentum-Modus, die rebalanciert wurden. */
  echteKonten: number;
  /** Dort tatsächlich ausgeführte Orders. */
  echteOrders: number;
}

/**
 * Kandidaten fürs RANKING: Katalog ∪ Alpaca-Universum (Task 123).
 *
 * Pur, damit die Vereinigungsregel testbar ist. Ein leeres Universum (Sync
 * lief nie, Firestore-Fehler — `ladeUniversumSymbole` liefert dann die leere
 * Menge) heißt: exakt der Katalog, exakt das bisherige Verhalten. Ein
 * Lesefehler kann die Rangliste also nur auf den alten Stand SCHRUMPFEN,
 * nie verfälschen.
 */
export function rankingKandidaten(
  katalog: readonly string[],
  universum: ReadonlySet<string>,
): string[] {
  if (universum.size === 0) return [...katalog];
  return [...new Set([...katalog, ...universum])];
}

export async function runMomentum(now = new Date()): Promise<MomentumRunResult> {
  const db = getFirestore();
  const katalog = allSymbols();
  /* Owner-Frage 11.08.: „Können wir nicht einfach alle verfügbaren
   * Alpaca-Symbole in die Beobachtung nehmen?" — hier ist die Antwort
   * eingelöst (Task 123): Die Rangliste sucht den stärksten Trend nicht
   * mehr unter 166 handverlesenen, sondern zusätzlich unter allen
   * broker-verifizierten Papieren des täglichen Universum-Syncs. NUR die
   * Rangliste: Die 5-Minuten-Kursversorgung wählt weiterhin eine begrenzte
   * Menge (selectScanSymbols) — jetzt aus dem großen Pool. Die Kosten
   * trägt der Lauf: ~560 Spark-Chunks laufen mit `mitGrenze(8)` in unter
   * einer Minute, weit unter den 540 s dieser Funktion. */
  const kandidaten = rankingKandidaten(katalog, await ladeUniversumSymbole());

  // ── 1. Historie für ALLE Kandidaten holen ─────────────────────────────────
  // Ein Spark-Bündel (20 Symbole je Request) statt Firestore-Lesungen plus
  // rotierendem Nachholen von 20 Symbolen pro TAG. Der alte Weg hätte für
  // den ersten vollständigen Ranglisten-Lauf rund neun Tage gebraucht —
  // solange rankte das System nur die Handvoll Symbole, die zufällig schon
  // Historie hatte, und „breit bewerten" war bloß eine Absicht.
  // Wer hier fehlt, ist für das RANKING zu dünn belegt. Das ist eine andere
  // Frage als „wem fehlt Chart-Historie" — siehe Befund unten in Schritt 2;
  // die Liste der Ranking-Lücken wird deshalb bewusst nicht mehr geführt.
  const closesMap = new Map<string, number[]>();
  try {
    const batchCloses = await getSparkDailyCloses(kandidaten);
    for (const sym of kandidaten) {
      const closes = batchCloses.get(sym);
      if (closes && closes.length >= MOMENTUM_DEFAULTS.minBars) closesMap.set(sym, closes);
    }
  } catch (err) {
    // Kein Ranking aus halben Daten: Fällt Yahoo aus, wird auf die
    // gespeicherte Historie zurückgefallen statt auf eine Rangliste aus
    // Zufallssymbolen. Eine Rangliste, die nur die Hälfte des Katalogs kennt,
    // sieht genauso aus wie eine richtige — und ist trotzdem falsch.
    //
    // Der Rückfall bleibt bewusst beim KATALOG (Task 123): ohlcDaily gibt es
    // nur für Katalog-Symbole; die Universums-Kandidaten dort abzufragen
    // wären ~11.000 Firestore-Reads mit leeren Antworten. Bei Yahoo-Ausfall
    // schrumpft die Rangliste an diesem Tag also ehrlich auf den Katalog.
    logger.warn('Momentum: Spark-Bündel fehlgeschlagen — Rückfall auf ohlcDaily (nur Katalog)', err);
    closesMap.clear();
    for (const sym of katalog) {
      const closes = await ladeCloses(sym);
      if (closes.length >= MOMENTUM_DEFAULTS.minBars) closesMap.set(sym, closes);
    }
  }

  // ── 2. Tiefe Chart-Historie rotierend nachziehen ──────────────────────────
  // Das Ranking braucht diese Docs nicht mehr (s. o.), die CHARTS schon:
  // ohlcDaily hält die volle OHLCV-Historie fürs nahtlose Rausscrollen, Spark
  // liefert nur Closes. Rotierend statt „immer die ersten N", damit Symbole,
  // deren Fetch dauerhaft scheitert, nicht für immer den Kopf der Schlange
  // blockieren (dieselbe Falle wie bei der Intraday-Bewertung am 27.07.).
  //
  // BEFUND 09.08. (Owner: „der ndx Index liefert keine Daten"): Hier stand
  // `fehlend` — also die Symbole, für die das Spark-Bündel zu wenig Closes
  // FÜRS RANKING lieferte. Gebraucht wird aber, wer keine CHART-Historie hat.
  // Das sind zwei verschiedene Fragen, und bei Indizes fallen sie auseinander:
  // Spark liefert `^NDX` 251 Closes (live geprüft), der Index war also nie
  // „fehlend" und bekam nie ein ohlcDaily-Doc. Gleichzeitig ist er nicht
  // handelbar (`isTradable` schließt alles mit `^` aus), weshalb ihn auch der
  // Scan nie anfasst — der einzige andere Schreiber. Ergebnis: leeres Chart
  // bei sichtbarem Kurs, denn die Kachel hängt am Spark-Bündel.
  //
  // Jetzt entscheidet der Marker, den auch der Scan setzt (`deepBackfillV`),
  // und beide Schreiber arbeiten damit auf demselben Stand statt aneinander
  // vorbei. Ein Lauf liest dafür einmal die market-Sammlung (~166 Docs).
  let chartLuecken: string[] = [];
  try {
    /* `.select(…)` statt des ganzen Dokuments (Audit-Befund 11.08.).
     *
     * Gebraucht wird EIN Feld. Geholt wurde bis dahin alles, und ein
     * `market/{sym}`-Dokument trägt `forecast.points`,
     * `forecastIntraday.points`, `news`, `lastSignal` und `quote` — bei 166
     * Symbolen unauffällig, beim Alpaca-Universum nicht mehr: rund 10.000
     * Dokumente à ~10 KB sind ~100 MB in einem Rutsch, bei 512 MiB
     * Funktionsspeicher.
     *
     * Der Ausfall wäre still: OOM-Kill des Laufs ⇒ `meta/momentum.top` bleibt
     * auf dem Vorabend stehen ⇒ `collectScanSymbols` wählt am nächsten Tag
     * nach einer veralteten Rangliste, ohne dass irgendwo „Ranking ist alt"
     * steht. */
    const marktDocs = await db.collection('market').select('deepBackfillV').get();
    const stand = new Map(marktDocs.docs.map((doc) => [doc.id, doc.get('deepBackfillV') as unknown]));
    // Bewusst KATALOG, nicht Kandidaten (Task 123): Tiefe Chart-Historie je
    // Universums-Symbol wären ~11.000 × ~100 Jahres-Docs — die Charts der
    // App zeigen den Katalog; Universums-Symbole bekommen ihre Daten erst,
    // wenn sie über Watchlist/Position in den Scan aufsteigen.
    chartLuecken = chartHistorieFehlt(katalog, stand);
  } catch (err) {
    // Kein Backfill ist besser als ein Backfill über den ganzen Katalog:
    // Ohne den Stand wüssten wir nicht, wer ihn schon hat, und würden 20
    // Symbole je Lauf sinnlos neu holen.
    logger.warn('Momentum: Backfill-Stand nicht lesbar — Nachziehen übersprungen', err);
  }

  let backfilled = 0;
  if (chartLuecken.length > 0) {
    const stateRef = db.doc('meta/momentum');
    const cursor = ((await stateRef.get()).get('backfillCursor') as number | undefined) ?? 0;
    for (let n = 0; n < Math.min(BACKFILL_PRO_LAUF, chartLuecken.length); n++) {
      const sym = chartLuecken[(cursor + n) % chartLuecken.length]!;
      try {
        const deep = await getDeepDailyBars(sym);
        if (deep.length === 0) continue;
        const batch = db.batch();
        const ref = db.collection('market').doc(sym);
        for (const [jahr, tage] of chunkBarsByYear(deep)) {
          batch.set(ref.collection('ohlcDaily').doc(jahr), { days: tage, updatedAt: now.toISOString() }, { merge: true });
        }
        batch.set(ref, { deepBackfillV: DEEP_BACKFILL_V, deepBackfilledAt: now.toISOString() }, { merge: true });
        await batch.commit();
        backfilled++;
        const closes = deep.map((b) => b.close).filter((c) => c > 0);
        if (closes.length >= MOMENTUM_DEFAULTS.minBars) closesMap.set(sym, closes);
      } catch (err) {
        logger.warn(`Momentum-Backfill ${sym} fehlgeschlagen`, err);
      }
    }
    await stateRef.set(
      { backfillCursor: (cursor + BACKFILL_PRO_LAUF) % Math.max(1, chartLuecken.length) },
      { merge: true },
    );
  }

  // ── 3. Ranking + Marktfilter ──────────────────────────────────────────────
  // Bewertet wird der GANZE Katalog, gekauft nur, was es zu kaufen gibt
  // (Befund 28.07.): Ohne diesen Filter landeten ^N225 und ^GSPC im
  // Zielportfolio — Zahlen, die kein Broker verkauft. Das Ranking selbst
  // bleibt vollständig, weil es als Marktbild wertvoll ist.
  const rankedAlle: RankedSymbol[] = rankMomentum(closesMap);
  const ranked = rankedAlle.filter((r) => isTradable(r.symbol));
  const indexCloses = closesMap.get(MARKET_INDEX) ?? (await ladeCloses(MARKET_INDEX));
  // Der Marktfilter läuft bewusst über den nicht handelbaren ^GSPC: Als
  // SIGNAL ist er das breiteste verfügbare US-Bild, gekauft wird er nie.
  const marktOffen = marketFilterPasses(indexCloses);

  /* Qualitätsfilter (Befund 05.10.): keine Hebel-/Inverse-Produkte, keine
   * Penny-Stocks, keine dünn gehandelten Titel aus dem Universum. Wer fällt,
   * wird durch den Nächstbesten ERSETZT — das Ziel bleibt voll. Scheitert
   * die Prüfung selbst, gilt nur der Katalog (lieber bekannte Namen als
   * ungeprüfte Exoten), nie ein leeres Ziel. */
  const katalogSet = new Set(katalog);
  let urteile: Awaited<ReturnType<typeof qualitaetsUrteile>>;
  try {
    urteile = await qualitaetsUrteile(ranked, katalogSet, closesMap);
  } catch (err) {
    logger.warn('Momentum: Qualitätsprüfung fehlgeschlagen — Ziel nur aus dem Katalog', err);
    urteile = { mangel: (s) => (katalogSet.has(s) ? null : 'keine_daten'), geprueft: new Map(), unsicher: true };
  }
  /* Datenausfall (Prüfbefund 05.10.): Ohne Namen oder ohne einen einzigen
   * Umsatz-Abruf ist „verworfen" kein Befund, sondern eine Lücke. Fiele das
   * auf einen Rebalance-Tag, verkaufte `rebalanceOrders` gestern noch gültige
   * Titel — Kosten für nichts. Deshalb setzt heute JEDES Rebalancing aus
   * (nicht gestempelt, morgen erneut); die Rangliste wird trotzdem geführt. */
  const aussetzen = urteile.unsicher;
  if (aussetzen) logger.warn('Momentum: Qualitätsdaten fehlen — Rebalancing heute ausgesetzt');
  const rankedQ = filtereRangliste(ranked, urteile.mangel).zugelassen;
  const verworfenKopf = [...urteile.geprueft].filter(([, g]) => g !== null) as Array<[string, QualitaetsGrund]>;
  const ziel = targetPortfolio(rankedQ, marktOffen, MOMENTUM_TOP_N);

  /* ── Marktbreite (Owner 18.08.) — MESSUNG, kein Tor ────────────────────
   *
   * Das Ranking oben hat für den ganzen Katalog schon einen 12-1-Score
   * gerechnet. Der Anteil der positiven Scores ist damit gratis — und er
   * beantwortet eine Frage, die die Regime-Ampel bauartbedingt nicht
   * beantworten kann: Trägt die Mehrheit der Titel den Anstieg, oder ein
   * halbes Dutzend Schwergewichte?
   *
   * Sie greift NICHT in `regime.state` ein. An dem hängen fünf Mechanismen,
   * darunter seit dem 17.08. die Trendstimme — ein neuer Eingang würde alle
   * fünf gleichzeitig verstellen (siehe shared/src/marktbreite.ts). Erst
   * messen, dann entscheiden, und dann auf den Größen-Regler statt auf den
   * Schalter. */
  const breite = messeBreite(rankedAlle.map((r) => r.score));

  // ── 4. Schattendepot ──────────────────────────────────────────────────────
  const bookRef = db.doc('meta/momentumBook');
  const bookSnap = await bookRef.get();
  const gelesen = bookSnap.get('book') as MomentumBook | undefined;
  let book = gelesen ?? emptyMomentumBook(MOMENTUM_START_BALANCE, now);
  /* Task 36: Ein Buch, dessen Bilanz nicht aufgeht, hat Geld erfunden —
   * jede Zahl daraus (Depotwert, Trades, „gehalten") wäre Fiktion. Es wird
   * unverändert archiviert (write-once je Tag, für die Nachprüfung) und
   * das Schattendepot startet neu. Sofort gespeichert, nicht erst am
   * Rebalance-Tag: Sonst archivierte jeder ausgesetzte Lauf erneut. */
  let neustart: { am: string; grund: string } | null = null;
  /* Scheitert das Archivieren (anders als „gibt es schon"), wird das alte
   * Buch NICHT überschrieben (Red-Team 31.10.): Es wäre der einzige Beleg.
   * Der Lauf rechnet dann mit einem leeren Buch weiter, schreibt es aber
   * nicht — morgen neuer Versuch. */
  let buchSchreiben = true;
  if (gelesen !== undefined && !momentumBuchStimmig(gelesen)) {
    const grund = typeof gelesen.startkapital === 'number' ? 'bilanz' : 'ohne_bilanz';
    buchSchreiben = await db
      .doc(`meta/momentumBookAlt-${now.toISOString().slice(0, 10)}`)
      .create({ book: gelesen, grund, archiviertAm: now.toISOString() })
      .then(() => true)
      .catch((err: unknown) => {
        if ((err as { code?: number }).code === 6) return true;
        logger.warn('Momentum-Buch nicht archiviert — altes Buch bleibt unangetastet', err);
        return false;
      });
    logger.warn(`Momentum-Schattenbuch: Bilanz geht nicht auf (${grund}) — Neustart${buchSchreiben ? '' : ' (ungespeichert)'}`);
    book = emptyMomentumBook(MOMENTUM_START_BALANCE, now);
    neustart = { am: now.toISOString(), grund };
    if (buchSchreiben) await bookRef.set({ book, updatedAt: now.toISOString(), neustart });
  }

  // Preise: letzter bekannter Close je Symbol — dieselbe Quelle wie das
  // Ranking, damit Bewertung und Entscheidung nicht auseinanderlaufen.
  const preise = new Map<string, number>();
  for (const [sym, closes] of closesMap) {
    const p = closes[closes.length - 1];
    if (p !== undefined && p > 0) preise.set(sym, p);
  }

  const faellig = !aussetzen && istRebalanceFaellig(book.lastRebalance, now);
  let orders: ReturnType<typeof rebalanceOrders> = [];
  if (faellig) {
    const equity = momentumEquity(book, preise);
    orders = rebalanceOrders(new Set(Object.keys(book.holdings)), ziel, equity);
    // Nachschub (Owner 20.08.): gehaltene Zielpositionen zurück ans
    // Zielgewicht — der Schatten misst mit derselben Mechanik wie die
    // echten Konten, sonst belegt er eine Strategie, die niemand fährt.
    const werte = new Map<string, number>();
    for (const [sym, h] of Object.entries(book.holdings)) {
      const p = preise.get(sym);
      if (p !== undefined && p > 0) werte.set(sym, h.qty * p);
    }
    orders = [...orders, ...nachschubOrders(werte, ziel, equity)];
    // Ohne Kurs keine Order: Ein Kauf zum Einstand eines fremden Symbols
    // wäre erfunden, und erfundene Trades machen die ganze Auswertung wertlos.
    orders = orders.filter((o) => o.side === 'sell' || preise.has(o.symbol));
    if (orders.length > 0) {
      book = applyMomentumOrders({
        book,
        orders,
        preise,
        feeRate: (sym) => feeRateForClass(classify(sym)),
        fractional: (sym) => classify(sym) === 'crypto',
        now,
      });
    } else {
      book = { ...book, lastRebalance: now.toISOString() };
    }
    /* OHNE merge (Task 36): merge mischt verschachtelte Maps — ein in
     * `holdings` gelöschtes (verkauftes) Symbol bliebe in Firestore
     * stehen, während sein Erlös schon im Bargeld liegt. Das Buch ist ein
     * Ganzes und wird als Ganzes ersetzt; `neustart` wird mitgetragen. */
    const neustartAlt = bookSnap.get('neustart') as { am: string; grund: string } | undefined;
    if (buchSchreiben) await bookRef.set({
      book,
      updatedAt: now.toISOString(),
      ...(neustart ?? neustartAlt ? { neustart: neustart ?? neustartAlt } : {}),
    });
  }

  const equity = momentumEquity(book, preise);

  // ── 5. Echte Wallets im Momentum-Modus ────────────────────────────────────
  const echte = aussetzen ? { konten: 0, orders: 0 } : await rebalanceMomentumUsers(ziel, preise, now);
  // ── 5b. Sockel aller übrigen Wallets ──────────────────────────────────────
  // Seit 02.01.2027 der S&P-500-Fonds, unabhängig von Rangliste, Marktfilter
  // und Qualitätsdaten (`shared/src/sockel.ts`).
  const sockel = await rebalanceCoreSleeve(SOCKEL_ZIEL, preise, now);
  // ── 5c. Positionierungs-Messung (Schatten, 04.08.) ────────────────────────
  // Hier und nicht im 5-Minuten-Scan: Positionierung ändert sich nicht im
  // Minutentakt sinnvoll, und der tägliche Rhythmus liefert nebenbei den
  // 24-h-Abstand, den die OI-Änderung braucht. Kostet einen Request am Tag.
  // Positionierung bleibt Katalog-Sache (Task 123): Sie kostet einen
  // API-Request je gemessenem Symbol — über 11.000 Kandidaten wäre das
  // ein eigener Kostenposten ohne Beleg, dass die Zahl dort etwas trägt.
  const positionierung = await messePositionierung(katalog, now);

  // Tages-Protokoll: Ranking-Spitze, Filter-Zustand, Depotwert. Das ist die
  // Datengrundlage, aus der sich später beurteilen lässt, ob die Strategie
  // die laufende schlägt — und der einzige Weg, das ohne echtes Geld zu tun.
  await db.doc('meta/momentum').set(
    {
      at: now.toISOString(),
      date: now.toISOString().slice(0, 10),
      ranked: ranked.length,
      universum: kandidaten.length,
      marktOffen,
      /* Marktbreite (18.08.) — steht neben `marktOffen`, damit beide
       * Sichten auf denselben Markt nebeneinander lesbar sind: der
       * Index-Filter (Durchschnitt) und die Verteilung dahinter. */
      breite,
      // Die GEFILTERTE Spitze: Sie speist auch die Scan-Symbole und die
      // KI-Stimme — ein Exot, den der Sockel nicht kauft, soll dort auch
      // nicht als Kandidat auftauchen.
      top: rankedQ.slice(0, MOMENTUM_TOP_N).map((r) => ({ symbol: r.symbol, score: r.score })),
      /* Was der Qualitätsfilter verworfen hat (05.10.) — ohne diese Zahl
       * sähe ein Filter, der alles verwirft, aus wie ein Markt ohne
       * Universums-Kandidaten. */
      qualitaet: {
        geprueft: urteile.geprueft.size,
        verworfen: verworfenKopf.length,
        gruende: verworfenKopf.reduce<Record<string, number>>((acc, [, g]) => ({ ...acc, [g]: (acc[g] ?? 0) + 1 }), {}),
        beispiele: verworfenKopf.slice(0, 12).map(([sym, g]) => `${sym}:${g}`),
      },
      ziel: ziel.map((z) => z.symbol),
      // Für den Morgenlauf (`momentumAusfuehrung`): das vollständige Ziel samt
      // Gewichten. Bei Datenausfall NICHT überschrieben — der Morgenlauf soll
      // nicht mit einem Notfall-Ziel Titel verkaufen.
      ...(aussetzen ? {} : { zielGewichte: ziel, zielAt: now.toISOString() }),
      ausgesetzt: aussetzen,
      gehalten: Object.keys(book.holdings).sort(),
      equity,
      trades: book.pnls.length,
      // Ab wann der Depotwert zählt — nach einem Neustart (Task 36) wäre
      // „25.000 $" ohne Datum nicht vom ersten Tag zu unterscheiden.
      seit: book.startedAt,
      rebalanced: faellig,
      backfilled,
      // Bezogen auf die KANDIDATEN: Beim vollen Universum ist eine große
      // Zahl hier normal (Neuemissionen ohne 12-Monats-Historie, tote
      // Yahoo-Symbole) — sie misst Abdeckung, nicht Fehler.
      fehlendeHistorie: Math.max(0, kandidaten.length - closesMap.size),
      // Echte Konten im Momentum-Modus — getrennt vom Schattendepot, damit
      // sichtbar bleibt, ob überhaupt jemand die Strategie scharf hat.
      echteKonten: echte.konten,
      echteOrders: echte.orders,
      // Kern-Satellit: Wie viele Konfluenz-Konten einen Sockel führen. Steht
      // hier 0, während Nutzer corePct gesetzt haben, hat der Takt oder ein
      // Tor geklemmt — ohne die Zahl wäre das nicht von „nichts zu tun"
      // unterscheidbar.
      sockelKonten: sockel.konten,
      sockelOrders: sockel.orders,
      // Positionierungs-Abdeckung. Ohne diese Zahl ließe sich ein toter
      // Feed nicht von einem ereignislosen Markt unterscheiden — genau die
      // Verwechslung, gegen die beim News-Veto `newsFetched` steht.
      positionierung,
    },
    { merge: true },
  );

  logger.info(
    `momentumRun: ${ranked.length}/${kandidaten.length} bewertbar, Filter ${marktOffen ? 'offen' : 'ZU'}, ` +
      `${faellig ? `${orders.length} Order(s)` : 'kein Rebalancing'}, Equity ${equity}`,
  );

  return {
    ranked: ranked.length,
    marktOffen,
    rebalanced: faellig,
    orders: orders.length,
    equity,
    backfilled,
    echteKonten: echte.konten,
    echteOrders: echte.orders,
  };
}

/**
 * Was den Kauf des Sockel-Fonds heute verhindert — VOR dem ersten Verkauf
 * geprüft (Red-Team 02.01.2027, M3). Ohne diese Prüfung verkaufte der Lauf
 * erst alles und stellte dann fest, dass er nicht kaufen darf: 60 % des
 * Kontos in Bargeld, bei einer Handposition im selben Fonds für immer. Ein
 * vertagter Zieltausch ist kein verhinderter Ausstieg — Stops und Notbremse
 * der alten Titel laufen weiter.
 */
export function sockelHindernis(
  ziel: readonly TargetPosition[],
  positionen: ReadonlyMap<string, Pick<Position, 'core' | 'side'>>,
  arbeitend: ReadonlySet<string>,
  vermerk: unknown,
  einstiegSperre: string | null,
  now: Date,
): string | null {
  if (einstiegSperre !== null) return einstiegSperre;
  for (const { symbol } of ziel) {
    const p = positionen.get(symbol);
    if (p !== undefined && (p.core !== true || p.side === 'short')) return `${symbol}_anderweitig_gehalten`;
    if (arbeitend.has(symbol)) return `${symbol}_order_laeuft`;
    if (symbolSperreAusVermerk(vermerk, symbol, now)) return `${symbol}_abgleich`;
  }
  return null;
}

/**
 * Nachkauf-Schwelle des Sockels. Das Band der Rangliste (25 %) war für acht
 * Titel gedacht; bei EINEM Fonds ließe es bis zu 15 % des Kontos brach liegen.
 */
export const SOCKEL_NACHSCHUB_TOLERANZ = 0.05;

/**
 * Konto-Tore für Momentum und Sockel: Die PDT-Bremse gilt hier nicht (ein
 * Kauf plant keinen Daytrade), und ein Echtgeld-Konto darf nur VERKAUFEN
 * (02.01.2027) — vorher übersprangen beide Läufe es ganz.
 */
export function torFuer<T extends { handel: string | null; einstieg: string | null }>(
  tore: T,
  echtgeld: boolean,
): Omit<T, 'einstieg'> & { einstieg: string | null } {
  if (echtgeld) return { ...tore, einstieg: 'live_verriegelt' };
  return tore.einstieg === 'pdt_schutz' ? { ...tore, einstieg: null } : tore;
}

/** Vom freien Bargeld höchstens dieser Anteil — Luft für Kursbewegung und Gebühr. */
export const SOCKEL_BARGELD_ANTEIL = 0.99;

/** So lange bleibt ein Rebalancing fällig, dessen Verkäufe nicht gehen konnten. */
export const VERKAUF_OFFEN_MAX_TAGE = 3;

/** Seit wann warten Verkäufe (ISO)? `null`, sobald keiner mehr offen ist. */
export function verkaufOffenSeit(bisher: unknown, offen: number, jetzt: Date): string | null {
  if (offen <= 0) return null;
  return typeof bisher === 'string' && Number.isFinite(Date.parse(bisher)) ? bisher : jetzt.toISOString();
}

/**
 * Rebalancing fällig lassen, weil Verkäufe warten? Nur für wenige Tage
 * (Red-Team 02.01.2027): Ein delisteter Titel bekommt NIE wieder einen Kurs —
 * ohne Grenze liefe das wöchentliche Rebalancing ab da jeden Tag, mit neuen
 * Käufen und Gebühren. Danach gilt der normale Takt, und es steht im Log.
 */
export function verkaufAufschieben(seit: string | null, jetzt: Date, uid = ''): boolean {
  if (seit === null) return false;
  if (jetzt.getTime() - Date.parse(seit) < VERKAUF_OFFEN_MAX_TAGE * 86_400_000) return true;
  logger.error(`Rebalancing ${uid}: Verkäufe seit ${seit} nicht möglich (kein Kurs oder Broker nicht lesbar) — bitte prüfen`);
  return false;
}

/**
 * Verkaufskurs ohne Erfindung (02.01.2027). Bis dahin galt bei fehlendem Kurs
 * der EINSTAND: Ein Konto ohne Broker buchte damit einen Verkauf ohne
 * Gewinn und Verlust — ein Minus von 22 % verschwand spurlos. Jetzt: Kurs aus
 * dem Lauf, sonst einzeln nachgeholt. Fehlt er immer noch, verkauft nur, wer
 * einen Broker hat (dort zählt der echte Fill); sonst bleibt die Position bis
 * zum nächsten Lauf stehen.
 */
export async function verkaufsPreis(
  symbol: string,
  einstand: number | undefined,
  preise: ReadonlyMap<string, number>,
  hatBroker: boolean,
  hole: (s: readonly string[]) => Promise<ReadonlyMap<string, { price: number }>> = (x) => getSparkBatch([...x]),
): Promise<number | null> {
  const direkt = preise.get(symbol);
  if (direkt !== undefined && direkt > 0) return direkt;
  const nach = (await hole([symbol]).catch(() => null))?.get(symbol)?.price;
  if (nach !== undefined && nach > 0) return nach;
  if (hatBroker && einstand !== undefined && einstand > 0) return einstand;
  logger.warn(`Verkauf ${symbol}: kein Kurs — nicht zum Einstand gebucht, nächster Lauf versucht es erneut`);
  return null;
}

/**
 * Wöchentliches Rebalancing der ECHTEN Paper-Wallets im Momentum-Modus.
 *
 * ── Warum das die ruhige Schicht ist ──────────────────────────────────────
 *
 * Die Konfluenz-Engine hat über 297 Live-Trades 1 774 $ Gebühren erzeugt —
 * das 2,7-Fache ihres Brutto-Ergebnisses. Diese Strategie handelt EINMAL DIE
 * WOCHE und rührt bestehende Zielpositionen nicht an: typisch 0 bis 3 Orders
 * je Konto und Woche statt Dutzender am Tag. Die Reibung fällt damit von der
 * dominierenden Größe auf eine Randnotiz.
 *
 * ── Was hier bewusst FEHLT: Stop-Loss ─────────────────────────────────────
 *
 * Momentum-Positionen bekommen keine Stops, und das ist keine Nachlässigkeit.
 * Die Strategie lebt davon, Gewinner laufen zu lassen und Verlierer beim
 * nächsten Rebalancing aus der Rangliste fallen zu sehen. Ein enger Stop
 * würde sie systematisch an genau den Rücksetzern ausstoppen, über die
 * hinweg sie ihre Rendite verdient — er machte aus der Strategie eine
 * andere, schlechtere.
 *
 * Was bleibt: der SMA200-Marktfilter (in einem Abwärtsmarkt ist das
 * Zielportfolio leer, das Konto geht in Cash) und der Margin-Call im
 * 1-Minuten-Puls. Der ist kein Strategie-Stop, sondern eine Solvenzgrenze.
 *
 * ── Warum die Kaufreihenfolge zählt ───────────────────────────────────────
 *
 * `rebalanceOrders` liefert Verkäufe zuerst, und die Schleife hält diese
 * Reihenfolge ein: Erst das Cash freimachen, dann kaufen. Andersherum
 * scheiterten die Käufe an `zu_wenig_cash`, obwohl das Geld eine Zeile
 * später da gewesen wäre — ein Fehler, der nur bei vollem Depot auftritt
 * und deshalb im Test leicht durchrutscht.
 */
async function rebalanceMomentumUsers(
  ziel: TargetPosition[],
  preise: ReadonlyMap<string, number>,
  now: Date,
  /** Morgenlauf: nur Konten MIT Broker (die ohne erledigt der Abendlauf). */
  nurBroker = false,
): Promise<{ konten: number; orders: number }> {
  const db = getFirestore();
  /* Lauf-Kennung fuer das Order-Routing (M13): ein Lauf JE TAG.
   *
   * Das Praefix ist nicht Zierde: Momentum-Depot und Kern-Sockel koennen am
   * selben Tag dasselbe Symbol mit derselben Menge kaufen. Ohne getrennte
   * Praefixe traegen beide Orders dieselbe `client_order_id`, und Alpaca
   * wiese die zweite als Duplikat ab — der Sockel bliebe still. */
  const laufId = `mom-${now.toISOString().slice(0, 10)}`;
  // Einmal je Lauf: Ist der US-Aktienmarkt offen? (s. `rebalanceJetzt`)
  const aktienOffen = offenMitUhr('SPY', now, await boersenOffen(now.getTime()));
  const users = await db
    .collection('users')
    .where('settings.strategy.engine.mode', '==', 'momentum')
    .get();

  let konten = 0;
  let orderSumme = 0;

  for (const userDoc of users.docs) {
    try {
      const roh = userDoc.get('settings.strategy') as Strategy | undefined;
      if (!roh || !isStrategy(roh)) continue;
      if (roh.engine.running !== true) continue;
      // Dieselben Tore wie im Scan: nicht freigeschaltete Konten handeln
      // nicht; Echtgeld darf verkaufen, aber nichts eröffnen (`torFuer`).
      if (!mayTrade(userDoc.data())) continue;
      // Konto mit Broker? Entscheidet über Zeitpunkt (s. `rebalanceJetzt`) und
      // darüber, welcher der beiden Läufe zuständig ist.
      const hatBroker = (await brokerVerbindungLesend(userDoc.id)) !== null;
      if (nurBroker && !hatBroker) continue;
      const clamped = clampStrategyRisk(structuredClone(roh));

      /* Dieselben Konto-Tore wie Scan und Handeingabe (Audit 13.08., H2):
       * Bis dahin kannte dieser Pfad weder Notbremse noch Abgleich-Sperre —
       * ein Konto, das der Scan längst gesperrt hatte, wurde hier trotzdem
       * rebalanciert. Reset sperrt den ganzen Lauf (Buchführung); Bremse und
       * Drift sperren nur KÄUFE — Verkäufe des Rebalancings laufen weiter,
       * ein Ausstieg darf nie an einer Sperre scheitern. */
      const toreRoh = kontoTore(userDoc, clamped, now);
      /* Die PDT-Bremse gilt hier nicht (Prüfbefund 05.10.): Momentum und
       * Sockel halten über Wochen, ein Kauf hier plant keinen Daytrade. */
      const tore = torFuer(toreRoh, await nurAusstiege(userDoc.id, roh));
      if (tore.handel) {
        logger.info(`Momentum-Rebalancing ${userDoc.id}: übersprungen — ${tore.handel}`);
        continue;
      }

      const stateRef = userDoc.ref.collection('meta').doc('momentum');
      const lastRebalance = (await stateRef.get()).get('lastRebalance') as string | undefined;
      if (!istRebalanceFaellig(lastRebalance ?? null, now)) continue;
      if (!rebalanceJetzt(hatBroker, aktienOffen)) {
        logger.info(`Momentum-Rebalancing ${userDoc.id}: Börse zu — verschoben, nicht gestempelt`);
        continue;
      }

      const posSnap = await userDoc.ref.collection('positions').get();
      const gehalten = new Map<string, Position>(
        posSnap.docs.map((d) => [d.id, d.data() as Position]),
      );
      const cash = (userDoc.get('wallet.paperBalance') as number | undefined) ?? 0;
      let equity = cash;
      // `positionValue` statt `qty × Kurs` (Audit-Befund 11.08.): Für einen
      // Short ist der Marktwert das falsche Vorzeichen — siehe die
      // Begründung an der zweiten Stelle weiter unten.
      for (const [sym, pos] of gehalten) {
        equity += positionValue(pos, preise.get(sym) ?? null);
      }
      if (!(equity > 0)) continue;

      // Nachschub (Owner 20.08.): gehaltene Zielpositionen zurück ans
      // Zielgewicht. Ohne ihn blieben anteilig ausgeführte Erstkäufe für
      // immer klein und wachsende Equity vergrößerte nur den Bargeld-Rest.
      const werte = new Map<string, number>();
      for (const [sym, pos] of gehalten) {
        const p = preise.get(sym);
        if (pos.side !== 'short' && p !== undefined && p > 0) {
          werte.set(sym, positionValue(pos, p));
        }
      }
      const orders = [
        ...rebalanceOrders(new Set(gehalten.keys()), ziel, equity),
        ...nachschubOrders(werte, ziel, equity),
      ]
        // Ohne Kurs kein Kauf — ein erfundener Einstand macht die ganze
        // Auswertung wertlos. Verkäufe brauchen keinen: Sie schließen zum
        // Kurs, den der Broker ohnehin bekommt.
        .filter((o) => o.side === 'sell' || preise.has(o.symbol));

      let ausgefuehrt = 0;
      let versucht = 0;
      // Laufende Positionszahl für das Limit: Verkäufe machen Platz frei,
      // Käufe belegen ihn — in der Reihenfolge, in der die Orders laufen.
      let offenZahl = gehalten.size;
      const posLimit = maxOpenPositions(clamped);
      // Verkäufe, die heute nicht gehen konnten (kein Kurs, Broker nicht
      // lesbar) — dann bleibt das Rebalancing fällig statt eine Woche zu ruhen.
      let verkaufOffen = 0;
      for (const o of orders) {
        const preis = o.side === 'sell'
          ? await verkaufsPreis(o.symbol, gehalten.get(o.symbol)?.avgEntry, preise, hatBroker)
          : preise.get(o.symbol);
        if (!preis || !(preis > 0)) {
          if (o.side === 'sell') verkaufOffen += 1;
          continue;
        }
        const cls = classify(o.symbol);
        if (o.side === 'sell') {
          versucht += 1;
          const r = await executeTrade(
            { uid: userDoc.id, symbol: o.symbol, side: 'sell', price: preis, source: 'engine', riskExit: 'momentum_rebalance', assetClass: cls },
            clamped,
            laufId,
          );
          if (r.executed) {
            ausgefuehrt += 1;
            // Teilausführung: Rest lebt beim Broker weiter, die Position
            // belegt das Limit im selben Lauf also weiter (Naht-Befund
            // 24.08., s. scanMarket.ts-Kommentar beim Risk-Exit).
            if (r.trade?.teilSchluss !== true) offenZahl -= 1;
          }
          if (!r.executed || r.trade?.teilSchluss === true) verkaufOffen += 1; // wie beim Sockel
          continue;
        }
        // Käufe stehen unter den Einstiegs-Toren (H2) und dem Positionslimit
        // des Users — bei den Defaults (Limit 10, Zielportfolio 8) ändert das
        // nichts, ein bewusst enger gestelltes Limit gilt jetzt auch hier.
        // AUSNAHME Positionslimit: Ein Nachschub-Kauf stockt eine BESTEHENDE
        // Position auf — er öffnet nichts und zählt deshalb nicht gegen das
        // Limit; sonst könnte ein volles Depot nie ans Zielgewicht zurück.
        if (tore.einstieg) continue;
        // Symbol-Sperre (Drift-Paket 08.10.): nicht in ein Symbol kaufen, das
        // Buch und Broker verschieden führen — ein Kauf verschmölze beim Broker
        // mit dem Rest, und die Besitzgrenze wäre verwischt.
        if (symbolSperreAusVermerk(userDoc.get('risk.abgleich'), o.symbol, now)) continue;
        const aufstockung = gehalten.has(o.symbol);
        if (!aufstockung && offenZahl >= posLimit) continue;
        const fractional = cls === 'crypto';
        const roheMenge = (o.notional ?? 0) / preis;
        const qty = fractional ? Math.floor(roheMenge * 1e6) / 1e6 : Math.floor(roheMenge);
        if (qty < (fractional ? 1e-6 : 1)) continue;
        versucht += 1;
        const r = await executeTrade(
          {
            uid: userDoc.id,
            symbol: o.symbol,
            side: 'buy',
            price: preis,
            qty,
            source: 'engine',
            assetClass: cls,
            // Aufstockung ausdrücklich markieren — ohne das Flag lehnt der
            // Buchungspfad den Kauf in die bestehende Position ab
            // (05.08.-Schutz; Red-Team-Befund 20.08.).
            ...(aufstockung ? { aufstockung: true } : {}),
            // Steckbrief fürs Meta-Labeling: Momentum-Käufe lernen getrennt
            bucket: bucketKey({ assetClass: cls, timeframe: 'daily', signature: 'momentum', side: 'long' }),
            signalContext: { typ: 'momentum' },
          },
          clamped,
          laufId,
        );
        if (r.executed) {
          ausgefuehrt += 1;
          if (!aufstockung) offenZahl += 1;
        }
      }

      const offenSeit = verkaufOffenSeit((await stateRef.get()).get('verkaufOffenSeit'), verkaufOffen, now);
      const verkaufWarten = verkaufAufschieben(offenSeit, now, userDoc.id);
      // Der Zeitstempel wird IMMER gesetzt, auch wenn nichts zu tun war.
      // Sonst gälte das Rebalancing als überfällig und liefe täglich neu —
      // bei einem leeren Zielportfolio (Marktfilter zu) wäre das eine
      // Endlosschleife aus Nichts.
      //
      // AUSNAHME (13.08.): Waren Käufe durch ein Einstiegs-Tor gesperrt,
      // bleibt der Stempel stehen — das Tor VERSCHIEBT das Rebalancing auf
      // den nächsten Tageslauf, es streicht es nicht für eine ganze Periode.
      // Die Verkäufe von heute wiederholt der nächste Lauf nicht (die
      // Positionen sind weg); offen bleiben nur die gesperrten Käufe.
      // Dauerhaft gesperrt (Echtgeld) ist kein „morgen wieder": Ohne Stempel
      // würde täglich statt wöchentlich verkauft, was kurz aus der Liste fällt.
      if (tore.einstieg && tore.einstieg !== 'live_verriegelt') {
        await stateRef.set(
          { einstiegGesperrt: tore.einstieg, gesperrtAt: now.toISOString() },
          { merge: true },
        );
        logger.info(`Momentum-Rebalancing ${userDoc.id}: Käufe gesperrt — ${tore.einstieg}`);
      } else if (!verkaufWarten && rebalanceErledigt(versucht, ausgefuehrt)) {
        await stateRef.set(
          { lastRebalance: now.toISOString(), orders: orders.length, executed: ausgefuehrt, einstiegGesperrt: null, verkaufOffenSeit: null },
          { merge: true },
        );
      } else {
        // Versucht, nichts ausgeführt — nächster Lauf erneut (s. `rebalanceErledigt`).
        await stateRef.set(
          { letzterVersuch: now.toISOString(), orders: orders.length, versucht, executed: ausgefuehrt, verkaufOffenSeit: offenSeit },
          { merge: true },
        );
      }
      konten += 1;
      orderSumme += ausgefuehrt;
      if (ausgefuehrt > 0) {
        logger.info(`Momentum-Rebalancing ${userDoc.id}: ${ausgefuehrt}/${orders.length} Order(s)`);
      }
    } catch (err) {
      logger.warn(`Momentum-Rebalancing: User ${userDoc.id} übersprungen`, err);
    }
  }
  return { konten, orders: orderSumme };
}

/**
 * KERN-SATELLIT (Owner-Direktive 04.08.): Sockel-Hülle für Konfluenz-Konten.
 *
 * Anders als `rebalanceMomentumUsers` übernimmt diese Funktion nicht das
 * ganze Wallet, sondern nur den Anteil `engine.corePct`. Die Positionen
 * bekommen `core: true` und sind damit für den 5-Minuten-Scan unsichtbar
 * (Besitzgrenze, siehe Position.core).
 *
 * Warum das gebraucht wurde: Am 04.08. stand der Momentum-Schatten bei
 * +4,0 % seit dem 28.07., die vier aktiven Konten zwischen −3,2 % und
 * −6,3 %. Der Sockel funktionierte also — er hatte nur nie Kapital
 * (`echteKonten: 0`), weil er bis dahin ein Entweder-oder je Wallet war.
 *
 * Drei Sicherungen, die das harmlos machen:
 *  1. **Nur Käufe bis zum Zielgewicht, nie über den Sockel hinaus.** Das
 *     Zielportfolio rechnet auf `equity × corePct/100`, nicht auf die volle
 *     Equity — der aktive Teil behält seinen Anteil.
 *  2. **Verkauft wird ausschließlich aus dem Sockel selbst.** Was die
 *     aktive Engine hält, rührt diese Funktion nicht an; sonst verkaufte
 *     der Sockel Positionen, für die er nie bezahlt hat.
 *  3. **Dieselben Tore wie überall**: Paper-Modus, Freischaltung,
 *     Risiko-Hülle, Wochen-Takt. Seit 02.01.2027 ohne Marktfilter: Das Ziel
 *     ist der S&P-500-Fonds, dauerhaft (`shared/src/sockel.ts`).
 */
export async function rebalanceCoreSleeve(
  ziel: readonly TargetPosition[],
  preise: ReadonlyMap<string, number>,
  now: Date,
  /** Morgenlauf: nur Konten MIT Broker (die ohne erledigt der Abendlauf). */
  nurBroker = false,
): Promise<{ konten: number; orders: number }> {
  const db = getFirestore();
  /** Eigenes Praefix — siehe rebalanceMomentumUsers. */
  const laufId = `core-${now.toISOString().slice(0, 10)}`;
  // Einmal je Lauf: Ist der US-Aktienmarkt offen? (s. `rebalanceJetzt`)
  const aktienOffen = offenMitUhr('SPY', now, await boersenOffen(now.getTime()));
  const users = await db
    .collection('users')
    .where('settings.strategy.engine.running', '==', true)
    .get();

  let konten = 0;
  let orderSumme = 0;

  /* Ohne Kurs des Ziels wird NICHTS umgeschichtet (Prüfbefund 05.10.): Die
   * Verkäufe liefen sonst, der Kauf nicht, und das Konto stünde in Bargeld. */
  const ohneKurs = ziel.filter((z) => !((preise.get(z.symbol) ?? 0) > 0)).map((z) => z.symbol);
  if (ohneKurs.length > 0) {
    logger.warn(`Sockel-Rebalancing: kein Kurs für ${ohneKurs.join(', ')} — heute keine Umschichtung`);
    return { konten, orders: orderSumme };
  }

  for (const userDoc of users.docs) {
    try {
      const roh = userDoc.get('settings.strategy') as Strategy | undefined;
      if (!roh || !isStrategy(roh)) continue;
      // Momentum-Wallets laufen über rebalanceMomentumUsers (ganzes Konto).
      if (roh.engine.mode === 'momentum') continue;
      if (!mayTrade(userDoc.data())) continue;
      // Konto mit Broker? Entscheidet über Zeitpunkt (s. `rebalanceJetzt`) und
      // darüber, welcher der beiden Läufe zuständig ist.
      const hatBroker = (await brokerVerbindungLesend(userDoc.id)) !== null;
      if (nurBroker && !hatBroker) continue;
      const clamped = clampStrategyRisk(structuredClone(roh));
      const anteil = corePct(clamped);

      /* Dieselben Konto-Tore wie oben (Audit 13.08., H2): Genau dieser Pfad
       * war der Anlass — ein per Notbremse gesperrtes Konto bekam am selben
       * Tag Sockel-Käufe bis 60 % der Equity. Verkäufe laufen weiter. */
      const toreRoh = kontoTore(userDoc, clamped, now);
      /* Die PDT-Bremse gilt hier nicht (Prüfbefund 05.10.): Momentum und
       * Sockel halten über Wochen, ein Kauf hier plant keinen Daytrade. */
      const tore = torFuer(toreRoh, await nurAusstiege(userDoc.id, roh));
      if (tore.handel) {
        logger.info(`Sockel-Rebalancing ${userDoc.id}: übersprungen — ${tore.handel}`);
        continue;
      }

      if (anteil <= 0) {
        /* Sockel abgewählt — Bestand ABWICKELN statt verwaisen lassen
         * (Red-Team-Befund 5, 20.08.): Vorher sprang der Lauf hier per
         * continue raus, BEVOR er verkaufen konnte. Die core-Positionen
         * verloren damit Rebalancing und Marktfilter-Exit (riskPulse hält
         * nur die Notbremse −25 %) und zählten in der Kapital-Kachel weiter als
         * „Sockel" — ein aktiv aussehender Sockel, den niemand führt.
         * Nur Verkäufe (nie durch Einstiegs-Tore blockiert), täglich bis
         * leer, kein Wochentakt-Gate: Wer 0 wählt, meint jetzt. */
        const posSnap = await userDoc.ref.collection('positions').get();
        const waisen = posSnap.docs.filter((d) => (d.data() as Position).core === true);
        if (waisen.length === 0) continue;
        let verkauft = 0;
        for (const d of waisen) {
          const pos = d.data() as Position;
          const preis = await verkaufsPreis(d.id, pos.avgEntry, preise, hatBroker);
          if (!preis) continue;
          const r = await executeTrade(
            { uid: userDoc.id, symbol: d.id, side: 'sell', price: preis, source: 'engine', riskExit: 'core_aufloesung', assetClass: classify(d.id) },
            clamped,
            laufId,
          );
          if (r.executed) verkauft += 1;
        }
        if (verkauft > 0) {
          konten += 1;
          orderSumme += verkauft;
          logger.info(`Sockel-Abwicklung ${userDoc.id}: ${verkauft}/${waisen.length} Position(en) aufgelöst (corePct 0)`);
        }
        continue;
      }

      const stateRef = userDoc.ref.collection('meta').doc('coreSleeve');
      const stand = await stateRef.get();
      const lastRebalance = stand.get('lastRebalance') as string | undefined;
      // Neues Ziel ⇒ sofort fällig, auch mitten in der Woche.
      const zielNeu = stand.get('zielVersion') !== SOCKEL_ZIEL_VERSION;
      if (!zielNeu && !istRebalanceFaellig(lastRebalance ?? null, now)) continue;
      if (!rebalanceJetzt(hatBroker, aktienOffen)) {
        logger.info(`Sockel-Rebalancing ${userDoc.id}: Börse zu — verschoben, nicht gestempelt`);
        continue;
      }

      const posSnap = await userDoc.ref.collection('positions').get();
      const alle = new Map<string, Position>(posSnap.docs.map((d) => [d.id, d.data() as Position]));
      const sockel = new Map([...alle].filter(([, p]) => p.core === true));
      // Symbole mit noch arbeitender Einstiegs-Order — das Buch kennt sie
      // nicht, der Broker schon (Red-Team 23.11., M1).
      const arbeitend = await offeneEinstiegsSymbole(userDoc.id);

      const cash = (userDoc.get('wallet.paperBalance') as number | undefined) ?? 0;
      let equity = cash;
      /* `positionValue` statt `qty × Kurs` (Audit-Befund 11.08.).
       *
       * `alle` enthält jede Position des Kontos, auch Shorts — und für einen
       * Short ist der Marktwert das falsche Vorzeichen. Richtig ist die
       * Spiegelung `qty × Einstand + (Einstand − Kurs) × qty`: gebundene
       * Margin plus unrealisierter Gewinn.
       *
       * Beispiel: 5.000 Cash, ein Short über 100 Stück zu 50, Kurs jetzt 60.
       * Wahre Equity 9.000 (der Short liegt 1.000 im Minus), gerechnet wurden
       * 11.000 — 22 % zu hoch. Das Sockel-Budget hängt direkt daran
       * (`equity × anteil / 100`), also kauft der Kern-Satellit 22 % zu groß
       * ein und läuft dann in `zu_wenig_cash`: Die Order fällt ganz aus,
       * statt kleiner zu werden. Bei einem gewinnbringenden Short kippt das
       * Vorzeichen und der Sockel bleibt zu klein.
       *
       * Dieselbe Formel-Dopplung wie bei `shadowEquity` einen Tag zuvor —
       * sieben andere Stellen im Repo rufen längst `positionValue`. */
      for (const [sym, pos] of alle) equity += positionValue(pos, preise.get(sym) ?? null);
      if (!(equity > 0)) continue;

      // Das Sockel-Budget ist der Anteil an der GESAMTEN Equity — so wächst
      // und schrumpft er mit dem Konto, statt auf einem alten Betrag zu
      // stehen, den niemand mehr nachvollziehen kann.
      const budget = (equity * anteil) / 100;

      const hindernis = sockelHindernis(ziel, alle, arbeitend, userDoc.get('risk.abgleich'), tore.einstieg, now)
        // Reicht das Budget nicht für EIN Stück, bliebe nach den Verkäufen nur Bargeld.
        ?? (ziel.some((z) => classify(z.symbol) !== 'crypto' && budget * z.weight < (preise.get(z.symbol) ?? 0)) ? 'budget_unter_einem_stueck' : null);
      if (hindernis !== null) {
        // VERSCHOBEN, nicht gestempelt — der nächste Tageslauf fragt neu.
        await stateRef.set(
          { einstiegGesperrt: tore.einstieg, wartetAuf: hindernis, gesperrtAt: now.toISOString() },
          { merge: true },
        );
        logger.warn(`Sockel-Rebalancing ${userDoc.id}: heute keine Umschichtung — ${hindernis}`);
        continue;
      }
      // Nachschub (Owner 20.08.: „nicht alles als Bargeld liegen lassen"):
      // gehaltene Sockel-Positionen zurück ans Zielgewicht. Genau hier
      // entstand der Bargeld-Berg — `rebalanceOrders` kauft nur FEHLENDE
      // Symbole, also fand Cash aus Engine-Exits und Equity-Wachstum nie
      // in den Sockel zurück. Nur Käufe, Toleranzband, Wochentakt: Die
      // Handelsfrequenz steigt nicht, Gewinner werden nicht gestutzt.
      const werte = new Map<string, number>();
      for (const [sym, pos] of sockel) {
        const p = preise.get(sym);
        if (pos.side !== 'short' && p !== undefined && p > 0) {
          werte.set(sym, positionValue(pos, p));
        }
      }
      const orders = [
        ...rebalanceOrders(new Set(sockel.keys()), [...ziel], budget),
        ...nachschubOrders(werte, [...ziel], budget, SOCKEL_NACHSCHUB_TOLERANZ),
      ]
        .filter((o) => o.side === 'sell' || preise.has(o.symbol))
        // Sicherung 2: Verkauft wird nur, was dem Sockel gehört.
        .filter((o) => o.side !== 'sell' || sockel.has(o.symbol));

      let ausgefuehrt = 0;
      let versucht = 0;
      // Kein Positionslimit mehr: Das Ziel ist EIN Fonds. Zählten noch nicht
      // verkaufte Alt-Titel dagegen, sperrten sie ausgerechnet dessen Kauf.
      // Verkäufe, die heute nicht gehen konnten (kein Kurs, Broker nicht
      // lesbar) — dann bleibt das Rebalancing fällig statt eine Woche zu ruhen.
      let verkaufOffen = 0;
      /* Ein Kauf des Ziels, der heute nicht oder nur zum Teil zustande kam
       * (Verkaufserlös noch nicht da, Order nicht gefüllt). `rebalanceErledigt`
       * reicht hier nicht: Nach acht gelungenen Verkäufen und EINEM
       * gescheiterten Kauf gälte der Tausch als erledigt, und das Geld läge
       * eine Woche brach. */
      let kaufOffen = 0;
      const buchCash = async (): Promise<number> =>
        ((await userDoc.ref.get()).get('wallet.paperBalance') as number | undefined) ?? 0;
      const cashVorher = await buchCash();
      /* Erlöse aus Positionen, die NUR im Buch stehen: Der Broker bekommt
       * dieses Geld nie — auf einem Broker-Konto ist es kein freies Bargeld
       * (Red-Team Runde 2: 36 SPY bei 1.000 $ Broker-Cash). */
      let nurBuchErloes = 0;
      for (const o of orders) {
        const preis = o.side === 'sell'
          ? await verkaufsPreis(o.symbol, sockel.get(o.symbol)?.avgEntry, preise, hatBroker)
          : preise.get(o.symbol);
        if (!preis || !(preis > 0)) {
          if (o.side === 'sell') verkaufOffen += 1;
          continue;
        }
        const cls = classify(o.symbol);
        if (o.side === 'sell') {
          versucht += 1;
          const nurBuch = hatBroker && sockel.get(o.symbol)?.broker !== true;
          const cashDavor = nurBuch ? await buchCash() : 0;
          const r = await executeTrade(
            { uid: userDoc.id, symbol: o.symbol, side: 'sell', price: preis, source: 'engine', riskExit: 'core_rebalance', assetClass: cls },
            clamped,
            laufId,
          );
          if (nurBuch) nurBuchErloes += (await buchCash()) - cashDavor;
          if (r.executed) ausgefuehrt += 1;
          // JEDER nicht vollständige Verkauf bleibt offen (Red-Team 02.01., S1):
          // `broker_schutz_storno_offen` etwa heißt, dass nichts gesendet wurde.
          if (!r.executed || r.trade?.teilSchluss === true) verkaufOffen += 1;
          continue;
        }
        // Tore, Symbol-Sperre und fremde Bestände hat `sockelHindernis` geprüft.
        const aufstockung = sockel.has(o.symbol);
        const fractional = cls === 'crypto';
        /* Höchstens das FREIE Bargeld (02.01.2027): Ein einziger Kauf über
         * 60 % des Kontos ginge sonst auf Kredit (Margin-Konto) oder fiele
         * ganz aus. Der Broker-Stand im Vermerk stammt von VOR diesem Lauf —
         * die eben gebuchten Erlöse kommen deshalb obendrauf (Red-Team M1:
         * sonst 7 statt 88 Stück gekauft). */
        const cashJetzt = await buchCash();
        const frei = kapitalDeckel(userDoc.get('risk.abgleich'), cashVorher, now.toISOString()) + (cashJetzt - cashVorher - nurBuchErloes);
        const betrag = Math.min(o.notional ?? 0, Math.max(0, frei) * SOCKEL_BARGELD_ANTEIL);
        const roheMenge = betrag / preis;
        const qty = fractional ? Math.floor(roheMenge * 1e6) / 1e6 : Math.floor(roheMenge);
        if (qty < (fractional ? 1e-6 : 1)) {
          // Ziel bezahlbar, aber das Geld ist noch gebunden ⇒ morgen erneut.
          if ((o.notional ?? 0) >= preis) kaufOffen += 1;
          continue;
        }
        versucht += 1;
        const r = await executeTrade(
          {
            uid: userDoc.id,
            symbol: o.symbol,
            side: 'buy',
            price: preis,
            qty,
            source: 'engine',
            assetClass: cls,
            core: true, // Besitzkennzeichnung — der Scan lässt sie in Ruhe
            // Aufstockung ausdrücklich markieren (s. Momentum-Wallet oben).
            ...(aufstockung ? { aufstockung: true } : {}),
            bucket: bucketKey({ assetClass: cls, timeframe: 'daily', signature: 'core', side: 'long' }),
            signalContext: { typ: 'sockel' },
          },
          clamped,
          laufId,
        );
        if (r.executed) ausgefuehrt += 1;
        // Auch ein zu kleiner Kauf ist offen: gedeckelt oder nur teilgefüllt.
        const fehlt = (o.notional ?? 0) - (r.executed ? (r.trade?.qty ?? qty) * preis : 0);
        if (fehlt >= preis && fehlt > (o.notional ?? 0) * SOCKEL_NACHSCHUB_TOLERANZ) kaufOffen += 1;
      }

      const offenSeit = verkaufOffenSeit((await stateRef.get()).get('verkaufOffenSeit'), verkaufOffen, now);
      const verkaufWarten = verkaufAufschieben(offenSeit, now, userDoc.id);
      if (!verkaufWarten && kaufOffen === 0 && rebalanceErledigt(versucht, ausgefuehrt)) {
        await stateRef.set(
          { lastRebalance: now.toISOString(), orders: orders.length, executed: ausgefuehrt, anteilPct: anteil, zielVersion: SOCKEL_ZIEL_VERSION, einstiegGesperrt: null, wartetAuf: null, verkaufOffenSeit: null },
          { merge: true },
        );
      } else {
        // Versucht, nichts ausgeführt — nächster Lauf erneut (s. `rebalanceErledigt`).
        await stateRef.set(
          { letzterVersuch: now.toISOString(), orders: orders.length, versucht, executed: ausgefuehrt, anteilPct: anteil, wartetAuf: kaufOffen > 0 ? 'kauf' : 'verkauf', verkaufOffenSeit: offenSeit },
          { merge: true },
        );
      }
      konten += 1;
      orderSumme += ausgefuehrt;
      if (ausgefuehrt > 0) {
        logger.info(`Sockel-Rebalancing ${userDoc.id}: ${ausgefuehrt}/${orders.length} Order(s), ${anteil} %`);
      }
    } catch (err) {
      logger.warn(`Sockel-Rebalancing: User ${userDoc.id} übersprungen`, err);
    }
  }
  return { konten, orders: orderSumme };
}

/**
 * Positionierung messen und protokollieren (Schatten, 04.08.).
 *
 * Stufe 1 wie beim Trade-Filter und der Regime-Ampel: Es wird gerechnet und
 * geschrieben, NICHT gehandelt. Erst wenn die Statistik zeigt, dass die
 * Extremwerte tatsächlich Bewegungen vorhersagen, bekommt das Signal
 * Stimmrecht — in einem eigenen, sichtbaren Schritt.
 *
 * Der vorherige Open-Interest-Stand kommt aus demselben Dokument, in das
 * dieser Lauf schreibt: Kraken liefert nur Momentanwerte, und die Aussage
 * steckt in der Veränderung. Beim allerersten Lauf fehlt der Vergleich, dann
 * greifen die OI-Regeln schlicht nicht.
 */
async function messePositionierung(
  katalog: readonly string[],
  now: Date,
): Promise<{ abgedeckt: number; zustaende: Record<string, number> }> {
  const db = getFirestore();
  const ref = db.doc('meta/positioning');
  try {
    const vorher = new Map<string, number>(
      Object.entries(((await ref.get()).get('oi') as Record<string, number> | undefined) ?? {}),
    );
    const { readings, oiJetzt } = await fetchPositioning(katalog, vorher);
    const summary = positioningSummary(readings);
    // Kraken ganz ohne Daten: nichts schreiben — sonst wären auch die
    // OI-Vergleichswerte für morgen weg.
    if (readings.size === 0 && oiJetzt.size === 0) {
      logger.warn('Positionierung: keine Daten — Vortagsstand bleibt stehen');
      return summary;
    }
    /* OHNE merge (Task 36, Red-Team 31.10.): merge mischt die Maps `oi`,
     * `auffaellig` und `zustaende` — ein Symbol, das gestern auffällig war
     * und heute neutral ist (und deshalb fehlt), bliebe für immer
     * „auffällig" und sperrte über die Hebel-Ampel im Scan den Hebel. Am
     * 31.10. standen 7 Symbole in `auffaellig`, der Lauf hatte 6 gezählt.
     * Der Lauf ist der einzige Schreiber; das Dokument wird als Ganzes
     * ersetzt. */
    await ref.set(
      {
        at: now.toISOString(),
        date: now.toISOString().slice(0, 10),
        oi: Object.fromEntries(oiJetzt),
        // Nur die auffälligen Symbole ins Protokoll — 'neutral' ist der
        // Normalfall und würde das Dokument mit Rauschen füllen.
        auffaellig: Object.fromEntries(
          [...readings].filter(([, r]) => r.state !== 'neutral'),
        ),
        ...summary,
      },
    );
    logger.info(
      `Positionierung: ${summary.abgedeckt} Symbole, ${JSON.stringify(summary.zustaende)}`,
    );
    return summary;
  } catch (err) {
    // Eine Schatten-Messung darf den Lauf nie gefährden.
    logger.warn('Positionierungs-Messung fehlgeschlagen', err);
    return { abgedeckt: 0, zustaende: {} };
  }
}

/**
 * Täglich 18:00 ET — nach snapshotEquity (17:15) und autoTune (17:45).
 *
 * Die Rangliste über ~12.800 Papiere (rund 640 Yahoo-Abrufe) gehört bewusst
 * NACH den Börsenschluss: In der Handelszeit konkurrierte sie mit dem
 * 5-Minuten-Scan um dieselbe Kursquelle, und eine Drosselung dort hieße „keine
 * Kurse, keine Trades" (Prüfbefund 05.10.). Konten mit Broker werden hier nur
 * verschoben; ausgeführt werden sie vom Morgenlauf `momentumAusfuehrung`.
 */
export const momentumRun = onSchedule(
  {
    schedule: '0 18 * * *',
    timeZone: 'America/New_York',
    retryCount: 0,
    timeoutSeconds: 540,
    memory: '512MiB',
    secrets: ['BROKER_MASTER_KEY'],
  },
  async () => {
    await mitStempel('momentumRun', () => runMomentum());
  },
);

/** Ab diesem Alter gilt das gespeicherte Ziel als zu alt für den Morgenlauf. */
export const ZIEL_MAX_ALTER_TAGE = 4;

/**
 * Morgenlauf (Befund 05.10.): führt das Rebalancing der Konten MIT Broker in
 * der Handelszeit aus — mit dem Ziel, das der Abendlauf gespeichert hat.
 *
 * Bewusst leicht: keine Rangliste, nur ein Spark-Abruf für die Zielsymbole.
 * Konten ohne Broker hat der Abendlauf längst erledigt (`nurBroker`).
 */
export async function runMomentumAusfuehrung(
  now = new Date(),
): Promise<{ konten: number; orders: number; grund?: string }> {
  const db = getFirestore();
  const doc = await db.doc('meta/momentum').get();
  /* Zwei unabhängige Ziele (02.01.2027): die Rangliste für Konten im
   * Momentum-Modus und der S&P-500-Fonds für den Sockel. Fehlt das eine,
   * darf das andere trotzdem laufen — der Sockel braucht keine Rangliste. */
  const ranglisteRoh = doc.get('zielGewichte') as TargetPosition[] | undefined;
  const zielAt = doc.get('zielAt') as string | undefined;
  const alterMs = zielAt ? now.getTime() - Date.parse(zielAt) : Number.NaN;
  const ranglisteGrund = !Array.isArray(ranglisteRoh) || !Number.isFinite(alterMs) || alterMs > ZIEL_MAX_ALTER_TAGE * 86_400_000
    ? 'kein_frisches_ziel'
    // Hat der Abendlauf wegen fehlender Qualitätsdaten ausgesetzt, gilt das
    // auch hier (Prüfbefund 05.10.) — nicht mit einem älteren Ziel nachholen.
    : doc.get('ausgesetzt') === true ? 'ausgesetzt' : null;
  const rangliste = ranglisteGrund === null ? ranglisteRoh! : [];
  /* Kurse für das Ziel UND alles, was Broker-Konten im Sockel/Momentum-Depot
   * halten: Sonst bewertete das Budget gehaltene Titel zum Einstand. Fehlt ein
   * Ziel-Kurs (Yahoo-Ausfall), wird NICHTS getan: Die Käufe fielen sonst still
   * weg, die Verkäufe liefen trotzdem, und das Konto gälte eine Woche lang
   * als erledigt — in Cash (Prüfbefund 05.10.). Morgen erneut. */
  // Nur die Doc-IDs (`select()`), ohne Filter — dieselbe Abfrage wie im
  // Risiko-Puls; ein Filter über die Collection-Group bräuchte einen eigenen Index.
  const gehaltenSnap = await db.collectionGroup('positions').select().get().catch(() => null);
  const gehaltene = gehaltenSnap ? gehaltenSnap.docs.map((d) => d.id) : [];
  const quotes = await getSparkBatch([...new Set([...SOCKEL_ZIEL, ...rangliste].map((z) => z.symbol).concat(gehaltene))]);
  const preise = new Map<string, number>();
  for (const [sym, q] of quotes) if (q.price > 0) preise.set(sym, q.price);
  const fehlend = rangliste.filter((z) => !preise.has(z.symbol)).map((z) => z.symbol);
  const grund = ranglisteGrund ?? (fehlend.length > 0 ? 'kurse_fehlen' : null);
  if (grund !== null) logger.info(`momentumAusfuehrung: Momentum-Konten heute ohne Rebalancing — ${grund} ${fehlend.join(', ')}`);
  const echte = grund === null ? await rebalanceMomentumUsers(rangliste, preise, now, true) : { konten: 0, orders: 0 };
  const sockel = await rebalanceCoreSleeve(SOCKEL_ZIEL, preise, now, true);
  await db.doc('meta/momentum').set(
    {
      ausfuehrung: {
        at: now.toISOString(),
        echteKonten: echte.konten,
        echteOrders: echte.orders,
        sockelKonten: sockel.konten,
        sockelOrders: sockel.orders,
      },
    },
    { merge: true },
  );
  return { konten: echte.konten + sockel.konten, orders: echte.orders + sockel.orders };
}

/** Werktags 09:45 ET — in der Handelszeit, nach den breitesten Eröffnungs-Spreads. */
export const momentumAusfuehrung = onSchedule(
  {
    schedule: '45 9 * * 1-5',
    timeZone: 'America/New_York',
    retryCount: 0,
    // Wie der Abendlauf: Orders laufen nacheinander, mit Teilfill-Fenster.
    timeoutSeconds: 540,
    memory: '512MiB',
    secrets: ['BROKER_MASTER_KEY'],
  },
  async () => {
    await mitStempel('momentumAusfuehrung', () => runMomentumAusfuehrung());
  },
);

/** Manueller Trigger — NUR im Emulator (Abnahme-Verifikation). */
export const momentumNow = onRequest(EMULATOR_TRIGGER_OPTS, async (_req, res) => {
  if (process.env.FUNCTIONS_EMULATOR !== 'true') {
    res.status(403).json({ error: 'momentumNow ist nur im Emulator verfügbar' });
    return;
  }
  res.status(200).json(await runMomentum());
});
