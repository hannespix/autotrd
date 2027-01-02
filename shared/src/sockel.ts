/**
 * Der ruhige Sockel: dauerhaft im S&P 500 (Owner-Entscheidung 02.01.2027).
 *
 * Vorher hielt er die acht am stärksten gestiegenen Titel aus rund 12.800
 * Papieren, nur solange der Markt über seinem 200-Tage-Schnitt stand. Die
 * Messung sprach dagegen: US-Aktien im Sockel −2,10 % je eingesetztem Dollar
 * (380 Trades), das Schattenbuch seit 31.10. −15,6 % gegen −4,0 % beim
 * S&P 500, und der Marktfilter schaltete in sechs Wochen fünfmal um.
 *
 * Das ist KEINE Kante, sondern Marktprämie: Der Fonds fiel seit 2001
 * zeitweise um 55 %. Der Trendfilter hätte den größten Rückgang auf 24 %
 * begrenzt, seit 2009 aber Rendite gekostet — bewusst nicht gewählt.
 *
 * Das alte Ranking läuft als Schattenbuch weiter (`meta/momentumBook`): Nur
 * so zeigt sich, ob die Entscheidung richtig war.
 */
import type { TargetPosition } from './momentum.js';

export const SOCKEL_SYMBOL = 'SPY';

export const SOCKEL_ZIEL: readonly TargetPosition[] = [{ symbol: SOCKEL_SYMBOL, weight: 1 }];

/**
 * Ändert sich das Ziel, ist das Rebalancing SOFORT fällig — nicht erst nach
 * Ablauf der Woche, in der noch das alte Ziel galt.
 */
export const SOCKEL_ZIEL_VERSION = 'index-1';

/**
 * Die Konfluenz (5-Minuten-Signale) eröffnet nichts mehr, sie wird nur noch
 * gemessen: Über 120.000 nachverfolgte Signale lagen VOR Kosten bei null.
 * Ausstiege, Stops und das Schattenbuch laufen unverändert.
 */
export const KONFLUENZ_NUR_MESSUNG = true;
