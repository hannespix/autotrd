/**
 * splitLauf — Aktiensplits auf die Positionen anwenden (02.01.2027).
 *
 * Werktags 09:20 und 09:27 New York, kurz vor der Eröffnung (09:38 nur für
 * das, worauf der Broker da noch warten ließ): früh genug, dass
 * die Notbremse nie einen ungeteilten Einstand gegen einen geteilten Kurs
 * hält, und spät genug, dass Depotwert und neuer Kurs nicht stundenlang
 * auseinanderliegen.
 *
 * Wem wird geglaubt (Red-Team 02.01.2027)?
 *  - Broker-Position: dem Broker. Umgestellt wird, sobald ER die neue
 *    Stückzahl zeigt — auch ein paar Tage später, falls ein Lauf ausfiel. Nur
 *    im letzten Lauf des Ex-Tags und nur auf Alpacas eigene Meldung hin auch
 *    ohne diese Bestätigung, denn ab 09:30 gilt der neue Kurs.
 *  - Reine Buch-Position: der Meldung, nur am Ex-Tag selbst.
 * Bis 09:40 handelt kein Lauf diese Aktien (`ohneSplitKurse`).
 * Gefragt werden Alpaca UND Yahoo; Yahoos Abspaltungen sind aussortiert.
 */
import { getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import {
  brokerGenauUmgestellt,
  brokerUmgestellt,
  classify,
  leseSplits,
  splitAnwenden,
  splitMarke,
  type Position,
  type Split,
} from '../../../shared/src/index.js';
import { ALPACA_DATEN_BASIS } from '../core/alpacaNews.js';
import { alpacaBestand, envSchluessel, vonAlpacaSymbol, zuAlpacaSymbol } from '../core/alpacaBroker.js';
import { mitStempel } from '../core/laufStempel.js';
import { mitGrenze, yahooSplits } from '../core/marketData.js';
import { brokerVerbindungLesend } from '../core/orderRouting.js';

/** US-Aktien und ETFs; Futures, Indizes und Devisen (`GC=F`, `^VIX`) kennen keine Splits. */
const AKTIE = /^[A-Z]{1,6}(?:[.-][A-Z]{1,2})?$/;

const nyTag = (d: Date): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(d);

async function alpacaSplits(symbole: readonly string[], tag: string): Promise<Split[]> {
  const k = envSchluessel();
  if (!k) throw new Error('keine Alpaca-Schlüssel');
  const aus: Split[] = [];
  for (let i = 0; i < symbole.length; i += 100) {
    const q = new URLSearchParams({
      symbols: symbole.slice(i, i + 100).map(zuAlpacaSymbol).join(','),
      types: 'forward_split,reverse_split',
      // Sortiert und gefiltert wird dort nach Verarbeitungstag — ein paar Tage Luft um den Ex-Tag.
      start: new Date(Date.parse(tag) - 5 * 86_400_000).toISOString().slice(0, 10),
      end: new Date(Date.parse(tag) + 5 * 86_400_000).toISOString().slice(0, 10),
      data_quality: 'all',
      limit: '1000',
    });
    const res = await fetch(`${ALPACA_DATEN_BASIS}/v1/corporate-actions?${q.toString()}`, {
      headers: { 'APCA-API-KEY-ID': k.keyId, 'APCA-API-SECRET-KEY': k.secret },
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    aus.push(...leseSplits(await res.json()));
  }
  return aus;
}

/** So viele Tage zurück zählt ein Ex-Tag noch (Nachholen nach einem Ausfall). */
const NACHHOLEN_TAGE = 4;

interface Fund extends Split {
  quelle: 'alpaca' | 'yahoo';
}

/** Splits der letzten Tage für die gehaltenen Werte — Alpaca zuerst, Yahoo ergänzt. */
async function splitsVon(symbole: readonly string[], tag: string): Promise<{ funde: Map<string, Fund>; alpacaOk: boolean }> {
  const ab = new Date(Date.parse(tag) - NACHHOLEN_TAGE * 86_400_000).toISOString().slice(0, 10);
  const passt = (s: Split): boolean => s.exTag >= ab && s.exTag <= tag;
  const funde = new Map<string, Fund>();
  let alpacaOk = true;
  try {
    for (const s of await alpacaSplits(symbole, tag)) {
      const symbol = vonAlpacaSymbol(s.symbol);
      if (passt(s)) funde.set(symbol, { ...s, symbol, quelle: 'alpaca' });
    }
  } catch (err) {
    alpacaOk = false;
    logger.warn(`splitLauf: Alpaca liefert keine Kapitalmaßnahmen (${err instanceof Error ? err.message : String(err)}) — nur Yahoo`);
  }
  // Auch bei einer leeren Alpaca-Antwort: Sie heißt nicht, dass es keinen gab.
  const rest = symbole.filter((x) => !funde.has(x));
  const antworten = await mitGrenze(rest.map((x) => () => yahooSplits(x)));
  antworten.forEach((a, i) => {
    const s = a.status === 'fulfilled' ? a.value.find(passt) : undefined;
    if (s) funde.set(rest[i]!, { ...s, quelle: 'yahoo' });
  });
  return { funde, alpacaOk };
}

export async function runSplitLauf(now = new Date(), letzterVersuch = now.getUTCMinutes() >= 25): Promise<{ splits: number; angepasst: number; wartet: number }> {
  const db = getFirestore();
  const tag = nyTag(now);
  const alle = (await db.collectionGroup('positions').get()).docs
    .filter((d) => d.ref.path.startsWith('users/') && AKTIE.test(d.id) && classify(d.id) !== 'crypto');
  const { funde, alpacaOk } = await splitsVon([...new Set(alle.map((d) => d.id))].sort(), tag);
  /* Was ein früherer Lauf HEUTE gefunden hat, gilt weiter: Fällt eine Quelle
   * um 09:27 aus, verschwände der Split sonst aus dem Stand, und ab 09:30
   * zählte der alte Kurs gegen die schon geteilte Stückzahl. */
  const frueher = (await db.doc('meta/splits').get()).data();
  if (frueher?.['tag'] === tag && Array.isArray(frueher['splits'])) {
    for (const f of frueher['splits'] as Fund[]) if (!funde.has(f.symbol)) funde.set(f.symbol, f);
  }
  let angepasst = 0;
  let wartet = 0;
  /* Öffentlich lesbar: nur Marktinformation und Anzahlen, keine Konten. Schon
   * VOR dem Umstellen geschrieben, damit ab jetzt niemand mit dem alten Kurs
   * gegen die neue Stückzahl rechnet. */
  const stand = async (): Promise<unknown> =>
    db.doc('meta/splits').set({ at: now.toISOString(), tag, alpacaOk, geprueft: new Set(alle.map((d) => d.id)).size, splits: [...funde.values()], angepasst, wartet });
  await stand();
  for (const d of alle) {
    const s = funde.get(d.id);
    if (!s) continue;
    const uid = d.ref.parent.parent!.id;
    try {
      const pos = d.data() as Position;
      const erwartet = pos.qty * s.faktor;
      // Schon angewandt, zu neu — oder übernommen; das klärt beim Broker erst seine Stückzahl.
      if (splitAnwenden(pos, s, pos.broker === true ? erwartet : null) === null) continue;
      let brokerMenge: number | null = null;
      if (pos.broker === true) {
        const v = await brokerVerbindungLesend(uid);
        const b = v ? await alpacaBestand(v.mode, d.id, v.schluessel).catch(() => undefined) : undefined;
        /* Tage später zählt nur die genaue Zahl: Inzwischen Gekauftes liegt
         * sonst näher am geteilten Stand, ohne dazuzugehören. */
        const passt = b !== undefined && b !== null && b.qty > 0
          && (s.exTag === tag ? brokerUmgestellt : brokerGenauUmgestellt)(pos.qty, s.faktor, b.qty);
        if (b && passt) brokerMenge = b.qty;
        else if (letzterVersuch && s.exTag === tag && s.quelle === 'alpaca' && splitAnwenden(pos, s) !== null) {
          // Zusammengelegte Bruchteile zahlt der Broker aus: ganze Stücke, sonst fehlte ihm nachher etwas.
          if (s.faktor < 1 && erwartet >= 1) brokerMenge = Math.floor(erwartet + 1e-9);
          logger.error(`splitLauf ${uid} ${d.id}: Broker zeigt den Split ${splitMarke(s)} noch nicht — Buch wird trotzdem umgestellt`);
        } else {
          wartet += 1;
          logger.warn(`splitLauf ${uid} ${d.id}: ${splitMarke(s)} (${s.quelle}) vom Broker noch nicht bestätigt`);
          continue;
        }
      } else if (s.exTag !== tag) continue;
      const ok = await db.runTransaction(async (tx) => {
        const frisch = await tx.get(d.ref);
        if (!frisch.exists) return false;
        const p = frisch.data() as Position;
        // Hat sich die Menge inzwischen bewegt, entscheidet der nächste Lauf neu.
        if (p.qty !== pos.qty) return false;
        const neu = splitAnwenden(p, s, brokerMenge);
        if (!neu) return false;
        tx.update(d.ref, { ...neu });
        return true;
      });
      if (ok) {
        angepasst += 1;
        logger.warn(`SPLIT ${uid} ${d.id}: ${splitMarke(s)} (${s.quelle}) angewandt`);
      }
      if (s.neuesSymbol) logger.error(`splitLauf ${uid} ${d.id}: heißt jetzt ${s.neuesSymbol} — bitte das Depot übernehmen`);
    } catch (err) {
      logger.error(`splitLauf ${uid} ${d.id}: nicht umgestellt`, err);
    }
  }
  await stand();
  return { splits: funde.size, angepasst, wartet };
}

export const splitLauf = onSchedule(
  {
    schedule: '20,27,38 9 * * 1-5',
    timeZone: 'America/New_York',
    retryCount: 0,
    timeoutSeconds: 300,
    memory: '512MiB',
    secrets: ['BROKER_MASTER_KEY', 'ALPACA_API_KEY', 'ALPACA_SECRET_KEY'],
  },
  async () => {
    await mitStempel('splitLauf', () => runSplitLauf());
  },
);
