/**
 * Kurse frisch gesplitteter Aktien bis 09:40 New York zurückhalten.
 *
 * Kurz nach der Eröffnung eines Ex-Tags liefert die Kursquelle womöglich noch
 * den alten, ungeteilten Kurs. Gegen die schon geteilte Stückzahl wäre das ein
 * Scheinverlust (Notbremse, Zwangsverkauf ANDERER Positionen) oder ein
 * Scheingewinn (Ziel, doppelt so große Käufe). Ohne Kurs rechnet jeder Lauf
 * von selbst richtig: kein Verkauf, Bewertung zum Einstand — und der Stop beim
 * Broker steht weiter. Umkehr-Verkäufe holt der Lauf um 10:10 nach.
 */
import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { splitRuheSymbole, splitRuheZeit } from '../../../shared/src/index.js';

export async function ohneSplitKurse<T>(kurse: Map<string, T>, now: Date): Promise<Map<string, T>> {
  // Außerhalb der zwanzig Minuten kostet die Prüfung keinen Lesezugriff.
  if (!splitRuheZeit(now)) return kurse;
  try {
    const stand = (await getFirestore().doc('meta/splits').get()).data();
    const ruhe = splitRuheSymbole(stand?.['splits'], now).filter((s) => kurse.has(s));
    if (ruhe.length === 0) return kurse;
    logger.info(`Split heute: ${ruhe.join(', ')} bis 09:40 ohne Kurs`);
    const aus = new Map(kurse);
    for (const s of ruhe) aus.delete(s);
    return aus;
  } catch (err) {
    logger.warn('Split-Stand nicht lesbar', err);
    return kurse;
  }
}
