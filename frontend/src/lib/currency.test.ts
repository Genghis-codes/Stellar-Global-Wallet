import { describe, expect, it } from 'vitest';
import {
  formatAmount,
  parseAmount,
  addAmounts,
  subtractAmounts,
  compareAmounts,
} from './currency';

describe('currency amount math (no floating point)', () => {
  it('parses decimal strings exactly', () => {
    expect(parseAmount('0.1')).toBe(10000000n);
    expect(parseAmount('0.2')).toBe(20000000n);
    expect(parseAmount('1')).toBe(100000000n);
    expect(parseAmount('123.4567890')).toBe(12345678900n);
  });

  it('rejects malformed amounts', () => {
    expect(() => parseAmount('')).toThrow();
    expect(() => parseAmount('abc')).toThrow();
    expect(() => parseAmount('1.2.3')).toThrow();
    expect(() => parseAmount('-1')).toThrow();
  });

  it('adds 0.1 + 0.2 exactly', () => {
    const sum = addAmounts('0.1', '0.2');
    expect(sum).toBe('0.3');
    expect(formatAmount(parseAmount('0.1') + parseAmount('0.2'))).toBe('0.3');
  });

  it('subtracts without float drift', () => {
    expect(subtractAmounts('0.3', '0.1')).toBe('0.2');
    expect(subtractAmounts('1', '0.9999999')).toBe('0.0000001');
  });

  it('compares amounts by value, not lexicographically', () => {
    expect(compareAmounts('0.1', '0.2')).toBeLessThan(0);
    expect(compareAmounts('10', '9.9999999')).toBeGreaterThan(0);
    expect(compareAmounts('1.0', '1')).toBe(0);
  });

  it('formats trailing zeros consistently', () => {
    expect(formatAmount(10000000n)).toBe('0.1');
    expect(formatAmount(100000000n)).toBe('1');
    expect(formatAmount(0n)).toBe('0');
  });

  it('property: parse(format(x)) round-trips for random stroops', () => {
    for (let i = 0; i < 200; i++) {
      const stroops = BigInt(Math.floor(Math.random() * 1e12));
      const formatted = formatAmount(stroops);
      expect(parseAmount(formatted)).toBe(stroops);
    }
  });

  it('property: addition is associative and commutative', () => {
    for (let i = 0; i < 100; i++) {
      const a = (Math.floor(Math.random() * 1e6) / 1e7).toFixed(7);
      const b = (Math.floor(Math.random() * 1e6) / 1e7).toFixed(7);
      const c = (Math.floor(Math.random() * 1e6) / 1e7).toFixed(7);
      expect(addAmounts(a, b)).toBe(addAmounts(b, a));
      expect(addAmounts(addAmounts(a, b), c)).toBe(addAmounts(a, addAmounts(b, c)));
    }
  });
});
