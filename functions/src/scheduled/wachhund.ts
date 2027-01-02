/**
 * wachhund — der Totmann-Wächter (Audit 13.08., K-4a).
 *
 * Prüft alle 10 Minuten, ob der Scan-Herzschlag (`meta/health.lastRunAt`)
 * noch schlägt und ob die Kursquelle liefert, und schreibt das Urteil nach
 * `meta/health.alarm`. Bei aktivem Alarm schreibt er in JEDEM Tick ein
 * `logger.error` — darauf lässt sich in Cloud Logging ein Log-basierter
 * Alert legen, ohne dass weitere Infrastruktur nötig ist.
 *
 * ── Die ehrliche Grenze dieser Konstruktion ───────────────────────────────
 *
 * Der Wächter läuft selbst im Cloud Scheduler. Stirbt der KOMPLETTE
 * Scheduler (der historische Fall), stirbt er mit. Deshalb ist er nur die
 * zweite von drei Schichten:
 *   1. `healthz` (HTTP) bewertet denselben Herzschlag bei jedem Aufruf und
 *      antwortet 503 — der EXTERNE Uptime-Check (SETUP.md §J) schlägt damit
 *      auch dann an, wenn hier nichts mehr läuft.
 *   2. Dieser Wächter (Log-Alert + `meta/health.alarm`).
 *   3. Das Dashboard rechnet das Urteil clientseitig aus `lastRunAt` —
 *      sichtbar für jeden, der die Seite offen hat.
 *
 * Bewusst KEIN eigenes Scheduler-Intervall unter 10 Minuten: Der Wächter
 * muss nur schneller sein als ein Mensch, nicht schneller als der Scan.
 */

import { getFirestore } from 'firebase-admin/firestore';
import { onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { logger } from 'firebase-functions/v2';
import {
  ABGLEICH_SPERRE_MAX_MIN,
  bewerteAbgleich,
  bewerteAktivitaet,
  bewerteHerzschlag,
  bewerteFillSync,
  bewerteLaeufe,
  bewerteNachrichten,
  naechsterAktivitaetsZustand,
  naechsterAlarm,
  type AktivitaetZustand,
  type AlarmZustand,
  type HerzschlagUrteil,
} from '../../../shared/src/index.js';
import { EMULATOR_TRIGGER_OPTS } from '../core/appcheck.js';

/** Ein Wächter-Durchlauf — pur genug, um ihn im Emulator direkt zu treiben. */
export async function wachhundLauf(now = new Date()): Promise<{
  urteil: HerzschlagUrteil;
  alarm: AlarmZustand;
  aktivitaet: AktivitaetZustand;
  nachrichten: AktivitaetZustand;
}> {
  const db = getFirestore();
  const health = await db.doc('meta/health').get();

  const urteil = bewerteHerzschlag({
    jetztMs: now.getTime(),
    lastRunAt: health.get('lastRunAt') as string | undefined,
    lastRunSkipped: health.get('lastRunSkipped') as string | null | undefined,
    symbolsOk: health.get('symbolsOk') as number | undefined,
    symbolsFailed: health.get('symbolsFailed') as number | undefined,
  });

  const vorher = health.get('alarm') as AlarmZustand | undefined;
  const alarm = naechsterAlarm(vorher, urteil, now.toISOString());

  // Zweite Frage, eigenes Feld (05.10.): Handelt das System überhaupt?
  const aktivitaet = naechsterAktivitaetsZustand(
    health.get('aktivitaet') as AktivitaetZustand | undefined,
    bewerteAktivitaet({
      jetztMs: now.getTime(),
      // `gehandelt` statt `laufend` (Prüfbefund 05.10.): Wartende, gesperrte
      // und live-verriegelte Konten können gar nicht handeln. Momentum-Konten
      // handelt der Momentum-Lauf — sie zählen mit.
      laufend:
        ((health.get('konten.gehandelt') as number | undefined) ?? 0)
        + ((health.get('konten.momentum') as number | undefined) ?? 0),
      trades7t: health.get('trading.trades7t') as number | undefined,
      zaehlungAt: health.get('trading.at') as string | undefined,
    }),
    now.toISOString(),
  );

  // Dritte Frage, eigenes Feld (05.10.): Kommt der Nachrichtenstrom an?
  const stand = await db.doc('meta/nachrichtenStand').get();
  const vorherNachrichten = health.get('nachrichten') as AktivitaetZustand | undefined;
  const nachrichten = naechsterAktivitaetsZustand(
    vorherNachrichten,
    bewerteNachrichten({
      jetztMs: now.getTime(),
      letzterLauf: stand.get('letzterLauf') as string | undefined,
      letzterErfolg: stand.get('letzterErfolg') as string | undefined,
      grund: stand.get('grund') as string | null | undefined,
      rueckstandS: stand.get('rueckstandS') as number | null | undefined,
      fehlerFolge: stand.get('fehlerFolge') as number | undefined,
    }),
    now.toISOString(),
  );

  // `merge: true`, damit der Wächter NIE den Heartbeat überschreibt, den er
  // bewacht — ein Wächter, der sein eigenes Messobjekt anfasst, taugt nichts.
  // Vierte Frage, eigenes Feld (08.10.): Läuft der Ereigniskanal für Ausführungen?
  const vorherFillSync = health.get('fillSync.zustand') as AktivitaetZustand | undefined;
  const fillSyncZustand = naechsterAktivitaetsZustand(
    vorherFillSync,
    bewerteFillSync({
      jetztMs: now.getTime(),
      at: health.get('fillSync.at') as string | undefined,
      fehler: health.get('fillSync.fehler') as number | undefined,
    }),
    now.toISOString(),
  );

  // Fünfte Frage (02.01.2027): Sind die Tagesläufe und der Puls gelaufen?
  const [staende, puls] = await Promise.all([db.doc('meta/laeufe').get(), db.doc('meta/pulse').get()]);
  const vorherLaeufe = health.get('laeufe') as AktivitaetZustand | undefined;
  const laeufe = naechsterAktivitaetsZustand(
    vorherLaeufe,
    bewerteLaeufe(staende.data() ?? {}, puls.get('at') as string | undefined, now.getTime()),
    now.toISOString(),
  );
  // Sechste Frage: Stimmen Buch und Broker überein? `seit` zählt die Dauer.
  const vorherAbgleich = health.get('abgleich') as (AktivitaetZustand & { gemeldet?: boolean }) | undefined;
  const abgleichRoh = naechsterAktivitaetsZustand(
    vorherAbgleich,
    bewerteAbgleich({
      fehlbestand: health.get('broker.fehlbestand') as number | undefined,
      shortOhneBuch: health.get('broker.shortOhneBuch') as number | undefined,
      fehler: health.get('broker.fehler') as number | undefined,
      // Zwei Stunden: auch der EINE Versuch eines Tageslaufs soll die Stunde bis zur Meldung überdauern.
      echtgeldWartet: now.getTime() - Date.parse(String(health.get('echtgeldWartet.at') ?? '')) < 120 * 60_000,
    }),
    now.toISOString(),
  );

  // Kurze Sperren sind Alltag (ein Fill, den der nächste Scan bucht) — gemeldet
  // wird einmal je Fall, sobald er eine Stunde alt ist.
  const seitMin = abgleichRoh.seit ? (now.getTime() - Date.parse(abgleichRoh.seit)) / 60_000 : 0;
  const schonGemeldet = abgleichRoh.aktiv && vorherAbgleich?.aktiv === true && vorherAbgleich.gemeldet === true;
  const meldenJetzt = abgleichRoh.aktiv && !schonGemeldet && seitMin >= ABGLEICH_SPERRE_MAX_MIN;
  const abgleich = { ...abgleichRoh, gemeldet: schonGemeldet || meldenJetzt };

  await db.doc('meta/health').set(
    { alarm, aktivitaet, nachrichten, laeufe, abgleich, fillSync: { zustand: fillSyncZustand } },
    { merge: true },
  );

  if (laeufe.aktiv && vorherLaeufe?.text !== laeufe.text) {
    logger.error(`LAUF FEHLT: ${laeufe.text}`);
  } else if (!laeufe.aktiv && vorherLaeufe?.aktiv === true) {
    logger.info(`LAUF FEHLT: Entwarnung — ${laeufe.text}`);
  }
  if (meldenJetzt) {
    logger.error(`ABGLEICH: seit über einer Stunde — ${abgleich.text}`);
  }

  if (fillSyncZustand.aktiv && vorherFillSync?.aktiv !== true) {
    logger.error(`FILLSYNC: ${fillSyncZustand.text}`);
  } else if (!fillSyncZustand.aktiv && vorherFillSync?.aktiv === true) {
    logger.info(`FILLSYNC: Entwarnung — ${fillSyncZustand.text}`);
  }

  if (nachrichten.aktiv && vorherNachrichten?.aktiv !== true) {
    logger.error(`NACHRICHTEN: ${nachrichten.text}`);
  } else if (!nachrichten.aktiv && vorherNachrichten?.aktiv === true) {
    logger.info(`NACHRICHTEN: Entwarnung — ${nachrichten.text}`);
  }

  /* Nur bei WECHSEL loggen und mit eigenem Präfix (Prüfbefund 05.10.): Der
   * bestehende Log-Alert hört auf „WACHHUND" und ist für den stehenden Scan
   * gedacht. Untätigkeit ist ein Tages-Befund, kein Notfall alle 10 Minuten. */
  const vorherAktiv = (health.get('aktivitaet') as AktivitaetZustand | undefined)?.aktiv === true;
  if (aktivitaet.aktiv && !vorherAktiv) {
    logger.error(`UNTAETIGKEIT: ${aktivitaet.text}`);
  } else if (!aktivitaet.aktiv && vorherAktiv) {
    logger.info(`UNTAETIGKEIT: Entwarnung — ${aktivitaet.text}`);
  }

  if (alarm.aktiv) {
    // error, nicht warn: Genau auf diese Zeile gehört der Log-Alert. Jeder
    // Tick wiederholt sie, solange der Zustand anhält — ein einmaliger
    // Eintrag um 03:12 Uhr weckt niemanden um 08:00.
    logger.error(`WACHHUND: ${alarm.text} (seit ${alarm.seit ?? '?'})`);
  } else if (vorher?.aktiv) {
    logger.info(`WACHHUND: Entwarnung — ${alarm.text} (Alarm lief seit ${vorher.seit ?? '?'})`);
  }

  return { urteil, alarm, aktivitaet, nachrichten };
}

/** Alle 10 Minuten; ohne Retry — der nächste Tick ist der Retry. */
export const wachhund = onSchedule(
  { schedule: '*/10 * * * *', timeZone: 'America/New_York', retryCount: 0, timeoutSeconds: 30 },
  async () => {
    await wachhundLauf();
  },
);

/** Manueller Trigger — NUR im Emulator (Abnahme-Verifikation). */
export const wachhundNow = onRequest(EMULATOR_TRIGGER_OPTS, async (_req, res) => {
  if (process.env.FUNCTIONS_EMULATOR !== 'true') {
    res.status(403).json({ error: 'wachhundNow ist nur im Emulator verfügbar' });
    return;
  }
  res.status(200).json(await wachhundLauf());
});
