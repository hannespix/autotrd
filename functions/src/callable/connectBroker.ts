/**
 * connectBroker — eigenes Alpaca-Papierkonto verbinden und wieder trennen.
 *
 * Owner-Wunsch 04.08.: „ich würde den Schalter auch gerne scharf schalten
 * können und einen Account wirklich verbinden können."
 *
 * ── Echtgeld-Schlüssel: warum erst jetzt, und unter welchen Bedingungen ───
 *
 * Alpaca-Schlüssel tragen ihre Art im Präfix: `PK…` Papierkonto, `AK…`
 * Echtgeld. Bis zum 05.08. nahm dieses Callable ausschließlich `PK…` an,
 * mit der Begründung, Echtgeld-Schlüssel gehörten in die Server-Umgebung.
 *
 * Diese Begründung war ungenau. Das Problem war nie die App als Eingabeweg
 * — es war die ABLAGE: Die Schlüssel lagen im Klartext in Firestore. Ein
 * Datenbank-Export, ein kompromittiertes Dienstkonto oder ein Blick in die
 * Konsole hätte gereicht. Für ein Papierkonto hinnehmbar, für echtes Geld
 * nicht.
 *
 * Mit `core/keyVault.ts` liegt das Geheimnis verschlüsselt (AES-256-GCM,
 * Hauptschlüssel im Secret Manager). Damit fällt der Grund weg, und
 * Echtgeld-Schlüssel dürfen herein — unter DREI Bedingungen:
 *
 *   1. Die verschlüsselte Ablage ist einsatzbereit (`vaultBereit()`).
 *      Ohne Hauptschlüssel bleibt es bei `PK…` — lieber abgelehnt als im
 *      Klartext gespeichert.
 *   2. Die Anmeldung ist FRISCH (siehe `REAUTH_MAX_S`). Das ist der zweite
 *      Faktor an der Stelle, wo er wirkt: nicht beim Login, sondern beim
 *      gefährlichen Vorgang. Eine übernommene Sitzung, die irgendwann
 *      einmal angemeldet wurde, reicht damit nicht.
 *   3. Der Handel bleibt trotzdem VERRIEGELT. Ein hinterlegter
 *      Echtgeld-Schlüssel schaltet nichts scharf: Orders verlangen
 *      weiterhin `broker.mode: live` UND `ALPACA_ALLOW_LIVE=1` UND eine
 *      bestandene Live-Reife. Was er ermöglicht, ist der lesende Abgleich
 *      des echten Depots — „startklar, aber nicht scharf".
 *
 * ── Warum die Schlüssel sofort geprüft werden ─────────────────────────────
 * ── Warum die Schlüssel sofort geprüft werden ─────────────────────────────
 *
 * Ein Probe-Call gegen `/v2/account` beweist dreierlei auf einmal: Die
 * Schlüssel sind gültig, sie gehören zum Papier-Endpunkt, und das Konto ist
 * handelbar. Ohne diese Probe fiele ein Tippfehler erst beim ersten Trade
 * auf — also genau dann, wenn niemand hinsieht.
 *
 * ── Ablage ────────────────────────────────────────────────────────────────
 *
 * `users/{uid}/private/broker`. Die Firestore-Regeln sperren `private/**`
 * für JEDEN Client (`read, write: if false`); nur das Admin-SDK der
 * Functions liest dort. Der Schlüssel wird NIE an einen Client
 * zurückgegeben — auch nicht an den, der ihn gerade gesetzt hat. Was
 * zurückkommt, ist der Kontostatus und eine maskierte Kennung.
 */

import { getFirestore } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { logger } from 'firebase-functions/v2';
import {
  alpacaKonto,
  alpacaPositionen,
  schluesselArt,
  type AlpacaSchluessel,
} from '../core/alpacaBroker.js';
import { CALLABLE_OPTS } from '../core/appcheck.js';
import { accessDeniedReason, accessLevelOfSnap, mayTradeSnap } from '../core/access.js';
import { consumeQuota } from '../core/broker.js';
import { brokerVerbindungLesend, vergissVerbindung } from '../core/orderRouting.js';
import { raeumeEigeneOrders } from '../core/orderRaeumung.js';
import { vaultBereit, verschluessle } from '../core/keyVault.js';
import { bindeDepot, loeseDepot } from '../core/brokerBindung.js';
import { bindungsMeldung } from '../../../shared/src/index.js';

/** Verbinden ist ein seltener Vorgang — zehn Versuche am Tag sind reichlich. */
const DAILY_CONNECT_LIMIT = 10;

/**
 * Wie frisch die Anmeldung für einen ECHTGELD-Schlüssel sein muss (Sekunden).
 *
 * Firebase stempelt `auth_time` ins ID-Token — den Zeitpunkt der letzten
 * echten Anmeldung, nicht den der letzten Token-Erneuerung. Fünf Minuten
 * heißt: Wer einen Live-Schlüssel hinterlegen will, muss gerade sein
 * Passwort (bzw. seinen zweiten Faktor) eingegeben haben.
 *
 * Das ist wirksamer als 2FA beim Login allein: Ein Angreifer mit einer
 * übernommenen, offenen Sitzung kommt an fast alles in dieser App heran —
 * aber nicht an diesen einen Vorgang, ohne die Zugangsdaten selbst zu
 * kennen. Für Papierkonten gilt die Frist bewusst NICHT; dort steht kein
 * Geld dahinter, und eine Reibung ohne Schutzwirkung ist nur Reibung.
 */
export const REAUTH_MAX_S = 300;

/** Wo das Schlüsselpaar liegt. `private/**` ist für Clients gesperrt. */
export const BROKER_DOC = 'private';
export const BROKER_ID = 'broker';

export interface ConnectResult {
  ok: true;
  /** Maskierte Kennung, z. B. `PKAB…WXYZ` — genug zum Wiedererkennen. */
  maskiert: string;
  /** Was verbunden wurde. Die Oberfläche zeigt Echtgeld anders an. */
  art: 'paper' | 'live';
  /** Liegt das Geheimnis verschlüsselt? Bei Echtgeld immer `true`. */
  verschluesselt: boolean;
  kontoStatus: string;
  /** Barbestand des verbundenen Papierkontos. */
  cash: number;
  equity: number;
  meldung: string;
}

/**
 * Kennung so kürzen, dass sie wiedererkennbar, aber nicht verwendbar ist.
 *
 * Vier Zeichen vorn und hinten: Der Nutzer erkennt, WELCHEN Schlüssel er
 * hinterlegt hat, ohne dass die Anzeige ihn irgendwem nützt.
 */
export function maskiere(keyId: string): string {
  const k = keyId.trim();
  if (k.length <= 10) return `${k.slice(0, 2)}…`;
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

/** Zu welchem Depot die Broker-Positionen im Buch zuletzt gehörten. */
const DEPOT_ZULETZT = 'depotZuletzt';

/**
 * Positionen eines ANDEREN Depots werden reine Buch-Positionen
 * (Echtgeld-Paket 02.01.2027).
 *
 * `broker: true` sagt nur „liegt beim Broker", nicht bei welchem. Nach dem
 * Wechsel von Papier auf Echtgeld wäre der Ausstieg einer alten
 * Papier-Position als Verkauf ans echte Depot gegangen, wo sie nie lag: ein
 * Leerverkauf mit echtem Geld. Dasselbe Depot wieder verbunden → nichts
 * ändert sich. Ist unbekannt, woher sie stammen, entscheidet der Bestand.
 */
export async function loeseFremdePositionen(
  uid: string,
  accountId: string,
  art: 'paper' | 'live',
  schluessel: AlpacaSchluessel,
): Promise<number> {
  const user = getFirestore().collection('users').doc(uid);
  const [jetzt, zuletzt, positionen] = await Promise.all([
    user.collection(BROKER_DOC).doc(BROKER_ID).get(),
    user.collection(BROKER_DOC).doc(DEPOT_ZULETZT).get(),
    user.collection('positions').get(),
  ]);
  const alt = (jetzt.get('accountId') ?? zuletzt.get('accountId')) as string | undefined;
  const broker = alt === accountId ? [] : positionen.docs.filter((d) => d.get('broker') === true);
  // Aus einem früheren Wechsel: Stücke, die in genau DIESEM Depot liegen.
  const zurueck = positionen.docs.filter((d) => d.get('broker') !== true && d.get('ausDepot') === accountId);
  if (broker.length === 0 && zurueck.length === 0) return 0;
  const hier = new Set<string>();
  if (!alt || zurueck.length > 0) {
    try {
      for (const p of await alpacaPositionen(art, schluessel)) hier.add(`${p.symbol}|${p.seite}`);
    } catch (e) {
      // Ohne diese Antwort wüsste niemand, wem die Positionen gehören.
      throw new HttpsError('failed-precondition', `srv.verbindungFehlgeschlagen|${(e as Error).message}`);
    }
  }
  const liegtHier = (d: (typeof positionen.docs)[number]): boolean => hier.has(`${d.id}|${d.get('side') === 'short' ? 'short' : 'long'}`);
  const fremd = alt ? broker : broker.filter((d) => !liegtHier(d));
  // `update`: Eine inzwischen geschlossene Position darf nicht wieder auftauchen.
  await Promise.all([
    ...fremd.map((d) => d.ref.update({ broker: false, schutz: null, ...(alt ? { ausDepot: alt } : {}) }).catch(() => undefined)),
    ...zurueck.filter(liegtHier).map((d) => d.ref.update({ broker: true }).catch(() => undefined)),
  ]);
  return fremd.length;
}

export async function verbindeBroker(
  uid: string,
  schluessel: AlpacaSchluessel,
  /** Zeitpunkt der letzten echten Anmeldung (Unix-Sekunden aus `auth_time`). */
  authTimeS?: number,
  jetztS: number = Math.floor(Date.now() / 1000),
): Promise<ConnectResult> {
  const art = schluesselArt(schluessel.keyId);
  if (art !== 'paper' && art !== 'live') {
    throw new HttpsError(
      'invalid-argument',
      'srv.keinGueltigerSchluessel',
    );
  }
  if (art === 'live') {
    // Bedingung 1: verschlüsselte Ablage. Ohne Hauptschlüssel landete der
    // Echtgeld-Schlüssel im Klartext — dann lieber gar nicht annehmen.
    if (!vaultBereit()) {
      throw new HttpsError(
        'failed-precondition',
        'Echtgeld-Schlüssel können auf diesem Server noch nicht sicher ' +
          'gespeichert werden: Die verschlüsselte Ablage ist nicht ' +
          'eingerichtet. Papierkonten (PK…) funktionieren weiterhin.',
      );
    }
    // Bedingung 2: frische Anmeldung. Eine übernommene, offene Sitzung soll
    // genau diesen Vorgang nicht ausführen können.
    if (typeof authTimeS !== 'number' || !Number.isFinite(authTimeS)) {
      throw new HttpsError(
        'failed-precondition',
        'Für einen Echtgeld-Schlüssel muss die Anmeldung überprüfbar frisch ' +
          'sein. Bitte ab- und wieder anmelden.',
      );
    }
    if (jetztS - authTimeS > REAUTH_MAX_S) {
      throw new HttpsError(
        'failed-precondition',
        'Deine Anmeldung ist älter als fünf Minuten. Melde dich bitte neu an ' +
          'und hinterlege den Echtgeld-Schlüssel direkt danach.',
      );
    }
  }
  if (schluessel.secret.trim().length < 20) {
    throw new HttpsError('invalid-argument', 'srv.geheimerSchluesselZuKurz');
  }

  /* Probe-Call VOR dem Speichern: Ein Schlüsselpaar, das nicht funktioniert,
   * hat in der Datenbank nichts zu suchen — sonst steht dort eine Verbindung,
   * die es nicht gibt, und der Fehler fällt erst beim ersten Trade auf.
   *
   * Der Endpunkt folgt der Schlüsselart, weil ein `AK…` am Papier-Endpunkt
   * ohnehin abgelehnt würde. Das ist ein LESENDER Aufruf (`/v2/account`) und
   * die einzige Stelle hier, die einen Echtgeld-Endpunkt berührt. Über
   * ORDERS entscheidet das nicht — das tut `resolveBrokerMode` mit seinen
   * drei unveränderten Guards. */
  let konto;
  try {
    konto = await alpacaKonto(art, schluessel);
  } catch (e) {
    // Die Meldung ist bereits von Schlüsseln gesäubert (AlpacaFehler).
    throw new HttpsError('failed-precondition', `srv.verbindungFehlgeschlagen|${(e as Error).message}`);
  }
  if (konto.accountBlocked || konto.tradingBlocked) {
    throw new HttpsError(
      'failed-precondition',
      `srv.kontoGesperrtAlpaca|${konto.status}`,
    );
  }

  /* ── Ein Depot, ein Konto (Owner-Befund 12.08.) ─────────────────────────
   *
   * Zwei autotrd-Konten hatten dasselbe Alpaca-Paper-Depot hinterlegt. Der
   * Broker fuehrt EINE Position je Symbol und addiert alle Kaeufe; jedes
   * Buch kannte nur seinen Anteil. Sichtbar wurde es an Positionen, die
   * bis auf die sechste Nachkommastelle uebereinstimmten, waehrend andere
   * beim Broker um ein Vielfaches groesser waren — und an 84 598 $
   * Cash-Differenz.
   *
   * Das ist nicht nur eine falsche Anzeige: Positionslimit, Korrelations-
   * Deckel und Kapitaldecke rechnen alle auf dem eigenen Buch und sind
   * damit wirkungslos. Schlimmer noch kann ein Verkauf des einen Kontos
   * die Position des anderen schliessen — samt Stop.
   *
   * Gebunden wird ueber die KONTO-ID, nicht ueber den Schluessel: Zu einem
   * Alpaca-Konto lassen sich mehrere Schluesselpaare erzeugen, ein Riegel
   * auf Schluesselebene waere mit zwei Klicks zu umgehen. Die Bindung
   * geschieht in einer Transaktion, damit zwei gleichzeitige Verbinden-
   * Aufrufe sich nicht gegenseitig ueberholen. */
  const bindung = await bindeDepot(konto.id, art, uid);
  if (!bindung.ok) {
    logger.warn(`connectBroker ${uid}: Depot bereits gebunden seit ${bindung.seit}`);
    throw new HttpsError('failed-precondition', bindungsMeldung(bindung.seit));
  }

  // VOR dem Speichern: Ab dann gingen Verkäufe alter Positionen ins neue Depot.
  const fremd = await loeseFremdePositionen(uid, konto.id, art, schluessel);
  if (fremd > 0) logger.info(`connectBroker ${uid}: ${fremd} Position(en) gehören nicht zu diesem Depot — ab jetzt reine Buch-Positionen`);

  await getFirestore()
    .collection('users')
    .doc(uid)
    .collection(BROKER_DOC)
    .doc(BROKER_ID)
    .set(
      {
        provider: 'alpaca',
        // `mode` sagt, WOHIN Aufrufe für dieses Konto gehen — abgeleitet aus
        // der Schlüsselart, denn ein `AK…` funktioniert nur am
        // Echtgeld-Endpunkt. Über den HANDEL entscheidet es nicht.
        mode: art,
        keyId: schluessel.keyId.trim(),
        // Verschlüsselt, sobald ein Hauptschlüssel da ist. Papierkonten auf
        // einem Server ohne Vault bleiben im Klartext — festgehalten in
        // `verschluesselt`, damit die Migration weiß, was noch offen ist.
        secretKey: vaultBereit()
          ? verschluessle(schluessel.secret.trim())
          : schluessel.secret.trim(),
        verschluesselt: vaultBereit(),
        accountId: konto.id,
        connectedAt: new Date().toISOString(),
      },
      { merge: true },
    );

  vergissVerbindung(uid);
  // Nur die Kennung ins Log, nie das Geheimnis — und auch die maskiert.
  logger.info(
    `connectBroker ${uid}: ${art === 'live' ? 'Echtgeldkonto' : 'Papierkonto'} ` +
      `${maskiere(schluessel.keyId)} verbunden (verschlüsselt: ${String(vaultBereit())})`,
  );
  return {
    ok: true,
    maskiert: maskiere(schluessel.keyId),
    art,
    verschluesselt: vaultBereit(),
    kontoStatus: konto.status,
    cash: konto.cash,
    equity: konto.equity,
    meldung:
      art === 'live'
        ? `Echtgeldkonto verbunden (${konto.status}). Der Schlüssel liegt ` +
          'verschlüsselt; er wird nie wieder angezeigt und verlässt den Server nicht. ' +
          'GEHANDELT WIRD NICHT: Orders verlangen zusätzlich den Live-Modus in den ' +
          'Einstellungen, die Server-Freigabe ALPACA_ALLOW_LIVE und eine bestandene ' +
          'Live-Reife. Bis dahin siehst du dein echtes Depot nur im Abgleich.'
        : `Papierkonto verbunden (${konto.status}). Ab dem nächsten Scan gehen neue ` +
          'Orders an dieses Konto; das eigene Buch bleibt das führende Journal und ' +
          'wird bei jedem Scan gegen das Depot abgeglichen. Bestehende Positionen ' +
          'aus dem eigenen Buch bleiben dort — der Broker kennt sie nicht.',
  };
}

/** Antwort des Trennens. Genau EINER der drei Zustände:
 *  `orders` (Papier: Sweep lief, ehrlicher Befund) · `liveOrdersBleiben`
 *  (Echtgeld: bewusst nichts storniert) · `sweepUnmoeglich` (Verbindung war
 *  nicht mehr lesbar — Waisen bleiben garantiert stehen). */
export interface TrennErgebnis {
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

/** Verbindung lösen — das Schlüsselpaar wird gelöscht, nicht nur deaktiviert. */
export async function trenneBroker(uid: string): Promise<TrennErgebnis> {
  const db = getFirestore();
  const ref = db.collection('users').doc(uid).collection(BROKER_DOC).doc(BROKER_ID);
  const vorher = await ref.get();
  if (!vorher.exists) return { ok: true, geloescht: false };
  /* Schlüssel JETZT in die Hand nehmen — nach dem Löschen gibt es sie nicht
   * mehr, und der Order-Sweep unten braucht sie noch. Die LESENDE Variante
   * ist bewusst gewählt: Ein Storno ist zwar ein Schreibvorgang beim Broker,
   * aber einer, der Risiko NIMMT statt eingeht — er muss auch laufen, wenn
   * Echtgeld verriegelt ist (`brokerVerbindung()` gäbe dann `null`), sonst
   * blieben genau die Live-Orders stehen, die danach niemand mehr erreicht. */
  const verbindung = await brokerVerbindungLesend(uid);
  /* Schutz-Order-Kennungen aus dem Buch einsammeln, BEVOR irgendetwas
   * gelöscht wird: Sie fangen im Sweep auch Orders, deren
   * clientOrderId-Präfix bei Überlänge gekappt wurde (`clientOrderId()`
   * kappt den uid-Teil, nie den Schwanz). */
  const posSnap = await db
    .collection('users')
    .doc(uid)
    .collection('positions')
    .get()
    .catch(() => null);
  const schutzOrderIds = new Map<string, string>(); // orderId → Positions-Doc
  for (const d of posSnap?.docs ?? []) {
    const oid = d.get('schutz.orderId') as unknown;
    if (typeof oid === 'string' && oid) schutzOrderIds.set(oid, d.id);
  }
  // Löschen statt eines `aktiv: false`-Flags: Ein Schlüssel, der nicht mehr
  // gebraucht wird, soll auch nicht mehr da sein.
  //
  // Und ZUERST löschen, dann stornieren: Das Trennen darf nie daran
  // scheitern, dass Alpaca nicht antwortet — sonst könnte ein Konto mit
  // widerrufenen Schlüsseln seine Schlüssel nie mehr entfernen (das Trennen
  // muss IMMER möglich sein, siehe Gate-Kommentar unten). Der Sweep ist
  // Best-Effort mit den Schlüsseln aus der Hand; sein Befund geht ehrlich
  // in die Antwort.
  /* Merken, zu WELCHEM Depot die Broker-Positionen im Buch gehören — erst
   * das nächste Verbinden entscheidet, ob es dasselbe ist. */
  const altesDepot = vorher.get('accountId') as string | undefined;
  if (altesDepot) {
    await db.collection('users').doc(uid).collection(BROKER_DOC).doc(DEPOT_ZULETZT).set({ accountId: altesDepot }).catch(() => undefined);
  }
  await ref.delete();
  /* Depot-Bindung mit lösen — sonst bliebe das Depot für immer belegt und
   * niemand könnte es je wieder verbinden, auch dieser Nutzer nicht.
   *
   * `loeseDepot` löscht nur, wenn die Bindung auch DIESEM Konto gehört:
   * Andernfalls könnte man eine fremde Bindung aufheben und sich danach
   * selbst eintragen — der Riegel wäre in zwei Schritten zu umgehen. */
  await loeseDepot(
    vorher.get('accountId') as string | undefined,
    (vorher.get('mode') as string | undefined) ?? 'paper',
    uid,
  );
  /* Cache dieser Instanz sofort verwerfen (M13).
   *
   * Wirkt NUR lokal: `connectBroker` und `scanMarket` laufen in getrennten
   * Function-Instanzen mit eigenem Speicher. Der Aufruf ist trotzdem richtig
   * — er nimmt mit, was er mitnehmen kann. Die eigentliche Absicherung ist
   * der kurze TTL: Spätestens nach einer Minute liest jede Instanz neu. */
  vergissVerbindung(uid);
  /* GTC-Waisen abräumen (24.08.): Ohne diesen Sweep arbeiten Schutz-Stops
   * nach dem Trennen unbeaufsichtigt weiter, reservieren die Stücke gegen
   * jeden manuellen Verkauf und blockieren die Exits eines Nachfolge-Kontos
   * auf demselben Depot — und weil die Schlüssel oben gelöscht sind, könnte
   * sie danach nie wieder jemand stornieren. Nur EIGENE Orders (uid-Präfix
   * bzw. `schutz.orderId` aus dem Buch); was ein Mensch direkt in der
   * Alpaca-Oberfläche gestellt hat, bleibt stehen. */
  let orders: TrennErgebnis['orders'];
  let liveOrdersBleiben: true | undefined;
  if (verbindung) {
    const befund = await raeumeEigeneOrders(
      verbindung.mode,
      verbindung.schluessel,
      uid,
      new Set(schutzOrderIds.keys()),
    );
    if (befund.liveUebersprungen) {
      /* Echtgeld: bewusst NICHTS storniert (Sperre in `raeumeEigeneOrders`,
       * Begründung im Modulkopf dort). Die Antwort sagt es dem Nutzer —
       * er räumt sein Live-Depot selbst im Alpaca-Dashboard auf. */
      liveOrdersBleiben = true;
      logger.info(`connectBroker ${uid}: Verbindung getrennt (Live — Orders bleiben stehen)`);
    } else {
      orders = {
        storniert: befund.storniert,
        gefuellt: befund.gefuellt,
        fehler: befund.fehler,
        listeFehlgeschlagen: befund.listeFehlgeschlagen,
        moeglicherweiseUnvollstaendig: befund.moeglicherweiseUnvollstaendig,
      };
      /* Tote `schutz`-Verweise aus dem Buch nehmen — nur dort, wo die Order
       * nachweislich nicht mehr offen ist, und nur, wenn dort NOCH GENAU
       * DIESE Order steht: Ein parallel laufender Scan (60-s-Verbindungs-
       * Cache anderer Instanzen) kann nach dem Storno über `pflegeSchutz`
       * einen NEUEN Stop eingetragen haben — dessen lebende Kennung zu
       * löschen hieße, den späteren Exit an der Reservierung scheitern zu
       * lassen. Deshalb Transaktion mit Vergleich statt blindem Update; und
       * `update()`, nicht `set(merge)`: Eine parallel gelöschte Position
       * darf nicht als Geister-Dokument wiederauferstehen. */
      const ergebnisse = await Promise.allSettled(
        befund.erledigteOrderIds
          .filter((oid) => schutzOrderIds.has(oid))
          .map((oid) =>
            db.runTransaction(async (tx) => {
              const pRef = db
                .collection('users')
                .doc(uid)
                .collection('positions')
                .doc(schutzOrderIds.get(oid) as string);
              const snap = await tx.get(pRef);
              if (!snap.exists) return;
              if ((snap.get('schutz.orderId') as unknown) === oid) {
                tx.update(pRef, { schutz: null });
              }
            }),
          ),
      );
      const putzFehler = ergebnisse.filter((r) => r.status === 'rejected').length;
      if (putzFehler > 0) {
        logger.warn(
          `connectBroker ${uid}: ${putzFehler} schutz-Verweis(e) nicht bereinigt — tote orderId bleibt im Buch`,
        );
      }
      logger.info(
        `connectBroker ${uid}: Verbindung getrennt — Orders: ${befund.storniert} storniert, `
          + `${befund.gefuellt} gefüllt, ${befund.fehler} Fehler`
          + (befund.listeFehlgeschlagen ? ', Liste nicht abrufbar' : '')
          + (befund.moeglicherweiseUnvollstaendig ? ', evtl. unvollständig (500er-Limit)' : ''),
      );
    }
  } else {
    logger.info(`connectBroker ${uid}: Verbindung getrennt (kein Order-Sweep — nicht lesbar)`);
  }
  return {
    ok: true,
    geloescht: true,
    ...(orders ? { orders } : {}),
    ...(liveOrdersBleiben ? { liveOrdersBleiben } : {}),
    // Verbindung nicht lesbar heißt: garantiert kein Sweep — die UI muss
    // auf mögliche Waisen hinweisen, gerade weil hier sonst nichts käme.
    ...(!verbindung ? { sweepUnmoeglich: true as const } : {}),
  };
}

export const connectBroker = onCall(
  /* 120 s statt der 60-s-Voreinstellung: Der Order-Sweep beim Trennen läuft
   * NACH dem Schlüssel-Löschen — stürbe die Function im Sweep, bekäme der
   * Nutzer einen Fehler, obwohl getrennt wurde, und das Buch bliebe
   * ungeputzt. Die Frist in `raeumeEigeneOrders` (90 s) liegt bewusst
   * darunter, damit immer die ehrliche Antwort gewinnt, nie der Timeout. */
  { ...CALLABLE_OPTS, timeoutSeconds: 120 },
  async (request): Promise<ConnectResult | TrennErgebnis> => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', 'srv.anmeldungErforderlich');

    const { action, apiKey, secretKey } = (request.data ?? {}) as {
      action?: unknown;
      apiKey?: unknown;
      secretKey?: unknown;
    };

    if (action === 'disconnect') return trenneBroker(uid);

    if (typeof apiKey !== 'string' || typeof secretKey !== 'string') {
      throw new HttpsError('invalid-argument', 'srv.schluesselErforderlich');
    }
    /* Freischaltung VOR dem Außen-Call (Audit 13.08., Härtung): Bis dahin
     * konnte jedes frisch registrierte, nie freigeschaltete Konto Schlüssel
     * hinterlegen und den Probe-Call gegen Alpaca fahren — kostenverursachende
     * Fremd-API-Aufrufe vor jeder menschlichen Prüfung. Das TRENNEN oben
     * bleibt bewusst frei: Ein gesperrtes Konto, das seine Schlüssel
     * entfernen will, soll das immer dürfen. */
    const zugangSnap = await getFirestore().doc(`users/${uid}`).get();
    if (!mayTradeSnap(zugangSnap)) {
      throw new HttpsError('permission-denied', accessDeniedReason(accessLevelOfSnap(zugangSnap)));
    }
    if (!(await consumeQuota(uid, 'connectBroker', DAILY_CONNECT_LIMIT))) {
      throw new HttpsError(
        'resource-exhausted',
        `srv.hoechstensVerbindungen|${DAILY_CONNECT_LIMIT}`,
      );
    }
    /* Zeitpunkt der letzten echten Anmeldung aus dem ID-Token.
     *
     * `auth_time` setzt Firebase selbst und erneuert es NICHT beim
     * stündlichen Token-Refresh — es steht für „wann hat dieser Mensch
     * zuletzt Zugangsdaten eingegeben". Genau das braucht die
     * Reauth-Prüfung; ein clientseitig mitgeschickter Zeitstempel wäre
     * wertlos, weil ihn derselbe Angreifer setzen könnte.
     *
     * Nur für Echtgeld-Schlüssel ausgewertet (siehe verbindeBroker). */
    const authTime = request.auth?.token?.auth_time;
    return verbindeBroker(
      uid,
      { keyId: apiKey, secret: secretKey },
      typeof authTime === 'number' ? authTime : undefined,
    );
  },
);
