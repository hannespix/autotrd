import { describe, expect, it } from 'vitest';
import { handMenge, handkaufKosten, handkaufMax, kontoWert, pruefeHandkauf } from '../src/handkauf.js';

describe('handMenge', () => {
  it('Krypto in Bruchteilen, Aktien ganz, immer abgerundet, Komma erlaubt', () => {
    expect(handMenge('BTC-USD', '0,01')).toBe(0.01);
    expect(handMenge('BTC-USD', 0.0213)).toBe(0.0213);
    expect(handMenge('ETH-USD', '1.23456789')).toBe(1.234567);
    expect(handMenge('AAPL', '2,7')).toBe(2);
  });
  it('Unbrauchbares wird 0 — nie still zu einem ganzen Stück', () => {
    for (const x of ['', 'abc', '0', '-3', null, undefined, Number.NaN]) expect(handMenge('BTC-USD', x)).toBe(0);
    expect(handMenge('AAPL', '0.4')).toBe(0);
  });
});

describe('pruefeHandkauf', () => {
  const konto = { bargeld: 79_139, wert: 100_000 };
  it('der Kauf vom 02.01. (10 ETH) passt', () => {
    expect(pruefeHandkauf('ETH-USD', 10, 1528.63, konto)).toBeNull();
  });
  it('200 Stück zu 180 $ bei 10.000 $ Bargeld nicht mehr', () => {
    expect(pruefeHandkauf('AAPL', 200, 180, { bargeld: 10_000, wert: 25_000 })).toBe('guthaben');
  });
  it('höchstens ein Viertel des Kontos in einem Wert — der Bestand zählt mit', () => {
    expect(pruefeHandkauf('AAPL', 100, 249, konto)).toBeNull();
    expect(pruefeHandkauf('AAPL', 100, 260, konto)).toBe('groesse');
    expect(pruefeHandkauf('AAPL', 50, 249, { ...konto, bestandWert: 15_000 })).toBe('groesse');
  });
  it('Mindestwert bei Krypto, Bruchteile nur dort', () => {
    expect(pruefeHandkauf('BTC-USD', 0.0001, 88_000, konto)).toBe('zu_klein');
    expect(pruefeHandkauf('BTC-USD', 0.01, 88_000, konto)).toBeNull();
    expect(pruefeHandkauf('AAPL', 1.5, 200, konto)).toBe('menge');
    expect(pruefeHandkauf('BTC-USD', 0.0000001, 88_000, konto)).toBe('menge');
  });
  it('„Max" besteht immer die eigene Prüfung', () => {
    for (const [s, k] of [['BTC-USD', 88_412.5], ['DOGE-USD', 0.1184], ['AAPL', 271.3], ['ETH-USD', 1528.63]] as const) {
      for (const c of [konto, { bargeld: 702, wert: 9_592 }, { ...konto, bestandWert: 20_000 }]) {
        const m = handkaufMax(s, k, c);
        if (m > 0) expect(pruefeHandkauf(s, m, k, c), `${s} ${m}`).toBeNull();
      }
    }
    expect(handkaufMax('AAPL', 271.3, { bargeld: -5, wert: 100 })).toBe(0);
  });
  it('rechnet im schlechtesten Fall: Krypto mit Puffer und 0,25 %', () => {
    expect(handkaufKosten('ETH-USD', 10, 1528.63)).toBeCloseTo(15_401.14, 1);
    expect(kontoWert(1000, [{ symbol: 'AAPL', qty: 5, avgEntry: 100, openedAt: '' }], new Map([['AAPL', 120]]))).toBe(1600);
  });
});
