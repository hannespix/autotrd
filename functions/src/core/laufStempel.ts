/**
 * Stempel eines geplanten Laufs (02.01.2027) — Messgrundlage des Wächters
 * (`bewerteLaeufe`). Geschrieben NACH getaner Arbeit: Ein Lauf, der abstürzt
 * oder am Zeitlimit stirbt, hinterlässt keinen — ebenso einer, der mangels
 * frischer Kurse nichts tun konnte (`ohneDaten`). Nur Zeitpunkte, keine Konten
 * (`meta/**` ist öffentlich lesbar).
 */
import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import type { LaufName } from '../../../shared/src/index.js';

export async function mitStempel(name: LaufName, lauf: () => Promise<unknown>): Promise<void> {
  const r = await lauf();
  if ((r as { ohneDaten?: boolean } | undefined)?.ohneDaten === true) return;
  await getFirestore().doc('meta/laeufe').set({ [name]: new Date().toISOString() }, { merge: true })
    .catch((err: unknown) => logger.warn(`Lauf-Stempel ${name} nicht geschrieben`, err));
}
