import { describe, expect, it } from 'vitest';
import { matchesWords } from './format';

describe('product search', () => {
  it('finds a product by any of its words, in any order and case', () => {
    expect(matchesWords('samsung a56', 'Samsung cover A56')).toBe(true);
    expect(matchesWords('A56', 'Samsung cover A56')).toBe(true);
    expect(matchesWords('a56 SAMSUNG', 'Samsung cover A56')).toBe(true);
    expect(matchesWords('  ', 'Samsung cover A56')).toBe(true);
    expect(matchesWords('samsung a57', 'Samsung cover A56')).toBe(false);
    expect(matchesWords('cover a15', 'Samsung', 'cover A15', 'SAMA15')).toBe(true);
  });
});
