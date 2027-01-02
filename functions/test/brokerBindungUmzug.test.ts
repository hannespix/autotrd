/**
 * Umzug der Depot-Bindungen von `meta/**` (öffentlich lesbar) nach
 * `admin/**` (Prüfbefund 02.01.2027). Zwei Dinge dürfen dabei nie passieren:
 * Eine Bindung geht verloren (dann wäre ein belegtes Depot frei), oder das
 * alte Dokument bleibt liegen.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, fehler } = vi.hoisted(() => ({
  db: new Map<string, Record<string, unknown>>(),
  fehler: { tx: false },
}));
vi.mock('firebase-functions/v2', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock('firebase-admin/firestore', () => {
  const snap = (p: string) => ({ exists: db.has(p), get: (f: string) => db.get(p)?.[f], data: () => db.get(p) });
  const ref = (p: string) => ({ p, get: async () => snap(p), set: async (d: Record<string, unknown>) => void db.set(p, d) });
  return {
    getFirestore: () => ({
      doc: ref,
      runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        // Nur die NÄCHSTE Transaktion scheitert (der Umzug) — das Binden selbst ginge.
        if (fehler.tx) { fehler.tx = false; throw new Error('unavailable'); }
        return fn({
          get: async (r: { p: string }) => snap(r.p),
          set: (r: { p: string }, d: Record<string, unknown>, o?: { merge?: boolean }) => {
            const alt = db.get(r.p) ?? {};
            db.set(r.p, o?.merge
              ? { ...alt, ...d, depots: { ...(alt['depots'] as object), ...(d['depots'] as object) } }
              : d);
          },
          delete: (r: { p: string }) => void db.delete(r.p),
        });
      },
    }),
  };
});

import { bindeDepot, fingerabdruck, leseBindungen, loeseDepot, vergissUmzug } from '../src/core/brokerBindung.js';

const ALT = 'meta/brokerBindungen';
const NEU = 'admin/brokerBindungen';
const fp = fingerabdruck('konto-1', 'paper');
const eintrag = (uid: string) => ({ uid, at: '2026-12-01T00:00:00.000Z', mode: 'paper' });

beforeEach(() => {
  db.clear();
  fehler.tx = false;
  vergissUmzug();
});

describe('Umzug der Depot-Bindungen', () => {
  it('überträgt alles und löscht das öffentliche Dokument', async () => {
    db.set(ALT, { depots: { [fp]: eintrag('a') } });
    expect(await leseBindungen()).toEqual({ [fp]: eintrag('a') });
    expect(db.has(ALT)).toBe(false);
    expect(db.get(NEU)?.['depots']).toEqual({ [fp]: eintrag('a') });
  });

  it('ein belegtes Depot bleibt auch beim allerersten Zugriff belegt', async () => {
    db.set(ALT, { depots: { [fp]: eintrag('a') } });
    const r = await bindeDepot('konto-1', 'paper', 'b');
    expect(r.ok).toBe(false);
    expect((db.get(NEU)?.['depots'] as Record<string, { uid: string }>)[fp]!.uid).toBe('a');
  });

  it('scheitert der Umzug, wird NICHT am alten Eintrag vorbei gebunden', async () => {
    db.set(ALT, { depots: { [fp]: eintrag('a') } });
    fehler.tx = true;
    await expect(bindeDepot('konto-1', 'paper', 'b')).rejects.toThrow();
    expect(db.has(NEU)).toBe(false);
  });

  it('der Eintrag am neuen Ort gewinnt; Lösen funktioniert nach dem Umzug', async () => {
    db.set(ALT, { depots: { [fp]: eintrag('alt') } });
    db.set(NEU, { depots: { [fp]: eintrag('neu') } });
    expect((await leseBindungen())[fp]!.uid).toBe('neu');
    await loeseDepot('konto-1', 'paper', 'neu');
    expect(await leseBindungen()).toEqual({});
  });
});
