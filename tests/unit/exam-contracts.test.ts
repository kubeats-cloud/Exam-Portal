import { describe, expect, it } from 'vitest';
import { UpsertAccommodationInput } from '@/lib/contracts';

const accepts = (timeMultiplier: number) =>
  UpsertAccommodationInput.safeParse({
    userId: '6f1b2a4e-9d0c-4b7a-8f3e-1a2b3c4d5e6f',
    timeMultiplier,
  }).success;

describe('the extra-time multiplier', () => {
  it('takes every two-decimal value, whatever binary floating point makes of it', () => {
    for (let hundredths = 100; hundredths <= 300; hundredths += 1) {
      expect(accepts(hundredths / 100), String(hundredths / 100)).toBe(true);
    }
  });

  it('refuses a third decimal place and anything outside 1 to 3', () => {
    for (const value of [1.234, 1.001, 0.99, 3.01]) expect(accepts(value), String(value)).toBe(false);
  });
});
