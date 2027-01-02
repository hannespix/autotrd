/**
 * Fehlende Tagesläufe (02.01.2027): Der Herzschlag-Alarm sieht nur den Scan.
 * Ein Wächter, der am Wochenende oder bei der Zeitumstellung falsch meldet,
 * wird nach zwei Tagen ignoriert — deshalb echte Datumsgrenzen.
 */
import { describe, expect, it } from 'vitest';
import { LAUF_PLAENE, bewerteAbgleich, bewerteLaeufe, letzterTermin } from '../src/index.js';

const ms = (iso: string): number => Date.parse(iso);
const plan = (n: string) => LAUF_PLAENE.find((p) => p.name === n)!;
const iso = (n: string, jetzt: string): string => new Date(letzterTermin(plan(n), ms(jetzt))).toISOString();

describe('letzterTermin', () => {
  it('Winterzeit, Sommerzeit und beide Umstellungstage', () => {
    expect(iso('umkehrMorgen', '2027-01-05T16:00:00Z')).toBe('2027-01-05T14:35:00.000Z');
    expect(iso('umkehrMorgen', '2027-07-06T16:00:00Z')).toBe('2027-07-06T13:35:00.000Z');
    expect(iso('momentumRun', '2027-03-14T23:00:00Z')).toBe('2027-03-14T22:00:00.000Z'); // Umstellung auf EDT
    expect(iso('momentumRun', '2027-11-08T00:00:00Z')).toBe('2027-11-07T23:00:00.000Z'); // Umstellung auf EST
  });
  it('vor dem Termin und in der Karenz gilt der vorige', () => {
    expect(iso('umkehrMorgen', '2027-01-05T14:50:00Z')).toBe('2027-01-04T14:35:00.000Z');
    expect(iso('umkehrMorgen', '2027-01-05T15:05:00Z')).toBe('2027-01-05T14:35:00.000Z');
  });
  it('Wochenende: werktags zählt Freitag, täglich den Tag selbst', () => {
    expect(iso('umkehrAbend', '2027-01-10T20:00:00Z')).toBe('2027-01-08T21:45:00.000Z');
    expect(iso('snapshotEquity', '2027-01-10T23:30:00Z')).toBe('2027-01-10T22:15:00.000Z');
  });
  it('spätabends New York ist schon morgen in UTC', () => {
    expect(iso('momentumRun', '2027-01-06T03:00:00Z')).toBe('2027-01-05T23:00:00.000Z');
    expect(iso('umkehrKrypto', '2027-01-06T03:00:00Z')).toBe('2027-01-05T14:10:00.000Z');
  });
});

describe('bewerteLaeufe', () => {
  const jetzt = ms('2027-01-05T23:45:00Z');
  const alle = Object.fromEntries(LAUF_PLAENE.map((p) => [p.name, new Date(letzterTermin(p, jetzt) + 90_000).toISOString()]));
  const puls = '2027-01-05T23:41:00Z';
  it('alles gelaufen → still, das ganze Wochenende lang', () => {
    expect(bewerteLaeufe(alle, puls, jetzt).ok).toBe(true);
    for (let h = 0; h < 72; h++) {
      const t = ms('2027-01-08T23:45:00Z') + h * 3_600_000;
      const st = Object.fromEntries(LAUF_PLAENE.map((p) => [p.name, new Date(letzterTermin(p, t, 0) + 60_000).toISOString()]));
      expect(bewerteLaeufe(st, new Date(t).toISOString(), t).text).toBe('Alle geplanten Läufe sind gelaufen.');
    }
  });
  it('nennt den fehlenden Lauf', () => {
    const u = bewerteLaeufe({ ...alle, umkehrMorgen: '2027-01-04T14:36:00Z' }, puls, jetzt);
    expect(u.ok).toBe(false);
    expect(u.text).toContain('Umkehr-Morgenlauf');
    expect(u.text).not.toContain('Abendlauf');
  });
  it('ein stehender Puls fällt nach einer Viertelstunde auf, ein unlesbarer Stempel auch', () => {
    expect(bewerteLaeufe(alle, '2027-01-05T23:25:00Z', jetzt).text).toContain('Minuten-Puls (Notbremsen) seit 20 min');
    expect(bewerteLaeufe(alle, 'kaputt', jetzt).ok).toBe(false);
  });
  it('noch nie gestempelt: während der Umstellung kein Urteil, danach ist genau das der Befund', () => {
    expect(bewerteLaeufe({}, undefined, jetzt).ok).toBe(true);
    const u = bewerteLaeufe({}, undefined, ms('2027-01-06T20:00:00Z'));
    expect(u.ok).toBe(false);
    expect(u.text).toContain('Kryptolauf');
  });
  it('Krypto: ein früher Erfolg genügt, auch wenn der letzte Versuch ausfällt', () => {
    const t = ms('2027-01-05T20:00:00Z');
    const st = Object.fromEntries(LAUF_PLAENE.map((p) => [p.name, new Date(letzterTermin(p, t) + 60_000).toISOString()]));
    expect(bewerteLaeufe({ ...st, umkehrKrypto: '2027-01-05T04:11:00Z' }, undefined, t).ok).toBe(true);
    expect(bewerteLaeufe({ ...st, umkehrKrypto: '2027-01-04T14:11:00Z' }, undefined, t).text).toContain('Kryptolauf');
  });
});

describe('bewerteAbgleich', () => {
  it('Fehlbestand und unbekannter Leerverkauf werden gemeldet, sonst Ruhe', () => {
    expect(bewerteAbgleich({ fehlbestand: 0, shortOhneBuch: 0 }).ok).toBe(true);
    expect(bewerteAbgleich({}).ok).toBe(true);
    expect(bewerteAbgleich({ fehlbestand: 1 }).ok).toBe(false);
    expect(bewerteAbgleich({ shortOhneBuch: 1 }).text).toContain('Leerverkauf');
    expect(bewerteAbgleich({ echtgeldWartet: true }).text).toContain('echtem Geld');
    expect(bewerteAbgleich({ fehler: 1 }).text).toContain('nicht erreichbar');
  });
});
