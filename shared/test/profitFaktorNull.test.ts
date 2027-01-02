/**
 * Ein Trade mit genau 0 $ ist weder Gewinn noch Verlust (02.01.2027).
 * `n − wins` zählte ihn als Verlierer und drückte den öffentlichen
 * Profit-Faktor: 1 × +100, 1 × −50, 2 × 0 ergab 0,67 statt 2.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tradeStats } from '../src/index.js';

describe('Trades mit 0 $', () => {
  const s = tradeStats([100, -50, 0, 0].map((pnl) => ({ pnl }) as never));
  it('zählen nicht als Verlust', () => {
    expect(s).toMatchObject({ n: 4, wins: 1, losses: 1, profitFactor: 2, avgLoss: -50 });
  });
  it('die Zusammenfassung über Konten rechnet mit den echten Verlierern', () => {
    const q = readFileSync(join(import.meta.dirname, '..', 'src', 'tradingHealth.ts'), 'utf8');
    expect(q).toContain('Math.abs(l) * (c.stats.losses ?? n - c.stats.wins)');
  });
});
