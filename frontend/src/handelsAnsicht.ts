/**
 * Rechenregeln des Trade-Fensters — pur, damit sie ohne Browser prüfbar sind.
 *
 * Anlass (Prüfbefund 02.01.2027): Beim Verkaufen stand dort die KAUF-Rechnung
 * („Gesamt $271.71, Kaufkraft danach $430.75" für 1 Stück), verkauft wurden
 * aber alle 5 — der Server schließt immer die ganze Position. Und die Gebühr
 * war für jede Klasse dieselbe.
 */
import {
  KRYPTO_LIMIT_PUFFER,
  classify,
  feeRateForClass,
  kontoWert,
  positionValue,
  umkehrBesitz,
  type HandkaufGrund,
  type Position,
} from '../../shared/src/index.js';

/** Was „Verkaufen" bzw. „Short schließen" wirklich tut. */
export interface SchlussVorschau {
  menge: number;
  /** Erlös (Long) bzw. Kosten des Eindeckens (Short), nach Gebühr. */
  betrag: number;
  gebuehr: number;
  /** Ergebnis gegen den Einstand (der die Einstiegsgebühr schon enthält). */
  ergebnis: number;
}

export function schlussVorschau(p: Pick<Position, 'symbol' | 'qty' | 'avgEntry' | 'side'>, kurs: number): SchlussVorschau {
  const short = p.side === 'short';
  const satz = feeRateForClass(classify(p.symbol));
  const eff = kurs * (short ? 1 + satz : 1 - satz);
  return {
    menge: p.qty,
    betrag: p.qty * eff,
    gebuehr: p.qty * kurs * satz,
    ergebnis: (short ? p.avgEntry - eff : eff - p.avgEntry) * p.qty,
  };
}

export interface KaufVorschau {
  zwischensumme: number;
  gebuehr: number;
  gesamt: number;
  /** Höchstens so viel kostet es (Krypto: Limit mit Puffer). */
  hoechstens: number;
}

export function kaufVorschau(symbol: string, menge: number, kurs: number): KaufVorschau {
  const klasse = classify(symbol);
  const satz = feeRateForClass(klasse);
  const zwischensumme = menge * kurs;
  const puffer = klasse === 'crypto' ? KRYPTO_LIMIT_PUFFER : 0;
  return {
    zwischensumme,
    gebuehr: zwischensumme * satz,
    gesamt: zwischensumme * (1 + satz),
    hoechstens: zwischensumme * (1 + puffer) * (1 + satz),
  };
}

/** Lage des Kontos für `pruefeHandkauf`. Der Server nimmt beim Bargeld zusätzlich den Broker-Stand und nennt dann die mögliche Menge. */
export function kaufLage(
  symbol: string,
  kurs: number,
  buch: number,
  positionen: readonly Position[],
): { bargeld: number; wert: number; bestandWert: number } {
  const p = positionen.find((x) => x.symbol === symbol);
  return {
    bargeld: buch,
    wert: kontoWert(buch, positionen, new Map([[symbol, kurs]])),
    bestandWert: p ? positionValue(p, kurs) : 0,
  };
}

export type KnopfZustand = { kaufen: 'kaufen' | 'eindecken'; kaufenAn: boolean; verkaufenAn: boolean; grund: HandkaufGrund | 'automatik' | null };

/** Welche Knöpfe etwas bewirken können — bevor jemand bestätigt, nicht danach. */
export function knopfZustand(
  p: Pick<Position, 'side' | 'core' | 'quelle'> | undefined,
  kaufGrund: HandkaufGrund | null,
  leerverkaufErlaubt: boolean,
): KnopfZustand {
  if (p?.side === 'short') return { kaufen: 'eindecken', kaufenAn: true, verkaufenAn: false, grund: null };
  const grund = p !== undefined && (p.core === true || umkehrBesitz(p)) ? 'automatik' : kaufGrund;
  return { kaufen: 'kaufen', kaufenAn: grund === null, verkaufenAn: p !== undefined || leerverkaufErlaubt, grund };
}
