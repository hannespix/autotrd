import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { neueMaskierung } from '../maskiere.mjs';

const A = 'AbCdEfGhIjKlMnOpQrStUvWxYz12';
const B = 'zYxWvUtSrQpOnMlKjIhGfEdCbA98';

describe('neueMaskierung — keine Nutzer-Kennung im öffentlichen Job-Log', () => {
  it('ersetzt uids stabil innerhalb einer Ausgabe', () => {
    const m = neueMaskierung();
    expect(m(`Abgleich ${A}: AGL Buch 2 / Broker 0`)).toBe('Abgleich K1: AGL Buch 2 / Broker 0');
    expect(m(`Puls-Exit ${B} LOW, ${A}`)).toBe('Puls-Exit K2 LOW, K1');
  });
  it('findet die uid auch in Order-Kennungen, Pfaden und JSON', () => {
    const m = neueMaskierung();
    for (const t of [`${A}-ETH-USD-buy-10`, `users/${A}/positions`, `{"uid":"${A}"}`, `_${A}_`]) {
      expect(m(t)).not.toContain(A);
    }
  });
  it('entfernt E-Mail-Adressen und lässt Diagnose-Inhalt stehen', () => {
    const m = neueMaskierung();
    expect(m('admin jemand@example.com')).toBe('admin <mail>');
    const order = 'Order d105f613-27e1-40ac-ab9a-57d550c16ed4 pending_cancel 13 von 15';
    expect(m(order)).toBe(order);
  });
  it('ist angeschlossen: jede ausgegebene Log-Zeile wird VOR dem Kürzen maskiert', () => {
    const q = readFileSync(join(import.meta.dirname, '..', 'fetch-scan-logs.mjs'), 'utf8');
    expect(q).toContain("console.log(maskiere(`${e.timestamp} ${e.severity ?? ''} ${payload}`).slice(0, 3000))");
    const admin = readFileSync(join(import.meta.dirname, '..', 'set-admin.mjs'), 'utf8');
    expect(admin).not.toMatch(/console\.log\([^)]*(email|uid)/);
  });
});
