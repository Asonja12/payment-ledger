import { describe, expect, it } from 'vitest';

import {
  CurrencyMismatchError,
  InvalidMoneyError,
  Money,
  toBigInt,
} from './money';

describe('Money', () => {
  describe('construction', () => {
    it('holds whole minor units', () => {
      expect(Money.of(150_075, 'NGN').toDb()).toBe('150075');
      expect(Money.zero('NGN').isZero()).toBe(true);
    });

    it('refuses fractional minor units', () => {
      expect(() => Money.of(10.5, 'NGN')).toThrow(InvalidMoneyError);
    });

    it('refuses a number that has already lost precision', () => {
      expect(() => Money.of(Number.MAX_SAFE_INTEGER + 2, 'NGN')).toThrow(
        InvalidMoneyError,
      );
    });

    it('accepts a bigint beyond the safe integer range', () => {
      const huge = Money.of(9_007_199_254_740_993n, 'NGN');
      expect(huge.toDb()).toBe('9007199254740993');
      // ...but refuses to render it as a JavaScript number rather than rounding.
      expect(() => huge.toNumber()).toThrow(InvalidMoneyError);
    });

    it('normalises and validates the currency code', () => {
      expect(Money.of(100, 'ngn').currency).toBe('NGN');
      expect(() => Money.of(100, 'NAIRA')).toThrow(InvalidMoneyError);
      expect(() => Money.of(100, '')).toThrow(InvalidMoneyError);
    });
  });

  describe('reading amounts from the database', () => {
    it('parses the string Postgres returns for BIGINT', () => {
      expect(Money.fromDb('150075', 'NGN').toDb()).toBe('150075');
    });

    it('rejects a value that arrived as an unsafe number', () => {
      // This is the signature of a misconfigured int8 type parser, and it must
      // be loud rather than silently wrong.
      expect(() => toBigInt(Number.MAX_SAFE_INTEGER + 2)).toThrow(
        InvalidMoneyError,
      );
    });

    it('rejects non-integer input', () => {
      expect(() => toBigInt('12.5')).toThrow(InvalidMoneyError);
      expect(() => toBigInt(null)).toThrow(InvalidMoneyError);
    });
  });

  describe('decimal parsing', () => {
    it('converts major units to minor units', () => {
      expect(Money.fromMajorString('1500.75', 'NGN').toDb()).toBe('150075');
      expect(Money.fromMajorString('1500', 'NGN').toDb()).toBe('150000');
      expect(Money.fromMajorString('0.05', 'NGN').toDb()).toBe('5');
    });

    it('refuses more precision than the currency has, instead of rounding', () => {
      expect(() => Money.fromMajorString('10.555', 'NGN')).toThrow(
        InvalidMoneyError,
      );
    });

    it('handles zero-decimal currencies', () => {
      expect(Money.fromMajorString('1500', 'JPY').toDb()).toBe('1500');
      expect(Money.of(1500, 'JPY').toMajorString()).toBe('1500');
    });

    it('rejects malformed input', () => {
      expect(() => Money.fromMajorString('abc', 'NGN')).toThrow(InvalidMoneyError);
      expect(() => Money.fromMajorString('', 'NGN')).toThrow(InvalidMoneyError);
    });
  });

  describe('arithmetic', () => {
    it('adds and subtracts', () => {
      const a = Money.of(100_000, 'NGN');
      const b = Money.of(25_000, 'NGN');

      expect(a.plus(b).toDb()).toBe('125000');
      expect(a.minus(b).toDb()).toBe('75000');
    });

    it('refuses to mix currencies', () => {
      expect(() => Money.of(100, 'NGN').plus(Money.of(100, 'USD'))).toThrow(
        CurrencyMismatchError,
      );
    });

    it('computes basis-point fees with half-up rounding', () => {
      // 1.5% of ₦1,000.00 = ₦15.00 exactly.
      expect(Money.of(100_000, 'NGN').percentageBps(150).toDb()).toBe('1500');

      // 1.5% of 333 kobo = 4.995 kobo -> 5 kobo.
      expect(Money.of(333, 'NGN').percentageBps(150).toDb()).toBe('5');

      // Exactly .5 rounds up.
      expect(Money.of(100, 'NGN').percentageBps(50).toDb()).toBe('1');

      // A zero rate always yields zero, never a rounding artefact.
      expect(Money.of(999_999, 'NGN').percentageBps(0).isZero()).toBe(true);
    });

    it('rounds negative amounts away from zero, symmetrically', () => {
      expect(Money.of(-100, 'NGN').percentageBps(50).toDb()).toBe('-1');
    });

    it('rejects a negative fee rate', () => {
      expect(() => Money.of(100, 'NGN').percentageBps(-10)).toThrow(
        InvalidMoneyError,
      );
    });
  });

  describe('comparison', () => {
    it('compares within a currency', () => {
      const a = Money.of(100, 'NGN');
      const b = Money.of(200, 'NGN');

      expect(b.greaterThan(a)).toBe(true);
      expect(a.lessThan(b)).toBe(true);
      expect(a.greaterThanOrEqual(Money.of(100, 'NGN'))).toBe(true);
      expect(a.equals(Money.of(100, 'NGN'))).toBe(true);
    });

    it('treats different currencies as unequal rather than throwing', () => {
      expect(Money.of(100, 'NGN').equals(Money.of(100, 'USD'))).toBe(false);
    });
  });

  describe('formatting', () => {
    it('renders major units with thousands separators', () => {
      expect(Money.of(150_075, 'NGN').format()).toBe('₦1,500.75');
      expect(Money.of(100_000_000, 'NGN').format()).toBe('₦1,000,000.00');
      expect(Money.of(-150_075, 'NGN').format()).toBe('-₦1,500.75');
      expect(Money.of(5, 'NGN').format()).toBe('₦0.05');
    });

    it('falls back to the code for currencies without a symbol', () => {
      expect(Money.of(100_000, 'XOF').format()).toBe('XOF 100,000');
    });

    it('serialises to the API shape', () => {
      expect(Money.of(150_075, 'NGN').toJSON()).toEqual({
        amount: 150_075,
        currency: 'NGN',
        formatted: '₦1,500.75',
      });
    });
  });

  describe('round-tripping', () => {
    it('survives major -> minor -> major without drift', () => {
      for (const value of ['0.01', '1.99', '1234.56', '999999.99']) {
        expect(Money.fromMajorString(value, 'NGN').toMajorString()).toBe(value);
      }
    });

    it('does not accumulate error over repeated fee arithmetic', () => {
      // The classic float failure: 0.1 + 0.2 !== 0.3. With integers it simply
      // cannot happen.
      let total = Money.zero('NGN');
      for (let i = 0; i < 1_000; i += 1) {
        total = total.plus(Money.of(1, 'NGN'));
      }
      expect(total.toDb()).toBe('1000');
    });
  });
});
