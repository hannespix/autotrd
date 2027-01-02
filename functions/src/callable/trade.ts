/**
 * trade — manueller Paper-Trade (auth-geprüft, validiert, rate-limitiert).
 * Der Preis kommt IMMER aus den zentralen Scan-Daten (market/{sym}.quote),
 * nie vom Client — Clients können Ausführungspreise nicht wählen.
 */

import { getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import {
  bucketKey,
  classify,
  handMenge,
  handkaufCode,
  handkaufMax,
  kontoWert,
  kursZuAlt,
  positionValue,
  pruefeHandkauf,
  tradableSymbols,
  umkehrBesitz,
  type Position,
  type Quote,
  type Strategy,
} from '../../../shared/src/index.js';
import { consumeQuota, executeTrade, kapitalDeckel } from '../core/broker.js';
import { nurAusstiege } from '../core/liveGate.js';
import { brokerVerbindungLesend, verbindungUnlesbar } from '../core/orderRouting.js';
import { ladeUniversumSymbole } from '../core/universumLeser.js';
import { kontoTore, symbolSperreAusVermerk } from '../core/kontoTore.js';
import { clampStrategyRisk, maxOpenPositions } from '../core/rulesTrading.js';
import { CALLABLE_OPTS } from '../core/appcheck.js';
import { accessDeniedReason, accessLevelOfSnap, mayTradeSnap } from '../core/access.js';

const DAILY_TRADE_LIMIT = 50;
const DAILY_EXIT_LIMIT = 300;
/** So lange hält ein laufender Handkauf weitere auf (Zeitlimit des Callables). */
const KAUF_SPERRE_MS = 60_000;

export const trade = onCall(CALLABLE_OPTS, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'srv.anmeldungErforderlich');

  const { symbol, side, qty, schliessen } = (request.data ?? {}) as {
    symbol?: unknown;
    side?: unknown;
    qty?: unknown;
    schliessen?: unknown;
  };
  /* HANDELBARE Symbole, nicht bloß bekannte (04.08.).
   *
   * Vorher prüfte die Handeingabe gegen `allSymbols()` — den ganzen Katalog
   * inklusive der Dinge, die `isTradable` längst ausschließt: Indizes (`^GSPC`
   * ist eine Zahl, kein Instrument) und Auslandsbörsen. Letztere sind der
   * ernstere Fall, denn sie notieren gar nicht in Dollar: `BMW.DE` in Euro,
   * `7203.T` in Yen, `AZN.L` sogar in Pence. Der Kontostand ist hart in USD
   * geführt — ein solcher Kauf hätte den Saldo lautlos verfälscht.
   *
   * Seit Stufe 3 (Task 121) gilt zusätzlich das ALPACA-UNIVERSUM: jedes
   * Papier, das der Broker laut täglichem Sync wirklich handelt (nur
   * US-Börsen + Krypto, OTC ausgefiltert, USD-notiert — dieselben Sorgen wie
   * oben, nur broker-verifiziert statt handverlesen). Der Katalog bleibt der
   * schnelle Normalfall; das Universum ist der Fallback für freie Eingaben.
   * Kein Guard wird dadurch weicher: Kurs-Pflicht, Kurs-Zeitdeckel,
   * Konto-Tore und Quota laufen für beide Wege identisch weiter. */
  if (typeof symbol !== 'string') {
    throw new HttpsError('invalid-argument', 'srv.symbolNichtHandelbar');
  }
  if (
    !new Set(tradableSymbols()).has(symbol)
    && !(await ladeUniversumSymbole()).has(symbol)
  ) {
    throw new HttpsError(
      'invalid-argument',
      'srv.symbolNichtHandelbarKatalog',
    );
  }
  if (side !== 'buy' && side !== 'sell') {
    throw new HttpsError('invalid-argument', 'srv.sideUngueltig');
  }
  /* Schließabsicht (Red-Team 02.01.2027): Hat der Stop die Position gerade
   * selbst geschlossen, wurde aus „Short schließen" sonst ein neuer Kauf —
   * und aus „Verkaufen" bei erlaubtem Leerverkauf ein Short. */
  const nurSchliessen = schliessen === true;

  // Ausstiege haben ein eigenes, weites Limit: 50 abgelehnte Käufe dürfen
  // keinen Verkauf aufhalten.
  const ausstieg = side === 'sell' || nurSchliessen;
  const limitTag = ausstieg ? DAILY_EXIT_LIMIT : DAILY_TRADE_LIMIT;
  if (!(await consumeQuota(uid, ausstieg ? 'ausstiege' : 'trades', limitTag))) {
    throw new HttpsError('resource-exhausted', `srv.tageslimitTrades|${limitTag}`);
  }

  const db = getFirestore();
  const userSnap = await db.doc(`users/${uid}`).get();
  // Zugangsstufe (Owner 26.07.): Ohne Freischaltung keine Order — auch nicht
  // manuell. Die Prüfung steht VOR jeder Preisermittlung, damit ein gesperrtes
  // Konto nicht einmal Marktdaten-Aufrufe auslöst.
  //
  // *Snap statt .data() (Naht-Befund 24.08., vierte Fundstelle desselben
  // Musters): `.data()` liefert `undefined` auch für ein NICHT MEHR
  // EXISTIERENDES Dokument, und `mayTrade(undefined)` gilt als
  // Bestandskonto-Regel `true` — ein bereits endgültig gelöschtes Konto
  // wäre mit einem noch gültigen Token sonst wieder handelsfähig gewesen.
  if (!mayTradeSnap(userSnap)) {
    throw new HttpsError('permission-denied', accessDeniedReason(accessLevelOfSnap(userSnap)));
  }
  const strategy = userSnap.get('settings.strategy') as Strategy | undefined;
  if (!strategy) throw new HttpsError('failed-precondition', 'srv.profilFehltEnsure');

  /* Risiko-Hülle auch für die Handeingabe (Audit 13.08., H3).
   *
   * Bis dahin ging die UNGEKLAMMERTE Strategie an den Broker: Wer sich
   * maxPositionPct 100 ins Profil schrieb, kaufte von Hand mit vollem
   * Einsatz, während der Scan längst auf 25 % geklemmt hätte. Die Hülle gilt
   * für jeden Trade dieses Users — egal, welcher Pfad ihn auslöst.
   */
  const clamped = clampStrategyRisk(strategy);

  /* Konto-Tore (M12, zentralisiert 13.08.): Reset sperrt JEDEN Handel
   * (Buchführung), Notbremse und Abgleich-Drift sperren EINSTIEGE — eine
   * Bremse, die man mit einem Klick umgehen kann, ist keine. Ein Verkauf
   * einer bestehenden Position bleibt immer möglich; ein Leerverkauf ist
   * ein Einstieg und fällt unter die Tore. */
  const tore = kontoTore(userSnap, clamped, new Date());
  if (tore.handel) {
    /* CODE statt tore.grund (#145-Grenzfall, 20.08.): `grund` ist deutsche
     * Prosa für Server-Logs — im Fehler wäre sie für EN-Nutzer unlesbar.
     * Die Tore tragen längst Maschinen-Codes; die Grenze übersetzt sie in
     * srv.*-Schlüssel, und das Wörterbuch spricht die Sprache des Nutzers. */
    throw new HttpsError(
      'failed-precondition',
      tore.handel === 'reset_laeuft' ? 'srv.resetLaeuft' : 'srv.kontoVoruebergehendGesperrt',
    );
  }

  /* Positionsbestand EINMAL lesen: Er entscheidet, ob dieser Trade ein
   * Einstieg ist (neue Position) — und ob das Positionslimit greift. */
  const posSnap = await db.collection(`users/${uid}/positions`).get();
  const positionen = posSnap.docs.map((d) => ({ ...(d.data() as Position), symbol: d.id }));
  const bestand = positionen.find((p) => p.symbol === symbol);
  const hatPosition = bestand !== undefined;
  if (nurSchliessen && (bestand === undefined || (side === 'buy') !== (bestand.side === 'short'))) {
    throw new HttpsError('failed-precondition', 'srv.nichtsZuSchliessen');
  }
  // Sockel-Positionen (core) zählen nicht — dieselbe Besitzgrenze wie im
  // Scan: Sie gehören dem Momentum-Lauf und blockieren nicht das Limit
  // der aktiv geführten Trades.
  const offenAktiv = positionen.filter((p) => p.core !== true).length;

  /* JEDER Kauf, der keinen Short schließt, ist ein Einstieg — auch der
   * Nachkauf (Prüfbefund 02.01.2027): Er lief bis dahin an Notbremse,
   * Abgleich-Drift und Symbol-Sperre vorbei. */
  const kauft = side === 'buy' && bestand?.side !== 'short';
  let qtyNum: number | undefined;
  // Nur beim Einstieg: Ein Ausstieg schließt immer alles und darf nie an einer Menge scheitern.
  if (kauft && qty !== undefined && qty !== null) {
    // Krypto in Bruchteilen (6 Stellen), alles andere ganz — nie still gerundet.
    if (typeof qty !== 'number' || handMenge(symbol, qty) !== qty) {
      throw new HttpsError('invalid-argument', 'srv.handkaufMenge');
    }
    qtyNum = qty;
  }
  const istEinstieg =
    kauft
    || (side === 'sell' && strategy.signals.allowShort === true && !hatPosition);
  /* M4: Mit echtem Geld nur Ausstiege (02.01.2027). Bis dahin stand die Prüfung
   * ganz oben und wies auch Verkäufe ab: Ein Echtgeld-Konto hätte seine eigene
   * Position nicht von Hand schließen können. */
  if (istEinstieg && await nurAusstiege(uid, strategy)) {
    throw new HttpsError('failed-precondition', 'srv.liveNichtFreigeschaltet');
  }
  if (istEinstieg) {
    // Krypto unterliegt der PDT-Regel nicht (Prüfbefund 05.10.).
    if (tore.einstieg && !(tore.einstieg === 'pdt_schutz' && classify(symbol) === 'crypto')) {
      // Wie oben: Code statt Prosa — Breaker und Abgleich-Drift haben
      // eigene, im Wörterbuch übersetzte Erklärungen.
      throw new HttpsError(
        'failed-precondition',
        tore.einstieg === 'breaker_aktiv'
          ? 'srv.breakerAktiv'
          : tore.einstieg === 'abgleich_drift'
            ? 'srv.abgleichDrift'
            : tore.einstieg === 'pdt_schutz'
              ? 'srv.pdtSchutz'
              : 'srv.einstiegeGesperrt',
      );
    }
    // Symbol-Sperre (Drift-Paket 08.10.): auch von Hand nicht in ein Symbol,
    // das Buch und Broker verschieden führen — erst klären (verkaufen oder
    // übernehmen), sonst verschmilzt der Kauf beim Broker mit dem Rest.
    if (symbolSperreAusVermerk(userSnap.get('risk.abgleich'), symbol, new Date())) {
      throw new HttpsError('failed-precondition', 'srv.fremdbestand');
    }
    /* Positionslimit auch von Hand (Audit 13.08., H3): 50 Käufe am Tag mit
     * je 25 % wären sonst regelkonform gewesen, während der Scan beim
     * Limit längst aufhört. Nur NEUE Positionen — ein Verkauf und die
     * Bedienung bestehender Positionen bleiben frei. */
    const limit = maxOpenPositions(clamped);
    if (!hatPosition && offenAktiv >= limit) {
      throw new HttpsError(
        'failed-precondition',
        `srv.positionslimitErreicht|${offenAktiv}/${limit}`,
      );
    }
    /* Kein Handkauf IN eine Automatik-Position: Sockel und Umkehr haben eigene
     * Ausstiege und einen eigenen Stop — die Stücke verschmölzen, und die
     * Automatik verkaufte den Handkauf mit. */
    if (bestand !== undefined && (bestand.core === true || umkehrBesitz(bestand))) {
      throw new HttpsError('failed-precondition', 'srv.handkaufAutomatik');
    }
    /* Die Position steht nur im Buch, das Konto handelt aber beim Broker
     * (Red-Team 02.01.2027): Der Nachkauf landete dort, der alte Teil nicht —
     * danach hielte der Broker weniger als das Buch, jeder Verkauf schlüge
     * fehl. Erst die Buch-Position verkaufen, dann neu kaufen. */
    if (
      bestand !== undefined && bestand.broker !== true
      && ((await brokerVerbindungLesend(uid)) !== null || verbindungUnlesbar(uid))
    ) {
      throw new HttpsError('failed-precondition', 'srv.nachkaufNurBuch');
    }
  }

  const quote = (await db.doc(`market/${symbol}`).get()).get('quote') as Quote | undefined;
  if (!quote || !(quote.price > 0)) {
    throw new HttpsError(
      'failed-precondition',
      'srv.keinZentralerKurs',
    );
  }
  /* Kurs-Zeitdeckel (Audit 13.08., B-2): `updatedAt` wurde geschrieben und
   * von keinem Leser geprüft — ein Symbol, das aus der Beobachtung fällt,
   * behielt seine eingefrorene Quote, und die Handeingabe führte zum
   * Wochen-alten Kurs aus. Gilt für BEIDE Seiten wie die Prüfung darüber:
   * Ein Verkauf zu einem erfundenen Kurs ist keine Hilfe, sondern eine
   * falsche P&L-Buchung. Das ist keine Risiko-Sperre (die lassen Exits
   * durch), sondern dieselbe Frage wie „kein zentraler Kurs" — nur in der
   * Zeit statt im Raum. */
  const kursAlter = kursZuAlt(quote.updatedAt, classify(symbol), new Date());
  if (kursAlter.zuAlt) {
    /* Code + Zahl statt kursAlter.grund (#145-Grenzfall, 20.08.): Der
     * Befund liefert jetzt einen Maschinen-Code und das Alter — die
     * Prosa in `grund` bleibt den Logs vorbehalten. Der Parameter ist eine
     * ZAHL, kein Text: serverText setzt sie sprachneutral in {0} ein. */
    throw new HttpsError(
      'failed-precondition',
      kursAlter.code === 'tage_alt'
        ? `srv.kursTageAlt|${Math.round((kursAlter.alterMin ?? 0) / 1440)}`
        : kursAlter.code === 'min_alt'
          ? `srv.kursMinAlt|${kursAlter.alterMin ?? 0}`
          : 'srv.kursOhneZeitstempel',
    );
  }

  /* Größe und Guthaben (Prüfbefund 02.01.2027): Mit eingetippter Menge ging
   * der Handkauf an beiden Grenzen vorbei — auf einem Margin-Konto also auf
   * Kredit. Ohne Menge bemisst `sizeOrder` wie bei der Engine; ein Nachkauf
   * ohne Menge wäre am Bestand vorbei bemessen und wird abgewiesen. */
  if (kauft && (qtyNum !== undefined || hatPosition)) {
    const buch = (userSnap.get('wallet.paperBalance') as number | undefined) ?? 0;
    const konto = {
      bargeld: kapitalDeckel(userSnap.get('risk.abgleich'), buch, new Date().toISOString()),
      wert: kontoWert(buch, positionen, new Map([[symbol, quote.price]])),
      bestandWert: bestand ? positionValue(bestand, quote.price) : 0,
    };
    const grund = pruefeHandkauf(symbol, qtyNum ?? 0, quote.price, konto);
    if (grund !== null) {
      throw new HttpsError('failed-precondition', handkaufCode(grund, handkaufMax(symbol, quote.price, konto)));
    }
  }

  /* Ein Handkauf zur Zeit je Konto (Red-Team 02.01.2027): Größe und Guthaben
   * werden VOR der Buchung geprüft; vier gleichzeitige Aufrufe sahen alle
   * dasselbe Bargeld und kauften zusammen das Vierfache. Die Sperre läuft
   * von selbst ab, falls der Aufruf stirbt. Ausstiege berührt sie nie. */
  const sperre = istEinstieg ? db.doc(`admin/handkauf-${uid}`) : null;
  if (sperre) {
    const frei = await db.runTransaction(async (tx) => {
      const seit = Date.parse(String((await tx.get(sperre)).get('seit') ?? ''));
      if (Date.now() - seit < KAUF_SPERRE_MS) return false;
      tx.set(sperre, { seit: new Date().toISOString() });
      return true;
    });
    if (!frei) throw new HttpsError('failed-precondition', 'srv.kaufLaeuft');
  }

  let result;
  try {
    result = await executeTrade(
      {
        uid,
        symbol,
        side,
        price: quote.price,
        // Kauf ohne qty: Positionsgröße aus maxPositionPct (wie die Engine);
        // Verkauf schließt immer die ganze Position.
        ...(side === 'buy' && qtyNum !== undefined ? { qty: qtyNum } : {}),
        // Nachkauf in eine reine Buch-Position: Ohne das Flag lehnt der
        // Buchungspfad ihn ab („Position schon offen"), während dieselbe
        // Eingabe auf einem Broker-Konto durchging. Broker-Positionen brauchen
        // es nicht — und behalten so die Doppelbuchungs-Sperre je Order.
        ...(kauft && bestand !== undefined && bestand.broker !== true ? { aufstockung: true } : {}),
        source: 'manual',
        // Klassen-aufgelöste Stop/Take-Level (MA3-Fund 26.07.): Ohne die
        // Klasse schrieb der Broker jedem Kauf die GLOBALEN Prozente als
        // Level fest — Krypto-Profile griffen nie (Level haben Vorrang).
        assetClass: classify(symbol),
        // Manueller Verkauf ohne Position wird zum SHORT, wenn der User
        // Leerverkäufe erlaubt hat (Opt-in) — sonst wie bisher 'keine_position'.
        ...(side === 'sell' && istEinstieg ? { openShort: true } : {}),
        // Schließt dieser Auftrag, darf er nie etwas eröffnen — auch nicht, wenn
        // der Puls die Position in genau diesem Moment selbst geschlossen hat.
        ...(istEinstieg ? {} : { nurSchliessen: true }),
        // Steckbrief fürs Meta-Labeling: Hand-Trades lernen als eigene Sorte.
        // Bei Öffnungen relevant; bei Schließungen ignoriert ihn der Broker.
        bucket: bucketKey({
          assetClass: classify(symbol),
          timeframe: 'daily',
          signature: 'manuell',
          side: side === 'sell' ? 'short' : 'long',
        }),
      },
      clamped,
      /* Lauf-Kennung des Handeingabe-Trades (M13).
       *
       * Minutengenau — und das ist hier die GEWOLLTE Semantik, nicht ein
       * Kompromiss: Ein Doppelklick auf „Kaufen" soll nicht zwei Positionen
       * eröffnen. Alpaca weist die zweite Order mit derselben Kennung ab.
       * Die Kehrseite ist bekannt: Wer denselben Trade absichtlich zweimal
       * will, muss die Minutengrenze abwarten. Für eine Handeingabe ist das
       * die sichere Richtung. */
      `man-${new Date().toISOString().slice(0, 16)}Z`,
    );
  } finally {
    await sperre?.delete().catch(() => undefined);
  }
  if (!result.executed) {
    throw new HttpsError('failed-precondition', `srv.nichtAusgefuehrt|${result.reason}`);
  }
  return { ok: true, trade: result.trade };
});
