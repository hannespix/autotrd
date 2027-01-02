/**
 * Depot-Bindung in Firestore — welches autotrd-Konto belegt welches Depot.
 *
 * Die Regel selbst steht in `shared/src/brokerBindung.ts` (pur und getestet);
 * hier liegt nur der Speicher dazu. Aufgeteilt wie überall im Projekt: Die
 * Entscheidung soll ohne Emulator prüfbar sein, die Persistenz an einer
 * Stelle stehen.
 *
 * ── Ablage ───────────────────────────────────────────────────────────────
 *
 *   admin/brokerBindungen  { depots: { <fingerabdruck>: { uid, at, mode } } }
 *
 * `admin/**` ist für Clients gesperrt. Bis 02.01.2027 lag das Dokument unter
 * `meta/**` — und das ist öffentlich lesbar: Jeder konnte abrufen, welche
 * Kennungen ein Depot verbunden haben und ob es Echtgeld ist.
 *
 * EIN Dokument mit einer Map statt einer Sammlung: Der laufende Scan liest
 * es einmal je Lauf und nicht einmal je Konto. Bei sechs Konten sind das
 * fünf Reads weniger — dieselbe Rechnung wie bei `meta/classShadow`.
 */

import { getFirestore } from 'firebase-admin/firestore';
import { createHash } from 'node:crypto';
import { logger } from 'firebase-functions/v2';
import {
  pruefeBindung,
  verwaisteBindungen,
  type Bindung,
  type BindungsBefund,
} from '../../../shared/src/index.js';

/**
 * Fingerabdruck einer Broker-Konto-ID.
 *
 * SHA-256, gekürzt auf 32 Hex-Zeichen. Die volle Länge bringt hier nichts:
 * Verglichen werden Handvoll Werte auf Gleichheit, nicht Milliarden auf
 * Kollisionsfreiheit. Gekürzt bleibt das Dokument lesbar.
 *
 * Warum überhaupt hashen: Die Alpaca-Konto-ID ist kein Geheimnis wie ein
 * Schlüssel, aber sie identifiziert ein fremdes Konto. Für die Frage „ist
 * das dasselbe Depot?" genügt Gleichheit — und was nicht gespeichert wird,
 * kann nicht auslaufen.
 *
 * Der Modus geht MIT in den Hash: Papier- und Echtgeld-Depot desselben
 * Anbieters sind verschiedene Depots und dürfen sich nicht gegenseitig
 * sperren.
 */
export function fingerabdruck(kontoId: string | null | undefined, mode: string): string {
  const id = (kontoId ?? '').trim();
  if (!id) return '';
  return createHash('sha256').update(`${mode}:${id}`).digest('hex').slice(0, 32);
}

const REF = 'admin/brokerBindungen';
/** Alter, öffentlich lesbarer Ort — wird beim ersten Zugriff geräumt. */
const REF_ALT = 'meta/brokerBindungen';

/** Je Instanz nur einmal prüfen, sobald der alte Ort nachweislich leer ist. */
let altGeraeumt = false;

/** Nur für Tests: Instanz-Gedächtnis zurücksetzen. */
export function vergissUmzug(): void {
  altGeraeumt = false;
}

/**
 * Umzug vom öffentlichen an den gesperrten Ort — idempotent, in EINER
 * Transaktion: Entweder stehen die Bindungen am neuen Ort und der alte ist
 * weg, oder es hat sich nichts geändert. Ein schon vorhandener Eintrag am
 * neuen Ort gewinnt.
 *
 * Wirft bei Fehlern: Wer danach eine Bindung SCHREIBT, darf nicht an den
 * alten vorbei entscheiden — sonst wäre ein belegtes Depot scheinbar frei.
 */
async function raeumeAltenOrt(): Promise<void> {
  if (altGeraeumt) return;
  const db = getFirestore();
  const altRef = db.doc(REF_ALT);
  const neuRef = db.doc(REF);
  await db.runTransaction(async (tx) => {
    const [alt, neu] = [await tx.get(altRef), await tx.get(neuRef)];
    if (!alt.exists) return;
    const depots = {
      ...((alt.get('depots') as Record<string, Bindung> | undefined) ?? {}),
      ...((neu.get('depots') as Record<string, Bindung> | undefined) ?? {}),
    };
    tx.set(neuRef, { depots, updatedAt: new Date().toISOString() });
    tx.delete(altRef);
  });
  altGeraeumt = true;
}

/** Alle Bindungen — ein Read. */
export async function leseBindungen(): Promise<Record<string, Bindung>> {
  try {
    await raeumeAltenOrt();
    const snap = await getFirestore().doc(REF).get();
    return (snap.get('depots') as Record<string, Bindung> | undefined) ?? {};
  } catch (err) {
    // Nie den Aufrufer scheitern lassen: Ein Lesefehler darf nicht dazu
    // führen, dass niemand mehr sein Konto verbinden kann. Der Riegel fällt
    // dann aus — sichtbar im Log, nicht still.
    logger.warn('Depot-Bindungen nicht lesbar', err);
    return {};
  }
}

/**
 * Darf `uid` dieses Depot benutzen? Reine Abfrage, schreibt nichts.
 */
export async function pruefeDepot(
  kontoId: string | null | undefined,
  mode: string,
  uid: string,
): Promise<BindungsBefund & { fingerabdruck: string }> {
  const fp = fingerabdruck(kontoId, mode);
  if (!fp) return { ok: true, zustand: 'frei', fingerabdruck: '' };
  const alle = await leseBindungen();
  return { ...pruefeBindung(fp, uid, alle[fp]), fingerabdruck: fp };
}

/**
 * Depot auf `uid` eintragen.
 *
 * In einer Transaktion, und die Prüfung wiederholt sich DARIN: Zwischen
 * `pruefeDepot` und dem Schreiben liegen Netzwerk-Millisekunden, in denen
 * ein zweiter Verbinden-Aufruf dasselbe Depot belegen kann. Genau dieses
 * Rennen soll der Riegel verhindern — es außerhalb der Transaktion zu
 * prüfen hieße, ihn an der einzigen Stelle offen zu lassen, an der er
 * gebraucht wird.
 */
export async function bindeDepot(
  kontoId: string | null | undefined,
  mode: string,
  uid: string,
  jetzt: Date = new Date(),
): Promise<BindungsBefund> {
  const fp = fingerabdruck(kontoId, mode);
  if (!fp) return { ok: true, zustand: 'frei' };
  await raeumeAltenOrt();
  const db = getFirestore();
  const ref = db.doc(REF);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const alle = (snap.get('depots') as Record<string, Bindung> | undefined) ?? {};
    const befund = pruefeBindung(fp, uid, alle[fp]);
    if (!befund.ok) return befund;
    tx.set(
      ref,
      { depots: { [fp]: { uid, at: jetzt.toISOString(), mode } }, updatedAt: jetzt.toISOString() },
      { merge: true },
    );
    return befund;
  });
}

/**
 * Bindung eines Kontos lösen — beim Trennen der Broker-Verbindung.
 *
 * Löscht NUR, wenn das Depot auch diesem Konto gehört. Sonst könnte ein
 * Nutzer die Bindung eines fremden Kontos aufheben und sich danach selbst
 * eintragen — der Riegel wäre in zwei Schritten zu umgehen.
 */
export async function loeseDepot(
  kontoId: string | null | undefined,
  mode: string,
  uid: string,
): Promise<void> {
  const fp = fingerabdruck(kontoId, mode);
  if (!fp) return;
  await raeumeAltenOrt().catch((err: unknown) => logger.warn('Depot-Bindungen: Umzug gescheitert', err));
  const db = getFirestore();
  const ref = db.doc(REF);
  await db
    .runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const alle = (snap.get('depots') as Record<string, Bindung> | undefined) ?? {};
      if (alle[fp]?.uid !== uid) return;
      const rest = { ...alle };
      delete rest[fp];
      tx.set(ref, { depots: rest, updatedAt: new Date().toISOString() });
    })
    .catch((err: unknown) => logger.warn(`Depot-Bindung ${uid} nicht gelöst`, err));
}

/**
 * Verwaiste Bindungen freigeben — die Selbstheilung des Riegels.
 *
 * Owner-Direktive 12.08.: „unkompliziert, mit möglichst wenig
 * Verwaltungsaufwand." Ohne diese Räumung bliebe ein Depot nach einem
 * gelöschten oder zurückgesetzten Konto dauerhaft belegt, und der Owner
 * müsste von Hand eingreifen.
 *
 * ── Warum jedes Konto EINZELN geprüft wird ───────────────────────────────
 *
 * Naheliegend wäre, die im Scan gesehenen Konten als Wahrheit zu nehmen. Das
 * wäre falsch: Der Scan sieht nur freigeschaltete, laufende Konten. Ein
 * pausiertes, gesperrtes oder gerade zurücksetzendes Konto kommt dort nicht
 * vor — und verlöre sein Depot an den Nächsten, der es verbindet.
 *
 * Deshalb ein gezielter Read je Bindung. Das sind so viele Reads wie es
 * verbundene Depots gibt (heute: zwei), einmal je Scan. Der Preis ist
 * vernachlässigbar; die Verwechslung wäre es nicht.
 */
export async function raeumeWaisen(jetzt: Date = new Date()): Promise<string[]> {
  const db = getFirestore();
  const alle = await leseBindungen();
  const uids = [...new Set(Object.values(alle).map((b) => b?.uid).filter((u): u is string => !!u))];
  if (uids.length === 0) return [];

  const befund: Record<string, boolean> = {};
  await Promise.all(
    uids.map(async (uid) => {
      try {
        const snap = await db.collection('users').doc(uid).collection('private').doc('broker').get();
        befund[uid] = snap.exists;
      } catch (err) {
        // Lesefehler heißt NICHT „nicht vorhanden". Der Eintrag bleibt weg,
        // und `verwaisteBindungen` behandelt fehlende Einträge als
        // ungeprüft — die Bindung überlebt eine Runde länger. Genau richtig:
        // Ein Datenverlust aus einem Netzwerkfehler wäre nicht reparabel.
        logger.warn(`Waisen-Prüfung ${uid} fehlgeschlagen`, err);
      }
    }),
  );

  const waisen = verwaisteBindungen(alle, befund);
  if (waisen.length === 0) return [];

  const rest = { ...alle };
  for (const fp of waisen) delete rest[fp];
  await db
    .doc(REF)
    .set({ depots: rest, updatedAt: jetzt.toISOString() })
    .catch((err: unknown) => logger.warn('Waisen nicht geräumt', err));
  logger.info(`Depot-Bindungen: ${waisen.length} verwaiste freigegeben`);
  return waisen;
}
