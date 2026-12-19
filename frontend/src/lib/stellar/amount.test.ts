import { describe, expect, it } from 'vitest';
import {
  addAmounts,
  formatAmount,
  parseAmount,
  subtractAmounts,
} from './amount';

describe('amount parsing without floating point', () => {
  it('parses decimal strings exactly', () => {
    expect(parseAmount('0.1')).toBe(1000000n);
    expect(parseAmount('0.2')).toBe(2000000n);
    expect(parseAmount('1.2345678')).toBe(12345678n);
    expect(parseAmount('42')).toBe(420000000n);
  });

  it('rejects malformed and over-precise amounts', () => {
    expect(() => parseAmount('')).toThrow();
    expect(() => parseAmount('1.23456789')).toThrow();
    expect(() => parseAmount('1e-7')).toThrow();
    expect(() => parseAmount('abc')).toThrow();
  });

  it('adds 0.1 and 0.2 exactly', () => {
    expect(addAmounts('0.1', '0.2')).toBe('0.3');
    expect(addAmounts('0.1', '0.2')).not.toBe('0.30000000000000004');
  });

  it('subtracts without floating point drift', () => {
    expect(subtractAmounts('0.3', '0.1')).toBe('0.2');
    expect(subtractAmounts('1', '0.0000001')).toBe('0.9999999');
  });

  it('formats stroops as exact decimal strings', () => {
    expect(formatAmount(1000000n)).toBe('0.1');
    expect(formatAmount(3000000n)).toBe('0.3');
    expect(formatAmount(12345678n)).toBe('1.2345678');
    expect(formatAmount(420000000n)).toBe('42');
  });

  it('preserves exactness across property-style decimal cases', () => {
    const cases: Array<[string, string, string]> = [
      ['0.1', '0.2', '0.3'],
      ['0.01', '0.02', '0.03'],
      ['1.0000001', '0.0000001', '1.0000002'],
      ['9999999.9999999', '0.0000001', '10000000'],
    ];

    for (const [left, right, expected] of cases) {
      expect(addAmounts(left, right)).toBe(expected);
    }
  });
});
