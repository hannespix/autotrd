/**
 * Aktiensplits auf Buch-Positionen anwenden (02.01.2027).
 *
 * Ohne das sähe ein Split 10:1 im Buch wie ein Kurssturz von 90 % aus: Die
 * Notbremse verkaufte die alte Stückzahl zum neuen Kurs, verbuchte einen
 * Verlust, den es nie gab — und neun Zehntel der Aktien blieben beim Broker
 * ohne Führung liegen.
 */
import type { Position } from './strategy.js';

export interface Split {
  symbol: string;
  /** Neue je alte Aktie: 10 bei 10:1, 0,02 bei 1:50. */
  faktor: number;
  /** Erster Handelstag mit neuem Kurs (YYYY-MM-DD). */
  exTag: string;
  neuesSymbol?: string | undefined;
}

/** Antwort von `GET /v1/corporate-actions` lesen; Unvollständiges fällt heraus. */
export function leseSplits(roh: unknown): Split[] {
  const ca = ((roh ?? {}) as Record<string, unknown>)['corporate_actions'] as Record<string, unknown> | undefined;
  const aus: Split[] = [];
  for (const art of ['forward_splits', 'reverse_splits']) {
    const liste = ca?.[art];
    if (!Array.isArray(liste)) continue;
    for (const e of liste as Array<Record<string, unknown>>) {
      const faktor = Number(e['new_rate']) / Number(e['old_rate']);
      const symbol = e['symbol'];
      const exTag = e['ex_date'];
      if (typeof symbol !== 'string' || typeof exTag !== 'string' || !splitFaktorGueltig(faktor)) continue;
      const neu = e['new_symbol'];
      aus.push({ symbol, faktor, exTag, ...(typeof neu === 'string' && neu !== '' && neu !== symbol ? { neuesSymbol: neu } : {}) });
    }
  }
  return aus;
}

/** Ein Faktor, der wirklich etwas teilt oder zusammenlegt. */
export function splitFaktorGueltig(f: number): boolean {
  return Number.isFinite(f) && f > 0 && Math.abs(f - 1) > 1e-9 && f <= 1_000 && f >= 1 / 10_000;
}

/** Merkmal an der Position: dieser Split ist angewandt. */
export const splitMarke = (s: Pick<Split, 'faktor' | 'exTag'>): string => `${s.exTag}|${Math.round(s.faktor * 1e8) / 1e8}`;

/**
 * Yahoo führt auch Abspaltungen als „Split" (GE am 02.04.2024: 1253:1000) —
 * dort ändert sich die Stückzahl gar nicht. Ein echter Split geht in kleinen
 * ganzen Zahlen auf: 10:1, 3:2, 1:50.
 */
export function glatterSplit(zaehler: number, nenner: number): boolean {
  if (!Number.isInteger(zaehler) || !Number.isInteger(nenner) || zaehler <= 0 || nenner <= 0) return false;
  let [a, b] = [zaehler, nenner];
  while (b !== 0) [a, b] = [b, a % b];
  return Math.min(zaehler, nenner) / a <= 5;
}

/**
 * Hat der Broker die Stückzahl schon umgestellt? Entscheidend ist, welcher der
 * beiden Stände näher liegt — bei einer Zusammenlegung bleibt oft ein Bruchteil
 * übrig, den er in Bargeld auszahlt.
 */
export function brokerUmgestellt(buchMenge: number, faktor: number, brokerMenge: number): boolean {
  return Math.abs(brokerMenge - buchMenge * faktor) < Math.abs(brokerMenge - buchMenge);
}

/**
 * Zeigt der Broker GENAU die geteilte Zahl (bis auf einen ausgezahlten
 * Bruchteil)? Beides muss gelten: Bei Bruchstücken liegt auch der
 * unveränderte Bestand weniger als ein Stück daneben.
 */
export function brokerGenauUmgestellt(buchMenge: number, faktor: number, brokerMenge: number): boolean {
  return brokerUmgestellt(buchMenge, faktor, brokerMenge) && Math.abs(brokerMenge - buchMenge * faktor) < 1;
}

const NY_ZEIT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function nyUhr(d: Date): { tag: string; zeit: string } {
  const t = Object.fromEntries(NY_ZEIT.formatToParts(d).map((x) => [x.type, x.value]));
  return { tag: `${t['year']}-${t['month']}-${t['day']}`, zeit: `${t['hour']}:${t['minute']}` };
}

/** Vom ersten Split-Lauf bis zehn Minuten nach der Eröffnung ist der Kurs am Ex-Tag nicht vertrauenswürdig. */
export function splitRuheZeit(jetzt: Date): boolean {
  const { zeit } = nyUhr(jetzt);
  return zeit >= '09:20' && zeit < '09:40';
}

/** Aktien, deren Split HEUTE gilt (`meta/splits.splits`) und deren Kurs deshalb noch ruht. */
export function splitRuheSymbole(splits: unknown, jetzt: Date): string[] {
  if (!Array.isArray(splits) || !splitRuheZeit(jetzt)) return [];
  const { tag } = nyUhr(jetzt);
  return (splits as Array<Partial<Split>>).filter((s) => s?.exTag === tag && typeof s.symbol === 'string').map((s) => s.symbol!);
}

/**
 * Was sich an der Position ändert — oder `null`, wenn nichts zu tun ist (schon
 * angewandt, am Ex-Tag eröffnet oder aus dem Depot übernommen). Der
 * eingesetzte Betrag bleibt gleich: Menge mal Faktor, jeder Kurs geteilt durch
 * ihn.
 */
export function splitAnwenden(
  p: Position,
  s: Split,
  /** Stückzahl beim Broker, falls er schon umgestellt hat; `null` = reine Buch-Position oder unbestätigt. */
  brokerMenge: number | null = null,
): (Partial<Position> & { splits: string[] }) | null {
  // Je Ex-Tag höchstens EINER: Zwei Quellen schreiben denselben Faktor verschieden.
  if (p.splits?.some((m) => m.startsWith(`${s.exTag}|`))) return null;
  if (!(p.qty > 0) || !splitFaktorGueltig(s.faktor)) return null;
  // Ab 04:00 New York handelt der Ex-Tag zum neuen Kurs; 08:00 UTC liegt im Sommer genau dort, im Winter davor.
  if (!(Date.parse(p.openedAt) < Date.parse(`${s.exTag}T08:00:00Z`))) return null;
  const erwartet = Math.round(p.qty * s.faktor * 1e9) / 1e9;
  /* Der Broker stellt über Nacht um: Was ab Mitternacht New York übernommen
   * wurde, gilt als umgestellt — außer er zeigt jetzt genau die geteilte Zahl
   * (Übernahme kurz VOR seiner Umstellung). */
  const genau = brokerMenge !== null && brokerGenauUmgestellt(p.qty, s.faktor, brokerMenge);
  if (p.mengeStandAt !== undefined && !(Date.parse(p.mengeStandAt) < Date.parse(`${s.exTag}T05:00:00Z`)) && !genau) return null;

  /* Der Broker zahlt Bruchteile aus, hält also bis zu einem Stück weniger als
   * gerechnet. Hält er MEHR, gehört der Rest nicht diesem Buch. */
  const qty = brokerMenge !== null && brokerMenge < erwartet && erwartet - brokerMenge < 1 ? brokerMenge : erwartet;
  const kurs = (x: number): number => Math.round((x / s.faktor) * 1e6) / 1e6;
  const marken: Partial<Position> = {};
  for (const k of ['stopLoss', 'takeProfit', 'highWater', 'lowWater'] as const) {
    const wert = p[k];
    if (typeof wert === 'number') Object.assign(marken, { [k]: kurs(wert) });
  }
  return {
    ...marken,
    ...(p.kiStop ? { kiStop: { ...p.kiStop, level: kurs(p.kiStop.level) } } : {}),
    qty,
    avgEntry: kurs(p.avgEntry),
    /* Vorwärts passt der Broker stehende VERKAUFS-Stops selbst an (Preis und
     * Menge); Kauf-Stops eines Shorts lässt er stehen, und bei einer
     * Zusammenlegung storniert er alles. In beiden Fällen bleibt hier der
     * alte Stand, und die Schutz-Runde legt den Stop neu an. */
    ...(p.schutz && s.faktor > 1 && p.side !== 'short'
      ? { schutz: { ...p.schutz, stopPreis: kurs(p.schutz.stopPreis), qty: Math.floor(p.schutz.qty * s.faktor) } }
      : {}),
    splits: [...(p.splits ?? []), splitMarke(s)].slice(-5),
  };
}
