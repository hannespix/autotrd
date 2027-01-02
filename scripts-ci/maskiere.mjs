/**
 * Nutzer-Kennungen aus Diagnose-Ausgaben entfernen (Prüfbefund 02.01.2027).
 *
 * Das Repo ist öffentlich — und damit jedes Job-Log. Die Functions loggen
 * keine Schlüssel, aber sehr wohl Firebase-uids neben Symbol und Stückzahl
 * („Abgleich <uid>: … Buch 27 / Broker 6"). Das ist Personenbezug und hat in
 * einem öffentlichen Log nichts verloren.
 *
 * Ersetzt wird durch K1, K2 … in der Reihenfolge des Auftretens: Innerhalb
 * EINER Ausgabe bleiben Konten unterscheidbar, über Ausgaben hinweg nicht.
 * Bewusst kein Hash: Wer eine uid aus einem alten Log kennt, könnte ihn
 * nachrechnen.
 */

/** Firebase-uid: 28 Zeichen Base62 — auch innerhalb einer clientOrderId (`<uid>-ETH-USD-…`). */
const UID = /(?<![A-Za-z0-9])[A-Za-z0-9]{28}(?![A-Za-z0-9])/g;
const MAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Liefert eine Maskierung mit eigenem Gedächtnis (ein Aufruf je Ausgabe). */
export function neueMaskierung() {
  const bekannt = new Map();
  return (text) =>
    String(text)
      .replace(MAIL, '<mail>')
      .replace(UID, (uid) => {
        if (!bekannt.has(uid)) bekannt.set(uid, `K${bekannt.size + 1}`);
        return bekannt.get(uid);
      });
}
