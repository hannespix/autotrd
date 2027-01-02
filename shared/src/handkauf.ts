/**
 * Grenzen für den Kauf von Hand (Prüfbefund 02.01.2027) — EINE Rechnung für
 * Server und Oberfläche.
 *
 * Mit eingetippter Stückzahl umging der Handkauf bis dahin jede Größen- und
 * Bargeldgrenze (`planeMenge` nimmt eine ausdrückliche Menge ungeprüft): Bei
 * 10.000 $ Bargeld wurden 200 Stück zu 180 $ angenommen, und ein
 * Margin-Konto hätte das auf Kredit gefüllt. Krypto ging umgekehrt nur in
 * ganzen Einheiten — unter einem ganzen Bitcoin war kein Kauf möglich.
 */
import { KRYPTO_LIMIT_PUFFER, MAX_QTY, feeRateForClass, type Position } from './strategy.js';
import { positionValue } from './portfolio.js';
import { classify } from './universe.js';

/** Höchstanteil EINER Position am Konto — dieselbe harte Hülle wie für die Engine. */
export const HANDKAUF_MAX_ANTEIL_PCT = 25;

/** Kleinster Krypto-Auftrag beim Broker. */
export const KRYPTO_MIN_WERT = 10;

const KRYPTO_STELLEN = 1e6;

/**
 * Eingabe → Stückzahl: Krypto in Bruchteilen (6 Stellen), alles andere ganz.
 * Immer abgerundet — nie mehr kaufen, als jemand eingetippt hat; Vorschau und
 * Order lesen deshalb dieselbe Zahl (Audit 11.08.: „2,7 × 250 = 675 $", gekauft
 * wurden 2). `0` heißt
 * „keine brauchbare Eingabe"; aus 0,01 BTC wird nie wieder still 1 BTC.
 */
export function handMenge(symbol: string, roh: string | number | null | undefined): number {
  const n = typeof roh === 'number' ? roh : Number(String(roh ?? '').trim().replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0) return 0;
  const abgerundet = classify(symbol) === 'crypto' ? Math.floor(n * KRYPTO_STELLEN + 1e-6) / KRYPTO_STELLEN : Math.floor(n);
  return Math.min(MAX_QTY, abgerundet);
}

/** Was der Kauf im schlechtesten Fall kostet (Krypto: Limit mit Puffer, plus Gebühr). */
export function handkaufKosten(symbol: string, menge: number, kurs: number): number {
  const klasse = classify(symbol);
  return menge * kurs * (1 + (klasse === 'crypto' ? KRYPTO_LIMIT_PUFFER : 0)) * (1 + feeRateForClass(klasse));
}

export type HandkaufGrund = 'menge' | 'zu_klein' | 'guthaben' | 'groesse';

/** Kontowert aus Bargeld und Positionen; ohne Kurs zählt der Einstand. */
export function kontoWert(bargeld: number, positionen: readonly Position[], kurse: ReadonlyMap<string, number> = new Map()): number {
  return positionen.reduce((s, p) => s + positionValue(p, kurse.get(p.symbol) ?? null), bargeld);
}

/** Größte erlaubte Menge: Guthaben UND Höchstanteil (Bestand zählt mit). */
export function handkaufMax(
  symbol: string,
  kurs: number,
  konto: { bargeld: number; wert: number; bestandWert?: number },
): number {
  if (!(kurs > 0)) return 0;
  const jeStueck = handkaufKosten(symbol, 1, kurs);
  const nachGroesse = (Math.max(0, konto.wert) * HANDKAUF_MAX_ANTEIL_PCT) / 100 - Math.max(0, konto.bestandWert ?? 0);
  const betrag = Math.min(Math.max(0, konto.bargeld), nachGroesse);
  return betrag > 0 ? handMenge(symbol, betrag / jeStueck) : 0;
}

/** Darf dieser Kauf raus? `null` = ja. */
export function pruefeHandkauf(
  symbol: string,
  menge: number,
  kurs: number,
  konto: { bargeld: number; wert: number; bestandWert?: number },
): HandkaufGrund | null {
  if (!(menge > 0) || menge > MAX_QTY || handMenge(symbol, menge) !== menge) return 'menge';
  if (classify(symbol) === 'crypto' && menge * kurs < KRYPTO_MIN_WERT) return 'zu_klein';
  const kosten = handkaufKosten(symbol, menge, kurs);
  if (kosten > konto.bargeld + 1e-9) return 'guthaben';
  const grenze = (konto.wert * HANDKAUF_MAX_ANTEIL_PCT) / 100;
  if (kosten + Math.max(0, konto.bestandWert ?? 0) > grenze + 1e-9) return 'groesse';
  return null;
}

/**
 * Ablehnung als Code mit der größten möglichen Menge — Server und
 * Trade-Fenster zeigen damit wörtlich dieselbe Meldung.
 */
export function handkaufCode(grund: HandkaufGrund, max: number): string {
  if (grund === 'menge') return 'srv.handkaufMenge';
  if (grund === 'zu_klein') return `srv.handkaufZuKlein|${KRYPTO_MIN_WERT}`;
  return `${grund === 'guthaben' ? 'srv.handkaufGuthaben' : 'srv.handkaufGroesse'}|${max}`;
}
