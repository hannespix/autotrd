/**
 * Messung: Hält der Broker, was ein Ausstieg verkaufen will? (07.12.)
 *
 * Befund: Beim Broker standen vier Positionen, die das Buch nicht führt
 * (PFE −1 als Short, SNDK +14, BOTZ +2, TXG −48). Die Forensik fand Wege,
 * auf denen das Buch mehr führt als der Broker — und einen Exit, der die
 * BUCH-Menge verkauft statt zu prüfen, was beim Broker liegt. Bevor am
 * Ausstieg etwas verändert wird (Exits werden nie verhindert), wird er
 * gemessen. Gepinnt wird: die Messung ändert nichts am Ausstieg.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { exitDeckung } from '../src/core/broker.js';

const lies = (...teile: string[]): string => readFileSync(join(import.meta.dirname, '..', 'src', ...teile), 'utf8');

describe('exitDeckung', () => {
  it('Bestand deckt die Buchmenge → ok (0,5 % Luft für den Krypto-Gebührenabzug)', () => {
    expect(exitDeckung(6, 'long', { qty: 6, seite: 'long' })).toBe('ok');
    expect(exitDeckung(6, 'long', { qty: 9, seite: 'long' })).toBe('ok'); // Fremdbestand dazu: gedeckt
    expect(exitDeckung(1, 'long', { qty: 0.9975, seite: 'long' })).toBe('ok');
  });

  it('Broker hält weniger als das Buch → weniger (der PFE-Fall: Buch 7 / Broker 6)', () => {
    expect(exitDeckung(7, 'long', { qty: 6, seite: 'long' })).toBe('weniger');
    expect(exitDeckung(1, 'long', { qty: 0.99, seite: 'long' })).toBe('weniger');
  });

  it('Broker hält nichts → keiner (ein Verkauf würde einen Short eröffnen)', () => {
    expect(exitDeckung(1, 'long', null)).toBe('keiner');
    expect(exitDeckung(1, 'long', { qty: 0, seite: 'long' })).toBe('keiner');
  });

  it('Broker führt die andere Richtung → gegenseite', () => {
    expect(exitDeckung(1, 'long', { qty: 1, seite: 'short' })).toBe('gegenseite');
    expect(exitDeckung(5, 'short', { qty: 5, seite: 'long' })).toBe('gegenseite');
  });

  it('Short-Position im Buch, Short beim Broker → ok', () => {
    expect(exitDeckung(5, 'short', { qty: 5, seite: 'short' })).toBe('ok');
  });
});

describe('Quelltext-Wächter: reine Messung, kein Tor', () => {
  const broker = lies('core', 'broker.ts');

  it('executeTrade vergleicht vor dem Senden — nur schließend, nur Broker-Positionen — und loggt', () => {
    const f = broker.slice(broker.indexOf('export async function executeTrade'));
    const messung = f.indexOf('if (schliesst && position?.broker === true) {');
    expect(messung).toBeGreaterThan(0);
    expect(messung).toBeLessThan(f.indexOf('const routing = await routeOrder(verbindung, {'));
    const block = f.slice(messung, f.indexOf('const routing = await routeOrder(verbindung, {'));
    expect(block).toContain('EXIT OHNE DECKUNG');
    expect(block).toContain('const befund = exitDeckung(position.qty, buchSeite, bestand);');
  });

  it('auf Papier ändert die Messung nichts; mit echtem Geld geht höchstens die gedeckte Menge raus', () => {
    const f = broker.slice(broker.indexOf('export async function executeTrade'));
    const von = f.indexOf('if (schliesst && position?.broker === true) {');
    // Danach kommt der Nachkauf-Zweig (nur eröffnend) — er gehört nicht zur Messung.
    const bis = f.indexOf('if (Number.isNaN(gedeckt)) {');
    expect(bis).toBeGreaterThan(von);
    const block = f.slice(von, bis);
    expect(block).not.toMatch(/\breturn\b/);
    expect(block).not.toContain('qty =');
    expect(block).not.toContain('throw');
    // ein Lesefehler wird verschluckt
    expect(block).toContain('} catch {');
    // Der Riegel hängt an `gedeckt`, und das setzt NUR der Echtgeld-Modus.
    expect(block).toContain("if (verbindung.mode === 'live') gedeckt = befund === 'weniger' ? bestand!.qty : 0;");
    expect(f.match(/gedeckt = /g)?.length).toBe(2);
    expect(block).toContain("if (verbindung.mode === 'live') gedeckt = Number.NaN;");
  });

  it('fillSync meldet einen nicht buchbaren Rest einer schließenden Order statt ihn zu verschlucken', () => {
    const sync = lies('scheduled', 'fillSync.ts');
    expect(sync).toContain('if (schliesst && fehlt > 1e-9) {');
    expect(sync).toContain('nicht buchbar (fill_schon_gebucht)');
    // das Verhalten (Cursor weiter, continue) bleibt
    const i = sync.indexOf("if (r.reason === 'fill_schon_gebucht') {");
    expect(sync.slice(i, i + 900)).toContain('continue;');
  });

  it('routeOrder gibt auf einer Order, die noch kein Endzustand ist, KEINE Rest-Zusicherung (Fix 25.12. der Messung vom 07.12.)', () => {
    const routing = lies('core', 'orderRouting.ts');
    expect(routing).toContain('if (!ORDER_ENDZUSTAENDE.has(stand.status)) {');
    expect(routing).toContain('KEINE Rest-Zusicherung (ganze Position wird geschlossen)');
    // die alte Messung („Buch rechnet mit totem Rest") ist ersetzt, nicht ergänzt
    expect(routing).not.toContain('Buch rechnet mit totem Rest');
  });
});
