/**
 * Order-Routing an Alpaca (M13) — die Schicht zwischen Entscheidung und Buch.
 *
 * ── Die Architekturentscheidung dahinter (05.08.) ─────────────────────────
 *
 * Es gibt nicht EINE Wahrheit, sondern zwei über verschiedene Dinge:
 *
 *   Alpaca ist die Wahrheit über den BESTAND — was liegt im Depot, wurde die
 *   Order gefüllt, zu welchem Kurs.
 *
 *   Das eigene Buch ist die Wahrheit über die ABSICHT — warum wurde gekauft,
 *   welcher Stop gilt, welcher Steckbrief, welcher EZB-Kurs war eingefroren,
 *   welche Strategie-Variante hat ausgelöst.
 *
 * Ein Broker-Datensatz kann die Absicht nicht speichern: `bucket`,
 * `riskExit`, `core`, `highWater`, `fxRate` existieren dort nicht und
 * müssten auch bei „Alpaca ist alleinige Wahrheit" in Firestore liegen —
 * dann hätte man wieder zwei Quellen, nur mit umgekehrter Zuständigkeit.
 *
 * Der Ausschlag gab aber ein anderes Argument: autotrd ist eine
 * Multi-User-PAPER-Plattform. Wäre der Broker die alleinige Wahrheit,
 * bräuchte jeder Nutzer ein eigenes Alpaca-Konto samt KYC, bevor er den
 * ersten simulierten Trade sieht. Das macht aus einer Plattform ein
 * Broker-Frontend.
 *
 * ── Woran die Entscheidung NICHT vorbeikommt ──────────────────────────────
 *
 * Wenn das Buch „10 Stück" sagt und der Broker „0", dann sind es null. Bei
 * Echtgeld ist das keine Meinungsverschiedenheit. Daraus folgt nicht, dass
 * der Broker führen muss — daraus folgt, dass das System einem Widerspruch
 * nicht ausweichen darf: Der Abgleich läuft bei JEDEM Scan, und eine
 * Abweichung sperrt Einstiege, statt eine Seite zu erraten.
 *
 * ── Was hier NICHT passiert ───────────────────────────────────────────────
 *
 * Kein Firestore-Schreibvorgang. Diese Datei sendet die Order, wartet auf
 * die Ausführung und gibt den echten Kurs zurück; gebucht wird danach im
 * Broker-Kern — außerhalb der Transaktion, aus demselben Grund wie beim
 * EZB-Kurs: Eine Firestore-Transaktion wird bei Konflikt WIEDERHOLT, ein
 * HTTP-Aufruf darin liefe mehrfach.
 */

import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import {
  AlpacaFehler,
  alpacaAsset,
  alpacaOrder,
  alpacaOrderAbfragen,
  alpacaOrderPerClientId,
  alpacaOrderStornieren,
  alpacaOrdersOffen,
  alpacaPosition,
  clientOrderId,
  warteAufFill,
  type AlpacaAsset,
  type AlpacaOrderStand,
  type AlpacaSchluessel,
} from './alpacaBroker.js';
import { reifeFuerKonto, resolveBrokerMode, type BrokerMode } from './liveGate.js';
import { entschluessle } from './keyVault.js';

/** Verbindungsdaten eines Kontos, so wie `connectBroker` sie ablegt. */
export interface BrokerVerbindung {
  mode: BrokerMode;
  schluessel: AlpacaSchluessel;
}

/**
 * Kurzlebiger Prozess-Cache für die Verbindungsdaten.
 *
 * Ohne ihn liest ein Scan mit neun Trades neunmal dasselbe Dokument, dazu
 * einmal für den Abgleich — zehn identische Reads je Konto und Scan, alle
 * fünf Minuten. Das ist kein Detail: Firestore rechnet nach Reads ab, und
 * der Zähler läuft rund um die Uhr weiter, weil Krypto nie schließt.
 *
 * Die 60 Sekunden sind bewusst kurz. Zugangsdaten zu cachen heißt, mit
 * veralteten zu arbeiten: Wer die Verbindung trennt, will nicht, dass die
 * nächste Order trotzdem noch beim Broker landet. Eine Minute deckt genau
 * einen Scan-Durchlauf ab und ist danach vergessen. Der Cache lebt in der
 * Function-Instanz — ein Kaltstart beginnt ohnehin leer.
 */
const VERBINDUNG_TTL_MS = 60_000;
const verbindungCache = new Map<string, { bis: number; wert: BrokerVerbindung | null }>();

/** Cache verwerfen — beim Verbinden/Trennen, damit die Änderung sofort greift. */
export function vergissVerbindung(uid: string): void {
  verbindungCache.delete(uid);
}

/**
 * Darf überhaupt an einen Echtgeld-Endpunkt geordert werden?
 *
 * Nur die Betreiber-Freigabe, bewusst OHNE die anderen beiden Guards
 * (`broker.mode: live` je Konto, Live-Reife) — die prüft `resolveBrokerMode`
 * weiterhin an seiner Stelle. Hier geht es um die grobe Frage: Ist auf
 * diesem Server Echtgeld überhaupt eingeschaltet? Solange nein, sind alle
 * feineren Prüfungen gegenstandslos, und ein hinterlegter Live-Schlüssel
 * darf keinen einzigen Order-Pfad erreichen.
 */
function echtgeldFreigegeben(): boolean {
  return process.env.ALPACA_ALLOW_LIVE === '1';
}

/**
 * Owner-Kill-Switch (M14): `meta/live.killSwitch` friert ALLE
 * Echtgeld-Order-Pfade ein — ein Klick im Admin-Panel, keine neue
 * Live-Order mehr, plattformweit.
 *
 * Warum zusätzlich zu `ALPACA_ALLOW_LIVE`: Die Env-Variable braucht ein
 * Deploy bzw. einen Secret-Rollout, um sich zu ändern — im Ernstfall
 * („die Engine kauft Unsinn, SOFORT stoppen") ist das zu langsam. Das
 * Firestore-Flag greift auf allen Instanzen binnen 60 s (Cache-TTL).
 *
 * Fail-CLOSED, bewusst nur hier: Wer den Schalter nicht LESEN kann, darf
 * nicht behaupten, er sei aus. Ein Firestore-Ausfall stoppt damit
 * Echtgeld-Orders — Paper-Routing und der lesende Abgleich sind nicht
 * betroffen, und das eigene Buch handelt ohnehin weiter. Die umgekehrte
 * Richtung (bei Lesefehler weiterhandeln) wäre die einzige Konstellation,
 * in der der Not-Aus genau dann versagt, wenn es brennt.
 */
const KILL_TTL_MS = 60_000;
let killCache: { bis: number; aktiv: boolean } | null = null;

/** Für Tests und den Admin-Schalter: Cache verwerfen. */
export function vergissKillSwitch(): void {
  killCache = null;
}

async function killSwitchAktiv(jetztMs: number = Date.now()): Promise<boolean> {
  if (killCache && killCache.bis > jetztMs) return killCache.aktiv;
  try {
    const aktiv = (await getFirestore().doc('meta/live').get()).get('killSwitch') === true;
    killCache = { bis: jetztMs + KILL_TTL_MS, aktiv };
    return aktiv;
  } catch (err) {
    logger.error('killSwitchAktiv: meta/live nicht lesbar — Echtgeld vorsorglich angehalten', err);
    killCache = { bis: jetztMs + KILL_TTL_MS, aktiv: true };
    return true;
  }
}

/**
 * Verbindung eines Kontos laden — oder `null`, wenn keine hinterlegt ist.
 *
 * Die Sammlung `private/**` ist per Rules für JEDEN Client gesperrt; nur das
 * Admin-SDK liest hier. Ein fehlender Eintrag ist der Normalfall, kein
 * Fehler: Die allermeisten Konten handeln im eigenen Buch.
 *
 * ── Echtgeld-Verbindungen liefert diese Funktion NICHT aus ────────────────
 *
 * Seit dem 05.08. dürfen Echtgeld-Schlüssel in der App hinterlegt werden
 * (verschlüsselt, siehe `core/keyVault.ts`). Damit entsteht ein Weg, den es
 * vorher nicht gab: Ein `AK…`-Schlüssel im Dokument würde hier zu
 * `mode: 'live'` — und `routeOrder` schickte die nächste Order an den
 * ECHTGELD-Endpunkt, ohne dass jemand etwas scharf geschaltet hätte.
 *
 * Deshalb gibt diese Funktion, die ausschließlich das ORDER-Routing bedient,
 * bei einer Live-Verbindung `null` zurück, solange M14 verriegelt ist. Der
 * Trade läuft dann im eigenen Buch weiter — genau wie vorher.
 *
 * Für den LESENDEN Abgleich gibt es `brokerVerbindungLesend()`. Die Trennung
 * ist der ganze Punkt: „startklar, aber nicht scharf" heißt, das echte Depot
 * sehen zu können, ohne hineinzuhandeln.
 */
export async function brokerVerbindung(
  uid: string,
  jetztMs: number = Date.now(),
  opts: {
    /**
     * Nur zum SCHLIESSEN oder Absichern (Echtgeld-Paket 02.01.2027): Dann
     * entfällt die Live-Reife — und nur sie. Sie fragt, ob das System gut
     * genug ist, um echtes Geld zu RISKIEREN; an einem Ausstieg ist nichts zu
     * verdienen. Mit ihr hinge der Stop ausgerechnet im Verlust: Ein Konto
     * unter seiner Basis ist nicht reif, also ging kein Verkauf mehr raus.
     * Betreiber-Freigabe, Kill-Switch und Nutzer-Schalter bleiben Pflicht.
     */
    ausstieg?: boolean;
  } = {},
): Promise<BrokerVerbindung | null> {
  const v = await brokerVerbindungLesend(uid, jetztMs);
  if (!v) return null;
  if (v.mode === 'live') {
    if (!echtgeldFreigegeben()) {
      // Bewusst nur `debug`: Bei jedem Trade eines Kontos mit hinterlegtem
      // Live-Schlüssel wäre eine Warnung Lärm, der echte Warnungen zudeckt.
      logger.debug(`brokerVerbindung ${uid}: Echtgeld hinterlegt, Handel verriegelt`);
      return null;
    }
    if (await killSwitchAktiv(jetztMs)) {
      // `warn`, nicht `debug`: Der Kill-Switch ist ein Ausnahmezustand, und
      // jede unterbundene Order gehört ins Log — genau dafür ist er da.
      logger.warn(`brokerVerbindung ${uid}: Kill-Switch aktiv — Echtgeld-Order unterbunden`);
      return null;
    }
    /* Drei-Guard-Kette AUCH am Order-Pfad (Audit 13.08., K-1).
     *
     * Bis heute prüfte diese Funktion für 'live' nur die Betreiber-Freigabe
     * und den Kill-Switch. Der Modus kommt aber aus dem SCHLÜSSEL-Präfix
     * (AK… ⇒ live) — nicht aus einer Entscheidung des Nutzers. Konsequenz:
     * Am Tag von `ALPACA_ALLOW_LIVE=1` hätte JEDES Konto mit hinterlegtem
     * Live-Schlüssel echt gehandelt, auch mit Paper-Strategie, ohne Reife,
     * ohne ECHTGELD-Bestätigung — über Scan, Puls, Momentum und den
     * Kauf-Knopf. Genau die Konten, die als „startklar, aber nicht scharf"
     * beworben wurden.
     *
     * Jetzt gilt hier dieselbe Kette wie in `resolveBrokerMode`: Der
     * Nutzer-Schalter (`settings.strategy.broker.mode`) und die Live-Reife
     * müssen JA sagen, sonst bleibt die Order im Buch. Der rohe Feldwert
     * genügt — ein unlesbares oder fehlendes Feld ist KEIN 'live', die
     * Kette versagt geschlossen. Die zwei zusätzlichen Reads fallen nur
     * für Konten mit Live-Schlüssel an.
     */
    const schalter = await getFirestore()
      .doc(`users/${uid}`)
      .get()
      .then((d) => d.get('settings.strategy.broker.mode') as unknown)
      .catch(() => null);
    const modus = schalter === 'live' ? 'live' : 'paper';
    const reife = modus === 'live' && opts.ausstieg !== true ? await reifeFuerKonto(uid) : undefined;
    if (resolveBrokerMode({ broker: { mode: modus } }, reife) !== 'live') {
      logger.warn(
        `brokerVerbindung ${uid}: Live-Schlüssel hinterlegt, aber `
          + (modus !== 'live' ? 'Nutzer-Schalter steht nicht auf live' : 'Live-Reife fehlt')
          + ' — Order bleibt im Buch',
      );
      return null;
    }
  }
  return v;
}

/**
 * Dieselbe Verbindung — auch für Echtgeld, aber ausdrücklich nur zum LESEN.
 *
 * Aufrufer dieser Funktion dürfen `/v2/account` und `/v2/positions` abrufen.
 * Wer eine ORDER senden will, nimmt `brokerVerbindung()`. Der getrennte Name
 * ist die Absicherung: Ein künftiger Aufrufer muss sich aktiv für die
 * lesende Variante entscheiden, statt sie versehentlich zu erben.
 *
 * EINE gewollte Ausnahme vom „nur lesen": Der Order-Sweep beim TRENNEN
 * (`trenneBroker` → `raeumeEigeneOrders`) storniert mit dieser Verbindung —
 * aber AUSSCHLIESSLICH auf Papierkonten; die Sperre sitzt hart in
 * `raeumeEigeneOrders` selbst. Für Echtgeld gilt sie nicht als Ausnahme:
 * Ein Live-Depot erreicht über diese Verbindung weiterhin kein einziger
 * Schreibpfad (der Storno eines Schutz-Stops GIBT Risiko, er nimmt keins).
 * Neue Ausnahmen brauchen beides: nur Papier, und keine Order ERZEUGEN.
 */
export async function brokerVerbindungLesend(
  uid: string,
  jetztMs: number = Date.now(),
): Promise<BrokerVerbindung | null> {
  const treffer = verbindungCache.get(uid);
  if (treffer && treffer.bis > jetztMs) return treffer.wert;
  try {
    const doc = await getFirestore().doc(`users/${uid}/private/broker`).get();
    const keyId = doc.get('keyId') as string | undefined;
    const gespeichert = doc.get('secretKey') as string | undefined;
    // Entschlüsseln (05.08.). `entschluessle` gibt Klartext-Altbestand
    // unverändert zurück und `null`, wenn ein Chiffrat nicht aufgeht —
    // falscher Hauptschlüssel oder manipulierte Daten. Beides darf nicht
    // als Zugangsdaten an einen Broker gehen.
    const secret = gespeichert ? entschluessle(gespeichert) : null;
    if (gespeichert && !secret) {
      logger.warn(`brokerVerbindung ${uid}: Geheimnis nicht entschlüsselbar`);
    }
    const wert: BrokerVerbindung | null =
      keyId && secret
        ? { mode: doc.get('mode') === 'live' ? 'live' : 'paper', schluessel: { keyId, secret } }
        : null;
    // Auch das NEGATIVE Ergebnis wird gemerkt: Konten ohne Broker sind der
    // Normalfall, und genau für sie wäre der Read je Trade reine Verschwendung.
    verbindungCache.set(uid, { bis: jetztMs + VERBINDUNG_TTL_MS, wert });
    // Gelesen heißt: kein Lesefehler mehr — AUSSER das Geheimnis ging nicht
    // auf (02.01.): Dann ist ein Broker hinterlegt, nur nicht benutzbar. Das
    // ist ein Problem, nicht „kein Broker".
    if (gespeichert && !secret) unlesbar.add(uid);
    else unlesbar.delete(uid);
    return wert;
  } catch (err) {
    // Nicht lesbar heißt: nicht routen. Im eigenen Buch weiterhandeln ist
    // die sichere Richtung — eine Order zu senden, deren Konto man nicht
    // kennt, ist es nicht. Ein Fehler wird NICHT gecacht: Er kann vorübergehend
    // sein, und ein gemerkter Fehlschlag würde eine Minute lang jedes Routing
    // stillschweigend abschalten.
    logger.warn(`brokerVerbindung ${uid} nicht lesbar`, err);
    unlesbar.add(uid);
    return null;
  }
}

/**
 * Merkzettel für „beim letzten Lesen ging es schief".
 *
 * ── Wozu (Audit 11.08.) ───────────────────────────────────────────────────
 *
 * `brokerVerbindungLesend` gibt für ZWEI verschiedene Sachverhalte `null`
 * zurück: „dieses Konto hat keinen Broker" (der Normalfall) und „ich konnte
 * nicht nachsehen" (ein Problem). Für das Routing ist beides gleich — nicht
 * routen ist in beiden Fällen richtig, und deshalb war das lange kein Fehler.
 *
 * Für die MELDUNG ist es das Gegenteil. `brokerAbgleich.ts` macht aus dem
 * `null` ein `zustand: 'kein_broker'`, und sein eigener Modulkopf beschreibt
 * genau, warum das falsch ist:
 *
 *   „Ohne sie sähe ein Konto, dessen Broker seit Stunden nicht antwortet, im
 *    Heartbeat exakt so aus wie eines ganz ohne Broker."
 *
 * Der Fall, gegen den `AbgleichZustand.fehler` gebaut wurde, trat über den
 * Firestore-Pfad also trotzdem ein: Das Konto verschwand aus `verbunden`,
 * und niemand sah es.
 *
 * Bewusst ein Merkzettel und kein Rückgabewert: Die Altschnittstelle bleibt
 * damit unverändert (`null` = nicht routen), und die einzige Stelle, die den
 * Unterschied BRAUCHT, fragt ihn ab. Der Eintrag hält nur bis zur nächsten
 * erfolgreichen Lesung — ein vorübergehender Fehler darf nicht dauerhaft als
 * Problem gemeldet werden.
 */
const unlesbar = new Set<string>();

/** War die letzte Leseprüfung dieses Kontos ein FEHLER (statt „kein Broker")? */
export function verbindungUnlesbar(uid: string): boolean {
  return unlesbar.has(uid);
}

/**
 * Wartefenster für LIMIT-Einstiege (~12 s): länger als die ~4 s der
 * Market-Orders, weil ein Limit am Entscheidungskurs eine Gegenseite
 * braucht — aber endlich, weil danach der K-2c-Storno aufräumt. Mehr
 * Geduld hieße mehr Scan-Laufzeit je Krypto-Einstieg, weniger hieße
 * praktisch nur Fehlversuche.
 */
export const LIMIT_WARTE_VERSUCHE = 12;
export const LIMIT_WARTE_PAUSE_MS = 1000;

export interface RoutingErgebnis {
  /** Wurde beim Broker ausgeführt? Nur dann darf gebucht werden. */
  ausgefuehrt: boolean;
  /** Echter Ausführungskurs — ersetzt die Schätzung im Buch. */
  fillPreis?: number;
  /** Tatsächlich ausgeführte Menge (kann bei Teilausführung kleiner sein). */
  fillMenge?: number;
  /** Order-Kennung beim Broker — die Brücke zwischen Buch und Depot. */
  brokerOrderId?: string;
  /** Klartext, falls nicht ausgeführt. Landet im Log, nicht im Buch. */
  grund?: string;
  /**
   * Der REST einer TEILGEFÜLLTEN, schließenden Order ist verifiziert
   * storniert bzw. war zwischenzeitlich selbst voll gefüllt (Root-Cause-
   * Befund 24.08.). Nur bei `true` darf `broker.ts`s `schlussMenge` die
   * Position VERKLEINERN statt sie ganz zu schließen — sonst bliebe der
   * Rest beim Broker unbeaufsichtigt weiterleben: „Position nur beim
   * Broker", das Muster, das wiederholt zu Reife-Zäsuren zwang, weil erst
   * eine manuelle Übernahme die Drift wieder einfing.
   */
  restStorniert?: boolean;
  /**
   * Diese Order ist beim Broker NICHT in einem Endzustand — oder ihr Verbleib
   * ist unbekannt (Drift-Paket 08.10.). Der Aufrufer merkt sie als offene
   * Order vor; der nächste Scan fragt sie nach und bucht, was inzwischen
   * gefüllt hat (`bucheOffeneOrders`). Vorher blieb genau hier die Lücke,
   * durch die der Broker „mehr hielt als das Buch": Ein später Fill hatte
   * keinen Weg mehr ins Buch.
   */
  offen?: OffeneOrderVermerk;
}

/** Was der nächste Lauf über eine offen gebliebene Order wissen muss. */
export interface OffeneOrderVermerk {
  /**
   * `einstieg_rest`: eröffnende Order nach Storno nicht im Endzustand —
   *   Rest kann noch füllen. `einstieg_unbekannt`: der Broker-Aufruf ist
   *   gescheitert, NACHDEM die Order angenommen worden sein kann (Netz,
   *   5xx, Timeout) — es gibt nur die Client-Kennung. `exit_offen`:
   *   schließende Order ohne Fill im Wartefenster, steht bewusst weiter.
   */
  art: 'einstieg_rest' | 'einstieg_unbekannt' | 'exit_offen';
  orderId?: string;
  clientOrderId: string;
  /**
   * Die Order wurde BEWUSST nicht storniert (`restStehenLassen`, 23.11.) —
   * nur dieser Zweig setzt das Merkmal. Der Nachlauf gewährt seine Geduld
   * ausschließlich Vermerken, die es tragen; ein Storno, der nicht zum
   * Endzustand kam, oder ein Netzfehler tragen es nicht und werden wie
   * bisher im nächsten Scan storniert (Red-Team 23.11., M3).
   */
  stehenGelassen?: true;
}

/** Endzustände einer Order — danach ändert sich `filled_qty` nicht mehr. */
/** Nachfragen nach einem angenommenen Storno einer SCHLIESSENDEN Order (je ~300 ms). */
export const SCHLIESSEND_STORNO_NACHFRAGEN = 12;
/** … und nie länger als diese Frist insgesamt (Wanduhr) — wie `STORNO_WARTE_FRIST_MS`. */
export const SCHLIESSEND_STORNO_FRIST_MS = 4000;

export const ORDER_ENDZUSTAENDE = new Set(['filled', 'canceled', 'expired', 'rejected', 'done_for_day']);

/**
 * Hat Alpaca die Order abgewiesen, weil die Stücke für eine ANDERE offene
 * Order reserviert sind (pur)? 403 mit „insufficient qty available for
 * order" bzw. dem Feld `held_for_orders`. Erkannt am WORTLAUT, nicht am
 * Code: 40310000 trägt bei Alpaca auch „insufficient buying power". Zu
 * wenig Kaufkraft und andere 403er (Wash-Trade, Kontosperre) zählen nicht.
 *
 * `routeOrder` wiederholt die Order daraufhin NICHT selbst (Red-Team 24.11.,
 * H1): Ob die Reservierung verschwindet, weil der Storno vollzogen ist oder
 * weil der Stop GEFÜLLT hat, sieht es nicht — im zweiten Fall träfe die
 * Wiederholung auf Bestand 0 und eröffnete einen Leerverkauf. Es meldet nur
 * den ehrlichen Grund (`stuecke_reserviert`); wer wiederholt, geht wieder
 * durch `schutzAufheben`, das den Verbleib des Stops prüft.
 */
export function stueckeReserviert(err: unknown): boolean {
  return (
    err instanceof AlpacaFehler &&
    err.status === 403 &&
    /insufficient qty available|held_for_orders/i.test(err.message)
  );
}

/**
 * Rest einer teilgefüllten ERÖFFNENDEN Order stornieren und die endgültige
 * Menge ermitteln (Befund 05.10., CCG; Prüfbefund desselben Tages).
 *
 * - Storno wirft (Netz) → genau ein zweiter Versuch.
 * - Danach bis zu drei Nachfragen, bis die Order in einem Endzustand steht:
 *   Alpaca storniert asynchron, im Zustand `pending_cancel` kann der Rest
 *   noch füllen — eine einzige Nachfrage direkt nach dem Storno sähe das nicht.
 * - Ergebnis ist die zuletzt gemeldete Gesamtmenge, oder `null`, wenn keine
 *   Nachfrage etwas Verwertbares lieferte (dann gilt die Fenster-Menge).
 * - Steht die Order am Ende NICHT im Endzustand, bleibt ein Restrisiko: ein
 *   späterer Fill erscheint im Abgleich als Fremdbestand. Das wird laut
 *   gemeldet statt verschwiegen.
 */
async function einstiegsRestStornieren(
  verbindung: BrokerVerbindung,
  orderId: string,
  symbol: string,
  sollMenge: number,
  pauseMs: number,
  fetchImpl: typeof fetch,
): Promise<{ filledQty: number; filledAvgPreis: number; endzustand: boolean } | null> {
  const schlaf = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  let storno: 'storniert' | 'weg' | 'nicht_stornierbar' | 'fehler' = 'fehler';
  for (let versuch = 0; versuch < 2 && storno === 'fehler'; versuch += 1) {
    try {
      storno = await alpacaOrderStornieren(verbindung.mode, orderId, verbindung.schluessel, fetchImpl);
    } catch (err) {
      logger.warn(`routeOrder ${symbol}: Storno des Einstiegs-Rests fehlgeschlagen (Versuch ${versuch + 1})`, err);
    }
  }
  let letzter: AlpacaOrderStand | null = null;
  let endzustand = false;
  for (let nachfrage = 0; nachfrage < 3; nachfrage += 1) {
    if (nachfrage > 0 && pauseMs > 0) await schlaf(pauseMs);
    try {
      const stand = await alpacaOrderAbfragen(verbindung.mode, orderId, verbindung.schluessel, fetchImpl);
      if (stand && stand.filledQty > 0 && stand.filledAvgPreis > 0) letzter = stand;
      // `null` (404): Alpaca kennt die Order nicht mehr — sie ist tot.
      if (!stand || ORDER_ENDZUSTAENDE.has(stand.status)) { endzustand = true; break; }
    } catch (err) {
      logger.warn(`routeOrder ${symbol}: Nachfrage nach Einstiegs-Storno fehlgeschlagen`, err);
    }
  }
  if (!endzustand) {
    logger.warn(
      `routeOrder ${symbol}: Einstieg (${letzter?.filledQty ?? 0}/${sollMenge}), Order ${orderId} `
        + `nicht im Endzustand (Storno: ${storno}) — wird als offene Order nachgefragt`,
    );
  }
  return letzter ? { filledQty: letzter.filledQty, filledAvgPreis: letzter.filledAvgPreis, endzustand } : null;
}

/**
 * Unsere eigene, noch laufende MARKET-Order gleicher Richtung für ein Symbol
 * — oder `null` (keine da, oder die Nachfrage ist gescheitert: dann wird
 * normal gehandelt, eine Prüfung darf keinen Exit verhindern). Erkannt an
 * der Client-Kennung, die mit der Nutzer-Kennung beginnt; Schutz-Stops
 * (Typ stop/stop_limit) und fremde Hand-Orders zählen nicht.
 */
export async function eigeneOffeneOrder(
  verbindung: BrokerVerbindung,
  uid: string,
  symbol: string,
  side: 'buy' | 'sell',
  fetchImpl: typeof fetch = fetch,
): Promise<{ id: string; clientOrderId: string; qty: number } | null> {
  try {
    const offen = await alpacaOrdersOffen(verbindung.mode, verbindung.schluessel, fetchImpl);
    const praefix = `${uid.replace(/[^A-Za-z0-9-]/g, '_')}-`;
    const treffer = offen.find(
      (o) => o.symbol === symbol && o.side === side && o.typ === 'market' && o.clientOrderId.startsWith(praefix),
    );
    return treffer ? { id: treffer.id, clientOrderId: treffer.clientOrderId, qty: treffer.qty } : null;
  } catch (err) {
    logger.warn(`routeOrder ${symbol}: offene Orders nicht lesbar — Exit geht normal raus`, err);
    return null;
  }
}

/** Endgültig tot — bewusst ohne `replaced`: Dort lebt eine Nachfolge-Order. */
const ORDER_TOT: ReadonlySet<string> = new Set(['canceled', 'expired', 'rejected']);
/**
 * Abstand vor dem n-ten neuen Versuch eines Ausstiegs (Minuten seit dem Ende
 * der letzten Order). Der erste kommt sofort; lehnt der Broker dauernd ab,
 * werden es wenige am Tag statt einer je Minute. Die Nummern zählen je
 * UTC-Tag neu — ein Ausstieg ist damit nie für immer blockiert.
 */
export const EXIT_WIEDERHOLUNG_RUHE_MIN: readonly number[] = [0, 5, 15, 60, 120, 240];

/**
 * Eine Order beim Broker platzieren und auf die Ausführung warten.
 *
 * Gibt `ausgefuehrt: false` zurück, wenn irgendetwas nicht stimmt — der
 * Aufrufer bucht dann NICHTS. Das ist die wichtige Richtung: Lieber ein
 * Trade, der im Buch fehlt und beim nächsten Abgleich auffällt, als einer,
 * der gebucht ist und nie stattgefunden hat.
 */
export async function routeOrder(
  verbindung: BrokerVerbindung,
  auftrag: {
    uid: string;
    symbol: string;
    side: 'buy' | 'sell';
    qty: number;
    /** Lauf-Kennung (scanId) — bindet die Order-ID an den Lauf, nicht an die Uhr. */
    laufId: string;
    /**
     * Bei `kein_fill` die Order stornieren (Audit 13.08., K-2c)?
     *
     * Nur für ERÖFFNENDE Orders gesetzt: Eine ungefüllte Kauf-Order, die
     * beim Broker weiterarbeitet, füllt Minuten später — während der
     * nächste Scan mit frischer Kennung erneut kauft. Ergebnis: doppelte
     * Position, eine davon ohne Buch und ohne Stop.
     *
     * Für SCHLIESSENDE Orders bleibt der Schalter aus, mit Absicht: Ein
     * später Fill eines Exits ist erwünscht (die Stücke sind dann weg), und
     * der nächste Lauf findet ihn über die positionsstabile Kennung wieder
     * (siehe Duplicate-Pfad unten) und bucht ihn nach.
     */
    stornoBeiKeinFill?: boolean;
    /**
     * Gesetzt (> 0): als LIMIT-Order senden statt Market (Hebel 1b, 15.08.
     * — Krypto-Einstiege zahlen Maker- statt Taker-Gebühr).
     *
     * Wird NUR für eröffnende Orders (`stornoBeiKeinFill`) beachtet, hart
     * hier im Routing statt beim Aufrufer: Ein Limit auf einer
     * SCHLIESSENDEN Order könnte einen Exit verhindern — und Exits dürfen
     * niemals erschwert werden. Der Storno-Pfad garantiert zugleich, dass
     * ein ungefüllter Limit-Einstieg nicht beim Broker liegen bleibt.
     */
    limitPreis?: number;
    /**
     * Diese Order schließt eine Position (Root-Cause-Befund 24.08.).
     *
     * Nur dann wird eine TEILAUSFÜHRUNG mit einem verifizierten Storno-
     * Versuch des Rests nachbereitet (s. `RoutingErgebnis.restStorniert`).
     * Eröffnende Orders (`stornoBeiKeinFill`) storniert seit 05.10. ebenfalls
     * den Rest einer Teilausführung und buchen die danach verifizierte
     * Menge — s. Block „Teilausführung einer ERÖFFNENDEN Order".
     */
    schliessend?: boolean;
    /**
     * Eröffnende Order, die im Wartefenster GAR NICHT gefüllt hat, STEHEN
     * LASSEN statt stornieren (23.11.) — der Nachlauf (`bucheOffeneOrders`)
     * bucht, was sie füllt, und storniert sie nach Ablauf seiner Geduld.
     *
     * Stehen bleibt sie nur, solange sie ungefüllt ist: Sobald ein Teil
     * gefüllt hat, wird der Rest storniert wie immer. Sonst lägen eine
     * Buch-Position und eine arbeitende Kauf-Order desselben Symbols
     * nebeneinander — Alpaca weist dann jede Verkaufs-Order als Wash-Trade
     * ab (403), also den Schutz-Stop UND jeden Exit (Red-Team 23.11., H1/H2).
     * Ein Einstieg wird dadurch höchstens kleiner als geplant.
     *
     * Der Storno (K-2c) schützt vor einer Doppelposition: Eine Kauf-Order,
     * die weiterarbeitet, während der nächste Scan dasselbe Symbol erneut
     * kauft. Diese Gefahr gibt es nur bei Einstiegswegen, die wiederholt
     * kaufen. Die Kurzfrist-Umkehr kauft je Plan genau EINMAL, und der Scan
     * eröffnet für Umkehr-Konten nichts — dort wirft der Storno nur Käufe
     * weg: Am 23.11. füllte Alpaca um 09:35 ET binnen 12 s 1 von 2 PFE und
     * 0 von 1 XLF, der Rest wurde storniert (10.11.: CVX, PM, XOM; 13.11.:
     * ABT 2 von 3). Gemessen wird damit eine Strategie, die ihre Signale
     * am Broker gar nicht bekommt.
     *
     * Nur wirksam zusammen mit `stornoBeiKeinFill` (eröffnende Order) und
     * nur vom Aufrufer zu setzen, der die Einmaligkeit garantiert.
     */
    restStehenLassen?: boolean;
    /** Nummer des Versuchs, wenn frühere Ausstiegs-Orders tot sind (setzt nur `routeOrder` selbst). */
    wiederholung?: number;
  },
  fetchImpl: typeof fetch = fetch,
  warteOpts: { versuche?: number; pauseMs?: number } = {},
): Promise<RoutingErgebnis> {
  if (!(auftrag.qty > 0)) return { ausgefuehrt: false, grund: 'menge_null' };

  const limitPreis =
    auftrag.stornoBeiKeinFill === true &&
    typeof auftrag.limitPreis === 'number' &&
    auftrag.limitPreis > 0
      ? auftrag.limitPreis
      : undefined;
  /* Ein Limit am Entscheidungskurs füllt nicht in Sekunden wie eine
   * Market-Order — es braucht eine Gegenseite. Das Wartefenster ist deshalb
   * länger (~12 s statt ~4 s), aber nur, wenn der Aufrufer nichts
   * Eigenes vorgibt; danach greift derselbe Storno wie bisher. */
  /* Eröffnende Order: Teilfills im Fenster abwarten statt beim ersten Poll
   * zurückzukehren (Prüfbefund 05.10., s. `warteAufFill`). */
  const eroeffnend = auftrag.stornoBeiKeinFill === true && auftrag.schliessend !== true;
  const warte = {
    ...(limitPreis !== undefined && warteOpts.versuche === undefined && warteOpts.pauseMs === undefined
      ? { versuche: LIMIT_WARTE_VERSUCHE, pauseMs: LIMIT_WARTE_PAUSE_MS }
      : warteOpts),
    ...(eroeffnend ? { teilfillAbwarten: true } : {}),
  };

  const coid = clientOrderId(
    auftrag.uid,
    auftrag.symbol,
    auftrag.side,
    auftrag.qty,
    (auftrag.wiederholung ?? 0) > 0
      ? `${auftrag.laufId}-n${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${auftrag.wiederholung}`
      : auftrag.laufId,
  );

  try {
    const sende = (): ReturnType<typeof alpacaOrder> => alpacaOrder(
      verbindung.mode,
      {
        symbol: auftrag.symbol,
        side: auftrag.side,
        qty: auftrag.qty,
        clientOrderId: coid,
        ...(limitPreis !== undefined ? { limitPreis } : {}),
      },
      verbindung.schluessel,
      fetchImpl,
    );
    const order = await sende();
    if (!order.id) return { ausgefuehrt: false, grund: 'keine_order_id' };

    const fill = await warteAufFill(
      verbindung.mode,
      order.id,
      verbindung.schluessel,
      warte,
      fetchImpl,
    );
    if (!fill || !(fill.ausfuehrungskurs > 0)) {
      if (eroeffnend && auftrag.restStehenLassen === true) {
        /* Kein Storno, solange NICHTS gefüllt ist: Die Order arbeitet
         * weiter, der Nachlauf bucht ihren Fill (Begründung am Parameter).
         * Vorher EINE Nachfrage, damit „läuft noch" nicht behauptet wird, wo
         * der Broker die Order abgelehnt hat (`warteAufFill` gibt für beides
         * null zurück), ein Fill in der letzten Sekunde gleich gebucht wird —
         * und ein inzwischen angelaufener Teilfill in den Storno-Pfad geht.
         * Scheitert die Nachfrage, gilt die vorsichtige Lesart: Vermerk; der
         * Nachlauf storniert, sobald er einen Fill sieht. */
        const stand = await alpacaOrderAbfragen(verbindung.mode, order.id, verbindung.schluessel, fetchImpl)
          .catch(() => null);
        if (stand && ORDER_ENDZUSTAENDE.has(stand.status)) {
          if (stand.filledQty > 0 && stand.filledAvgPreis > 0) {
            return { ausgefuehrt: true, fillPreis: stand.filledAvgPreis, fillMenge: stand.filledQty, brokerOrderId: order.id };
          }
          return { ausgefuehrt: false, grund: 'kein_fill' };
        }
        if (!stand || !(stand.filledQty > 0)) {
          return {
            ausgefuehrt: false,
            grund: 'order_laeuft',
            offen: { art: 'einstieg_rest', orderId: order.id, clientOrderId: coid, stehenGelassen: true },
          };
        }
        // Inzwischen TEILgefüllt: nicht stehen lassen (Begründung am
        // Parameter) — weiter in den Storno-Pfad direkt darunter.
      }
      if (auftrag.stornoBeiKeinFill) {
        /* Die Order darf nicht weiterarbeiten (Begründung am Parameter).
         * Derselbe Helfer wie bei der Teilausführung (Prüfbefund 05.10.):
         * Storno mit zweitem Versuch, dann Nachfrage bis zum Endzustand.
         * Vorher wurde nach einem angenommenen Storno gar nicht nachgefragt —
         * ein Fill im Zustand `pending_cancel` wurde so zum Waisen. */
        const stand = await einstiegsRestStornieren(
          verbindung,
          order.id,
          auftrag.symbol,
          auftrag.qty,
          warteOpts.pauseMs ?? 300,
          fetchImpl,
        );
        const offenRest: Pick<RoutingErgebnis, 'offen'> = stand?.endzustand === true
          ? {}
          : { offen: { art: 'einstieg_rest', orderId: order.id, clientOrderId: coid } };
        if (stand) {
          return {
            ausgefuehrt: true,
            fillPreis: stand.filledAvgPreis,
            fillMenge: stand.filledQty,
            brokerOrderId: order.id,
            ...offenRest,
          };
        }
        return { ausgefuehrt: false, grund: 'kein_fill', ...offenRest };
      }
      // Schließende Order: Sie bleibt bewusst stehen — ein später Fill ist
      // erwünscht. Vermerkt als offene Order, damit der nächste Scan ihn
      // auch dann bucht, wenn kein weiterer Exit mehr versucht wird
      // (Drift-Paket 08.10.: vorher nur über den Duplicate-Pfad).
      return {
        ausgefuehrt: false,
        grund: 'kein_fill',
        offen: { art: 'exit_offen', orderId: order.id, clientOrderId: coid },
      };
    }

    /* Teilausführung einer ERÖFFNENDEN Order (Befund 05.10., CCG).
     *
     * Bis heute galt hier: „eine eröffnende Teilausführung braucht keinen
     * Sonderfall — sie bucht genau die gefüllte Menge". Das stimmt nur, wenn
     * der Rest danach tot ist. Bei einer Market-`day`-Order ist er es nicht:
     * Sie arbeitet weiter. Am 05.10. meldete der erste Poll 53 von 1.433 CCG
     * (dünner Kleinwert), gebucht wurden 53, gefüllt hat die Order danach
     * komplett — 1.380 Stück lagen beim Broker ohne Buch, ohne Stop, ohne
     * Exit. Die Nachbuchung (`bucheUnverbuchteFills`) sieht diesen Fall nicht,
     * weil die Order-Kennung ja gebucht IST.
     *
     * Deshalb: erst das Wartefenster ausschöpfen (`teilfillAbwarten`), dann
     * den Rest stornieren und bis zum ENDZUSTAND nachfragen (Alpaca storniert
     * asynchron — `pending_cancel` kann noch füllen). Gebucht wird die zuletzt
     * gemeldete Gesamtmenge. Ein Einstieg wird dadurch höchstens KLEINER als
     * geplant, nie größer — und das Buch folgt dem Broker statt einer
     * eingefrorenen Zwischenmenge. Details in `einstiegsRestStornieren`.
     *
     * Gekoppelt an `stornoBeiKeinFill`, das der Buchungspfad für jede
     * eröffnende Order setzt (broker.ts) — dieselbe Absicht: Eine eröffnende
     * Order darf nach dem Wartefenster nicht unbeaufsichtigt weiterarbeiten. */
    if (eroeffnend && fill.status === 'partially_filled' && fill.qty < auftrag.qty) {
      const stand = await einstiegsRestStornieren(
        verbindung,
        order.id,
        auftrag.symbol,
        auftrag.qty,
        warteOpts.pauseMs ?? 300,
        fetchImpl,
      );
      if (stand) {
        return {
          ausgefuehrt: true,
          fillPreis: stand.filledAvgPreis,
          fillMenge: stand.filledQty,
          brokerOrderId: order.id,
          ...(stand.endzustand ? {} : { offen: { art: 'einstieg_rest', orderId: order.id, clientOrderId: coid } }),
        };
      }
      // Nichts Verwertbares nachgefragt — die Menge aus dem Wartefenster
      // gilt, und die Order wird als offen vorgemerkt.
      return {
        ausgefuehrt: true,
        fillPreis: fill.ausfuehrungskurs,
        fillMenge: fill.qty,
        brokerOrderId: order.id,
        offen: { art: 'einstieg_rest', orderId: order.id, clientOrderId: coid },
      };
    }

    /* Teilausführung einer SCHLIESSENDEN Order (Root-Cause-Befund 24.08.,
     * Owner-Meldung: „jedesmal wenn ich depot vom broker komplett neu
     * übernehme wird mein reife-Zustand zurückgesetzt").
     *
     * Ohne diesen Block wurde jede Teilausführung blind wie eine volle
     * behandelt — der Aufrufer bucht `fillMenge` und schließt die GANZE
     * Position (`schlussMenge` ohne Zusicherung), während der unausgeführte
     * Rest der Verkaufsorder beim Broker unbeaufsichtigt weiterlief. Blieb
     * er offen (Tagesende, dünnes Buch), hielt der Broker Stücke, von denen
     * das Buch nichts mehr wusste: „Position nur beim Broker" — genau das
     * Muster, das jeden manuellen „Depot übernehmen"-Klick zur Reife-Zäsur
     * machte, weil eine ECHTE Kapitalverschiebung importiert wurde.
     *
     * Derselbe verifizierte Storno wie im `kein_fill`-Zweig oben: Nur bei
     * bestätigtem `storniert`/`weg` gilt der Rest als tot, und NUR DANN
     * `restStorniert: true`. Jeder andere Ausgang (Storno schlägt fehl,
     * `nicht_stornierbar` ohne Vollfüllung) lässt `restStorniert`
     * unbestimmt — der sichere Fallback von #436 bleibt: `schlussMenge`
     * schließt dann die GANZE Position, eine zu große Buchung ist ein
     * Fehler in den Zahlen, eine ungedeckte Rest-Position ein Fehler mit
     * Richtung.
     *
     * Beide Erfolgsfälle (bestätigter Storno, verifizierte Vollfüllung)
     * geben SOFORT mit `restStorniert: true` zurück, sobald die Nachfrage
     * eine verwertbare Menge liefert — der sichere Fallback ist deshalb
     * einfach: Läuft dieser Block ohne `return` durch, gilt unten die
     * eingefrorene `fill`-Menge OHNE Zusicherung. */
    if (
      auftrag.schliessend === true &&
      fill.status === 'partially_filled' &&
      fill.qty < auftrag.qty
    ) {
      try {
        const storno = await alpacaOrderStornieren(
          verbindung.mode,
          order.id,
          verbindung.schluessel,
          fetchImpl,
        );
        if (storno === 'storniert' || storno === 'weg') {
          // Zwischen dem Poll oben (der `fill.qty` befüllt hat) und dieser
          // Storno-Antwort liegt ein voller Netzwerk-Roundtrip — lief in
          // diesem Fenster noch ein weiterer Teilfill nach, wäre `fill.qty`
          // zu klein und der Broker hielte real weniger frei, als das Buch
          // nach `restStorniert:true` annähme (Red-Team-Befund 24.08.:
          // derselbe Race, den der `nicht_stornierbar`-Zweig direkt
          // darunter schon ernst nimmt). Deshalb IMMER frisch nachfragen
          // und die dabei gemeldete Menge buchen statt der eingefrorenen.
          let stand = await alpacaOrderAbfragen(
            verbindung.mode,
            order.id,
            verbindung.schluessel,
            fetchImpl,
          );
          /* BEFUND 25.12. (Messung #590, bestätigt am 22.12.): Alpaca bestätigt
           * den Storno zuerst nur als `pending_cancel` — der Rest kann noch
           * füllen. Wer `restStorniert: true` auf eine lebende Order gibt,
           * lässt das Buch mit einem Rest rechnen, den der Broker längst
           * verkauft hat: AGL 13 von 15 und CLYM 6 von 33 wurden gebucht,
           * beim Broker füllten danach 15 bzw. 27 — Buch 2/27 gegen Broker
           * 0/6, drei Tage Abgleich-Sperre. Deshalb bis zum ENDZUSTAND
           * nachfragen (wie `schutzAufheben`/`einstiegsRestStornieren`) und
           * die dort gemeldete Endmenge buchen. */
          const stornoStart = Date.now();
          for (
            let nachfrage = 1;
            stand && !ORDER_ENDZUSTAENDE.has(stand.status) && nachfrage < SCHLIESSEND_STORNO_NACHFRAGEN;
            nachfrage += 1
          ) {
            const pauseMs = warteOpts.pauseMs ?? 300;
            if (pauseMs > 0) await new Promise<void>((r) => setTimeout(r, pauseMs));
            /* Frist auf der WANDUHR (Red-Team 25.12., F1): Jede Nachfrage hat
             * für sich 15 s Timeout — ohne Gesamtfrist hielte ein hängender
             * Broker einen Exit minutenlang auf und sprengte den Puls (55 s).
             * Dieselbe Regel wie `warteAufStornoEnde`. */
            const rest = SCHLIESSEND_STORNO_FRIST_MS - (Date.now() - stornoStart);
            if (rest <= 0) break;
            const neuer = await Promise.race([
              alpacaOrderAbfragen(verbindung.mode, order.id, verbindung.schluessel, fetchImpl).catch(
                () => undefined,
              ),
              new Promise<'zeit'>((r) => setTimeout(() => r('zeit'), rest)),
            ]);
            if (neuer === 'zeit') break;
            // Nachfrage scheitert: der letzte gute Stand bleibt; 404 (`null`)
            // heißt „Order weg" und beendet die Schleife.
            if (neuer === undefined) continue;
            if (neuer === null) break;
            stand = neuer;
          }
          if (stand && stand.filledQty > 0 && stand.filledAvgPreis > 0) {
            if (!ORDER_ENDZUSTAENDE.has(stand.status)) {
              /* Auch nach dem Warten nicht im Endzustand: KEINE Zusicherung.
               * `schlussMenge` schließt dann die GANZE Position — eine zu
               * große Buchung (Fehler in den Zahlen) statt eines Buch-Rests,
               * den der Broker womöglich längst verkauft hat (Fehler mit
               * Richtung, s. Blockkommentar oben). */
              logger.warn(
                `routeOrder ${auftrag.symbol}: schließender Teilfill ${stand.filledQty} von ${auftrag.qty} — Rest-Storno angenommen, Order ${order.id} aber nach ${SCHLIESSEND_STORNO_NACHFRAGEN} Nachfragen noch im Zustand ${stand.status}; KEINE Rest-Zusicherung (ganze Position wird geschlossen)`,
              );
              return {
                ausgefuehrt: true,
                fillPreis: stand.filledAvgPreis,
                fillMenge: stand.filledQty,
                brokerOrderId: order.id,
              };
            }
            return {
              ausgefuehrt: true,
              fillPreis: stand.filledAvgPreis,
              fillMenge: stand.filledQty,
              brokerOrderId: order.id,
              restStorniert: true,
            };
          }
          // Abfrage lieferte nichts Verwertbares (z. B. inzwischen 404) —
          // sicherer Fallback: restStorniert bleibt unbestimmt, die
          // eingefrorene `fill`-Menge von oben gilt, schlussMenge schließt
          // dann die GANZE Position (s. Blockkommentar oben).
        } else if (storno === 'nicht_stornierbar') {
          // Zwischen Poll und Storno doch noch vollständig gefüllt — dann
          // ist der „Rest" nicht tot, sondern längst ausgeführt. Frisch
          // abfragen und, wenn die GANZE Order jetzt gefüllt ist, die
          // tatsächliche Gesamtmenge melden (schlussMenge schließt bei
          // `gewuenscht >= posQty` ohnehin ganz — kein Sonderfall nötig).
          const stand = await alpacaOrderAbfragen(
            verbindung.mode,
            order.id,
            verbindung.schluessel,
            fetchImpl,
          );
          if (stand && stand.filledQty >= auftrag.qty && stand.filledAvgPreis > 0) {
            return {
              ausgefuehrt: true,
              fillPreis: stand.filledAvgPreis,
              fillMenge: stand.filledQty,
              brokerOrderId: order.id,
              restStorniert: true,
            };
          }
          // Weiterhin nur teilgefüllt — restStorniert bleibt unbestimmt.
        }
      } catch (err) {
        logger.warn(
          `routeOrder ${auftrag.symbol}: Storno des Teilfill-Rests fehlgeschlagen — `
            + `Order ${order.id} arbeitet womöglich weiter`,
          err,
        );
        // restStorniert bleibt unbestimmt — sicherer Fallback (s. o.).
      }
    }

    // Kein Storno-Versuch nötig ODER er lieferte keine verwertbare
    // Verifikation — beide Erfolgsfälle oben haben bereits mit
    // `restStorniert: true` zurückgegeben. Hier gilt der sichere Fallback:
    // `restStorniert` bleibt unbestimmt, schlussMenge schließt GANZ.
    return {
      ausgefuehrt: true,
      fillPreis: fill.ausfuehrungskurs,
      fillMenge: fill.qty > 0 ? fill.qty : auftrag.qty,
      brokerOrderId: order.id,
    };
  } catch (err) {
    /* 422 „client_order_id must be unique" (Audit 13.08., K-2e): Die
     * Kennung ist bereits verbraucht — es GIBT diese Order also schon.
     * Bisher endete das als anonymer broker_fehler, und ein Exit mit
     * positionsstabiler Kennung (`exit-<openedAt>`) blieb für immer
     * verklemmt: jede Wiederholung 422, der Fill der Ur-Order nie gebucht.
     * Jetzt wird nachgeschlagen statt geraten: Hat die Ur-Order gefüllt,
     * ist DAS das Ergebnis dieses Aufrufs. */
    if (err instanceof AlpacaFehler && err.status === 422 && /unique/i.test(err.message)) {
      try {
        const alt = await alpacaOrderPerClientId(
          verbindung.mode,
          coid,
          verbindung.schluessel,
          fetchImpl,
        );
        /* Eröffnende Ur-Order, die NOCH arbeitet (Prüfbefund 05.10.): wie ein
         * frischer Einstieg behandeln — Fenster abwarten, Rest stornieren,
         * Endzustand buchen. Sonst würde eine teilgefüllte Ur-Order mit ihrer
         * Zwischenmenge gebucht und arbeitete weiter: das CCG-Muster. */
        if (alt && eroeffnend && !ORDER_ENDZUSTAENDE.has(alt.status)) {
          const fill = await warteAufFill(verbindung.mode, alt.id, verbindung.schluessel, warte, fetchImpl);
          if (fill && fill.status === 'filled' && fill.ausfuehrungskurs > 0) {
            return { ausgefuehrt: true, fillPreis: fill.ausfuehrungskurs, fillMenge: fill.qty, brokerOrderId: alt.id };
          }
          const stand = await einstiegsRestStornieren(
            verbindung,
            alt.id,
            auftrag.symbol,
            auftrag.qty,
            warteOpts.pauseMs ?? 300,
            fetchImpl,
          );
          const menge = stand?.filledQty ?? fill?.qty ?? 0;
          const preis = stand?.filledAvgPreis ?? fill?.ausfuehrungskurs ?? 0;
          const offenAlt: Pick<RoutingErgebnis, 'offen'> = stand?.endzustand === true
            ? {}
            : { offen: { art: 'einstieg_rest', orderId: alt.id, clientOrderId: coid } };
          if (menge > 0 && preis > 0) {
            return { ausgefuehrt: true, fillPreis: preis, fillMenge: menge, brokerOrderId: alt.id, ...offenAlt };
          }
          return { ausgefuehrt: false, grund: 'kein_fill', ...offenAlt };
        }
        if (alt && alt.filledAvgPreis > 0 && alt.filledQty > 0) {
          logger.info(
            `routeOrder ${auftrag.symbol}: Ur-Order zur Kennung gefunden und Fill übernommen`,
          );
          return {
            ausgefuehrt: true,
            fillPreis: alt.filledAvgPreis,
            fillMenge: alt.filledQty,
            brokerOrderId: alt.id,
          };
        }
        if (alt && ['new', 'accepted', 'partially_filled', 'pending_new'].includes(alt.status)) {
          const fill = await warteAufFill(
            verbindung.mode,
            alt.id,
            verbindung.schluessel,
            warte,
            fetchImpl,
          );
          if (fill && fill.ausfuehrungskurs > 0) {
            return {
              ausgefuehrt: true,
              fillPreis: fill.ausfuehrungskurs,
              fillMenge: fill.qty > 0 ? fill.qty : auftrag.qty,
              brokerOrderId: alt.id,
            };
          }
          return { ausgefuehrt: false, grund: 'kein_fill' };
        }
        /* Tote Ausstiegs-Order ohne einen einzigen Fill (Red-Team 02.01.2027):
         * Die Kennung eines Exits hängt an der Position, damit eine laufende
         * Order nie verdoppelt wird. Ist sie aber gestorben, blockierte sie
         * JEDEN weiteren Ausstieg derselben Menge — für immer. Nachweislich tot
         * und nichts verkauft heißt: neu senden, unter der nächsten Nummer.
         * Auch die ist für parallele Läufe dieselbe, doppelt verkauft wird nie.
         * Vorher der Bestand beim Broker: Hat der Inhaber die Order storniert
         * und selbst verkauft, wäre der neue Verkauf ein Leerverkauf. */
        if (auftrag.schliessend === true && alt && ORDER_TOT.has(alt.status) && !(alt.filledQty > 0)) {
          const n = auftrag.wiederholung ?? 0;
          const ruhe = EXIT_WIEDERHOLUNG_RUHE_MIN[n];
          if (ruhe === undefined) {
            logger.error(`routeOrder ${auftrag.symbol}: Ausstieg heute ${n}-mal ohne Fill beendet (zuletzt ${alt.status}) — nächster Versuch morgen, bitte prüfen`);
          } else if (!(Date.now() - Date.parse(alt.geaendertAm ?? '') < ruhe * 60_000)) {
            const bestand = await alpacaPosition(verbindung.mode, auftrag.symbol, verbindung.schluessel, fetchImpl);
            if (bestand !== null && bestand.seite === (auftrag.side === 'sell' ? 'long' : 'short')) {
              logger.warn(`routeOrder ${auftrag.symbol}: frühere Ausstiegs-Order ${alt.status} ohne Fill — neuer Versuch ${n + 1}`);
              return await routeOrder(verbindung, { ...auftrag, wiederholung: n + 1 }, fetchImpl, warteOpts);
            }
            logger.error(`routeOrder ${auftrag.symbol}: Ausstieg nicht neu gesendet — der Broker hält die Position nicht (mehr)`);
          }
        }
        // Ur-Order tot ohne Fill (canceled/expired/rejected): nichts zu
        // buchen. Der Grund benennt es, damit das Log nicht „Fehler" sagt,
        // wo „nichts passiert" die Wahrheit ist.
        return { ausgefuehrt: false, grund: 'duplicate_ohne_fill' };
      } catch (nachschlag) {
        logger.warn(`routeOrder ${auftrag.symbol}: Duplicate-Nachschlag fehlgeschlagen`, nachschlag);
        return { ausgefuehrt: false, grund: 'broker_fehler' };
      }
    }
    // Die Fehlermeldung kann die Antwort des Brokers enthalten; sie geht
    // durch `keineSchluesselImText` in alpacaFetch, bevor sie hier ankommt.
    const text = err instanceof Error ? err.message : String(err);
    logger.warn(`routeOrder ${auftrag.symbol} ${auftrag.side}: ${text.slice(0, 200)}`);
    // Abgewiesen, nichts angelegt — und der Aufrufer darf es später erneut
    // versuchen (s. `stueckeReserviert`).
    if (auftrag.schliessend === true && stueckeReserviert(err)) {
      return { ausgefuehrt: false, grund: 'stuecke_reserviert' };
    }
    /* Eröffnende Order mit UNBEKANNTEM Verbleib (Drift-Paket 08.10.): Der
     * Fehler kann NACH der Annahme durch Alpaca gekommen sein (Netz, 5xx,
     * Timeout). Dann füllt eine Market-Order trotzdem — bisher ohne Buch,
     * ohne Stop, und der nächste Scan kaufte unter neuer Kennung noch
     * einmal. Die Client-Kennung reicht, um sie wiederzufinden. */
    return {
      ausgefuehrt: false,
      grund: 'broker_fehler',
      ...(eroeffnend ? { offen: { art: 'einstieg_unbekannt', clientOrderId: coid } } : {}),
    };
  }
}

/**
 * Handels-Eigenschaften eines Symbols, wie Alpaca sie kennt — mit Cache
 * (Alpaca-Sync 05.08., MILESTONES „Weitere Alpaca-Synchronisierung" Punkt 1).
 *
 * Warum das überhaupt: Wir haben zwei Eigenschaften bisher GERATEN.
 * `fractionable` war „Klasse ist Krypto" — dabei erlaubt Alpaca Bruchstücke
 * für die meisten US-Aktien, und ein kleines Konto scheiterte bei uns an
 * „qty_unter_1", wo es beim Broker längst 0,4 Stück kaufen dürfte. Und ob
 * ein Papier LEIHBAR ist, erfuhren wir erst durch die abgelehnte
 * Short-Order — ein vermeidbarer Fehlversuch samt Log-Lärm.
 *
 * ── Cache-Aufbau ──────────────────────────────────────────────────────────
 *
 * Zwei Stufen, beide global statt je Nutzer — die Eigenschaften eines
 * Papiers sind für alle Konten identisch, es wäre Verschwendung, sie je uid
 * zu halten:
 *
 *   1. Prozess-Map (bis Kaltstart) — deckt die Trades EINES Scans ab.
 *   2. `meta/alpacaAssets` in Firestore, ein Feld je Symbol, 24 h gültig —
 *      deckt alle Instanzen und Kaltstarts ab. Eigenschaften ändern sich
 *      praktisch nie unterjährig; 24 h sind konservativ genug.
 *
 * Auch „Alpaca kennt das Symbol nicht" (404 → `bekannt: false`) wird
 * gemerkt: Der halbe Katalog (Indizes, Forex, Futures) existiert dort gar
 * nicht, und genau diese Symbole würden sonst täglich neu angefragt.
 * FEHLER (Netz, 5xx) werden dagegen NICHT persistiert — nur kurz in der
 * Prozess-Map, damit ein wackliger Moment nicht jeden Trade des Scans mit
 * einem eigenen Fehlversuch belastet.
 */
const ASSET_TTL_MS = 24 * 3_600_000;
const ASSET_FEHLER_TTL_MS = 5 * 60_000;

/**
 * Schreibweisen-Stand, unter dem ein Cache-Eintrag entstanden ist.
 *
 * ── Warum eine Antwort ablaufen kann, ohne alt zu sein (10.08.) ───────────
 *
 * `bekannt: false` heißt nicht „dieses Papier gibt es nicht", sondern „auf
 * DIESE Frage kam 404". Ändert sich die Frage — und genau das tut sie, wenn
 * `zuAlpacaSymbol` eine Schreibweise dazulernt —, dann beantwortet der alte
 * Eintrag eine Frage, die wir nicht mehr stellen.
 *
 * Ohne diesen Marker liefe der BRK-B-Fix ins Leere: Der Cache-Eintrag von
 * heute Nachmittag („BRK-B kennt Alpaca nicht", entstanden aus der Anfrage
 * `/v2/assets/BRK-B`) würde noch bis morgen jeden Einstieg blockieren,
 * obwohl die neue Anfrage längst `/v2/assets/BRK.B` lautet und Erfolg hätte.
 * Dieselbe Falle träfe die kompakte Krypto-Schreibweise.
 *
 * Die Nummer wird bei JEDER Änderung an der Symbolübersetzung erhöht.
 * Positive Einträge bleiben verwendbar — was Alpaca einmal kannte, kennt es
 * weiter; nur die Absagen sind an ihre Fragestellung gebunden.
 */
export const SCHREIBWEISE_V = 3;

/**
 * Was wir über ein Symbol beim Broker wissen — DREI Zustände, nicht zwei.
 *
 * Der Modulkopf sagt seit dem 05.08. „Fehler ≠ ‚gibt es nicht'", und der
 * Cache trennt beides auch. Die Rückgabe tat es nicht: `assetAuskunft` gab
 * für BEIDE Fälle `null`, und der Aufrufer fiel deshalb bei einem 404
 * genauso auf Schätzungen zurück wie bei einem Netzfehler — er schickte also
 * eine Eröffnungs-Order für ein Symbol los, von dem er bereits WUSSTE, dass
 * Alpaca es nicht führt. Die Ablehnung kam dann vom Broker.
 *
 *   `bekannt` — Alpaca kennt das Papier, Eigenschaften liegen vor.
 *   `fehlt`   — Alpaca antwortet 404. Eine Eröffnung hier ist zwecklos.
 *   `unklar`  — Netz oder 5xx. Keine Aussage; Metadaten dürfen den Handel
 *               verbessern, nie verhindern (Regel vom 05.08.).
 */
export type AssetStand =
  | { art: 'bekannt'; asset: AlpacaAsset }
  | { art: 'fehlt' }
  | { art: 'unklar' };

const assetCache = new Map<string, { bis: number; stand: AssetStand }>();

/** Für Tests: Prozess-Cache leeren. */
export function vergissAssets(): void {
  assetCache.clear();
}

/**
 * Wie viele Dokumente den Asset-Cache tragen.
 *
 * ── Audit-Befund 11.08. ───────────────────────────────────────────────────
 *
 * Bis hierher lag der gesamte Cache in EINEM Dokument (`meta/alpacaAssets`),
 * ein Feld je Symbol. Bei den 166 Katalog-Symbolen von heute sind das etwa
 * 30 KB — unauffällig. Der laufende Umbau zieht aber das gesamte
 * Alpaca-Universum in die Rangliste, und das sind über 11.000 handelbare
 * Papiere. Bei rund 180 Byte je Eintrag (sieben Felder plus Zeitstempel und
 * Feldnamen) reißt das Dokument die harte 1-MB-Grenze von Firestore.
 *
 * Was dann passiert, ist tückisch: Der Schreibvorgang scheitert, der
 * `.catch` macht daraus eine Warnung, und der Cache friert ein. Jedes neue
 * Symbol geht ab da bei JEDEM Scan live an Alpaca — langsamer, teurer, und
 * die einzige Spur ist eine Logzeile unter tausenden.
 *
 * ── Warum Shards und nicht ein Dokument je Symbol ─────────────────────────
 *
 * Firestore rechnet je gelesenem DOKUMENT, nicht je Byte. Ein Dokument je
 * Symbol wäre also genauso teuer wie heute (ein Read je Abfrage), nur
 * kleiner. Shards sind billiger als beides: Ein Scan über 40 Symbole trifft
 * höchstens 16 Shards, und weil jeder Shard beim Lesen KOMPLETT in die
 * Prozess-Map wandert, deckt er die übrigen Symbole gleich mit ab. Bei
 * einem Katalog über tausende Papiere ist das der Unterschied zwischen 16
 * Reads und tausenden.
 *
 * 16 Shards halten das Universum bei etwa 125 KB je Dokument — Platz um den
 * Faktor acht, bevor die Grenze wieder in Sicht kommt.
 */
export const ASSET_SHARDS = 16;

/**
 * Welcher Shard trägt dieses Symbol?
 *
 * FNV-1a über den Symbolnamen: gleichmäßig verteilt (ein Präfix nach
 * Anfangsbuchstaben wäre es nicht — „A" und „S" tragen ein Vielfaches von
 * „X"), deterministisch über Prozesse und Deploys hinweg, und ohne
 * Abhängigkeit von einer Bibliothek.
 *
 * Stabilität ist die eigentliche Anforderung: Wanderte ein Symbol zwischen
 * zwei Läufen in einen anderen Shard, läge sein Eintrag im alten und würde
 * nie mehr gefunden — der Cache verlöre still seine Wirkung.
 */
export function assetShard(symbol: string): number {
  let h = 2_166_136_261;
  for (let i = 0; i < symbol.length; i += 1) {
    h ^= symbol.charCodeAt(i);
    h = Math.imul(h, 16_777_619);
  }
  return Math.abs(h) % ASSET_SHARDS;
}

/**
 * Dokumentpfad des Shards.
 *
 * Der alte Pfad `meta/alpacaAssets` wird NICHT migriert und nicht mehr
 * gelesen. Das ist hier gefahrlos: Jeder Eintrag verfällt ohnehin nach 24
 * Stunden, der Wechsel kostet also höchstens einen Tag mit mehr
 * Live-Abfragen — deutlich weniger Aufwand und Risiko als eine Migration
 * von Daten, die sich von selbst erneuern.
 */
export function assetShardPfad(symbol: string): string {
  return `meta/alpacaAssets_${assetShard(symbol)}`;
}

/** Die Eigenschaften, oder `null` bei `fehlt`/`unklar` (Altschnittstelle). */
export async function assetAuskunft(
  verbindung: BrokerVerbindung,
  symbol: string,
  fetchImpl: typeof fetch = fetch,
  jetztMs: number = Date.now(),
): Promise<AlpacaAsset | null> {
  const stand = await assetStand(verbindung, symbol, fetchImpl, jetztMs);
  return stand.art === 'bekannt' ? stand.asset : null;
}

/**
 * Darf diese Order zum Broker? — als reine Funktion, damit sie prüfbar ist.
 *
 * Drei Regeln, in dieser Reihenfolge:
 *
 *  1. Kennt Alpaca das Symbol NICHT, wird nichts ERÖFFNET. Das ist eine
 *     Aussage des Brokers, kein fehlendes Wissen — die Order würde bei ihm
 *     abgelehnt, und zwar jedes Mal.
 *  2. SCHLIESSEN bleibt in jedem Fall erlaubt. Ein Bestand muss auch dann
 *     verkäuflich sein, wenn das Papier inzwischen delistet wurde; sonst
 *     säße man darin fest.
 *  3. Ist der Stand `unklar` (Netz, 5xx), entscheidet der Handel, nicht die
 *     Metadaten: Sie dürfen ihn verbessern, nie verhindern (Regel 05.08.).
 */
export function brokerVorpruefung(
  stand: AssetStand,
  opts: { eroeffnet: boolean; wirdShort: boolean },
): { ok: true } | { ok: false; grund: string } {
  if (!opts.eroeffnet) return { ok: true };
  if (stand.art === 'fehlt') return { ok: false, grund: 'broker_kennt_symbol_nicht' };
  if (stand.art === 'unklar') return { ok: true };
  if (!stand.asset.tradable) return { ok: false, grund: 'broker_nicht_handelbar' };
  if (opts.wirdShort && !stand.asset.shortable) {
    return { ok: false, grund: 'broker_nicht_shortbar' };
  }
  return { ok: true };
}

/** Ein gespeichertes Cache-Feld, wie es im Shard-Dokument liegt. */
interface AssetFeld {
  bekannt?: unknown;
  at?: unknown;
  v?: unknown;
  tradable?: unknown;
  fractionable?: unknown;
  shortable?: unknown;
  easyToBorrow?: unknown;
  marginable?: unknown;
  preisSchritt?: unknown;
  mindestGroesse?: unknown;
}

/** Eine gecachte Zahl zurücklesen — `undefined` statt 0 bei allem Unklaren. */
function zahlOderUndefiniert(roh: unknown): number | undefined {
  return typeof roh === 'number' && Number.isFinite(roh) && roh > 0 ? roh : undefined;
}

/**
 * Ein Cache-Feld in einen Stand übersetzen — oder `null`, wenn es nicht mehr
 * gilt.
 *
 * Zwei Gründe, warum ein Feld nicht mehr gilt, und beide sind wichtig:
 *
 *  - Es ist ÄLTER als 24 Stunden.
 *  - Es ist eine ABSAGE aus einer älteren Schreibweise. `bekannt: false`
 *    heißt nicht „dieses Papier gibt es nicht", sondern „auf DIESE Frage kam
 *    404" — und die Frage ändert sich, sobald `zuAlpacaSymbol` eine
 *    Schreibweise dazulernt (s. SCHREIBWEISE_V). Zusagen bleiben gültig: Was
 *    Alpaca einmal kannte, kennt es weiter.
 *
 * Als eigene Funktion, weil sie jetzt für JEDEN Eintrag eines Shards läuft
 * und nicht mehr nur für das eine gesuchte Symbol.
 */
export function feldZuStand(symbol: string, roh: unknown, jetztMs: number): AssetStand | null {
  if (!roh || typeof roh !== 'object') return null;
  const feld = roh as AssetFeld;
  if (typeof feld.at !== 'string') return null;
  const alter = jetztMs - Date.parse(feld.at);
  if (!Number.isFinite(alter) || alter >= ASSET_TTL_MS || alter < -ASSET_TTL_MS) return null;
  const bekannt = feld.bekannt === true;
  const v = typeof feld.v === 'number' ? feld.v : 1;
  if (!bekannt && v < SCHREIBWEISE_V) return null;
  if (!bekannt) return { art: 'fehlt' };
  /* Krypto-Raster (19.08.): Fehlen sie im Cache-Eintrag, bleiben sie
   * `undefined` — ein Eintrag von VOR dieser Änderung liest sich dann wie
   * „unbekannt", nicht wie „0". Die Migration ist damit additiv und braucht
   * kein Nachziehen alter Dokumente. */
  const preisSchritt = zahlOderUndefiniert(feld.preisSchritt);
  const mindestGroesse = zahlOderUndefiniert(feld.mindestGroesse);
  return {
    art: 'bekannt',
    asset: {
      symbol,
      tradable: feld.tradable === true,
      fractionable: feld.fractionable === true,
      shortable: feld.shortable === true,
      easyToBorrow: feld.easyToBorrow === true,
      marginable: feld.marginable === true,
      ...(preisSchritt !== undefined ? { preisSchritt } : {}),
      ...(mindestGroesse !== undefined ? { mindestGroesse } : {}),
    },
  };
}

export async function assetStand(
  verbindung: BrokerVerbindung,
  symbol: string,
  fetchImpl: typeof fetch = fetch,
  jetztMs: number = Date.now(),
): Promise<AssetStand> {
  const treffer = assetCache.get(symbol);
  if (treffer && treffer.bis > jetztMs) return treffer.stand;

  const ref = getFirestore().doc(assetShardPfad(symbol));

  // Stufe 2: Firestore. Ein Lesefehler ist kein Handelshindernis — dann
  // wird eben live gefragt oder (wenn auch das scheitert) geraten.
  try {
    const daten = (await ref.get()).data() ?? {};
    /* Den GANZEN Shard in die Prozess-Map übernehmen, nicht nur das gesuchte
     * Symbol. Der Read ist bereits bezahlt; jeder weitere Eintrag daraus
     * spart einen späteren. Bei einem Scan über hunderte Symbole ist das der
     * Unterschied zwischen 16 Reads und hunderten. */
    for (const [sym, roh] of Object.entries(daten)) {
      const stand = feldZuStand(sym, roh, jetztMs);
      if (stand) assetCache.set(sym, { bis: jetztMs + ASSET_TTL_MS, stand });
    }
    const treffer2 = assetCache.get(symbol);
    if (treffer2 && treffer2.bis > jetztMs) return treffer2.stand;
  } catch (err) {
    logger.warn(`assetAuskunft ${symbol}: Cache nicht lesbar`, err);
  }

  // Stufe 3: live beim Broker fragen.
  try {
    const wert = await alpacaAsset(verbindung.mode, symbol, verbindung.schluessel, fetchImpl);
    const stand: AssetStand = wert ? { art: 'bekannt', asset: wert } : { art: 'fehlt' };
    assetCache.set(symbol, { bis: jetztMs + ASSET_TTL_MS, stand });
    const at = new Date(jetztMs).toISOString();
    ref
      .set(
        {
          [symbol]: wert
            ? {
                bekannt: true,
                tradable: wert.tradable,
                fractionable: wert.fractionable,
                shortable: wert.shortable,
                easyToBorrow: wert.easyToBorrow,
                marginable: wert.marginable,
                ...(wert.preisSchritt !== undefined ? { preisSchritt: wert.preisSchritt } : {}),
                ...(wert.mindestGroesse !== undefined
                  ? { mindestGroesse: wert.mindestGroesse }
                  : {}),
                at,
              }
            : { bekannt: false, at, v: SCHREIBWEISE_V },
        },
        { merge: true },
      )
      .catch((err: unknown) => logger.warn(`assetStand ${symbol}: Cache nicht schreibbar`, err));
    return stand;
  } catch (err) {
    // Fehler ≠ „gibt es nicht": kurz merken, NICHT persistieren, und als
    // `unklar` in die bisherigen Schätzungen zurückfallen.
    logger.warn(`assetStand ${symbol} fehlgeschlagen`, err);
    assetCache.set(symbol, { bis: jetztMs + ASSET_FEHLER_TTL_MS, stand: { art: 'unklar' } });
    return { art: 'unklar' };
  }
}
