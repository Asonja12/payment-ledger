/**
 * Money.
 *
 * Three rules, all of them enforced by this type rather than by convention:
 *
 *   1. Amounts are integers in the currency's minor unit — kobo for NGN, cents
 *      for USD. There is no `0.1 + 0.2` in a ledger.
 *   2. They are held as `bigint`, matching the BIGINT columns they come from.
 *      Postgres hands int8 back as a string precisely so it does not get
 *      rounded through a JavaScript number on the way in.
 *   3. Currency travels with the amount, and mixing currencies throws. Adding
 *      NGN to USD is a bug, not a conversion.
 */

export class CurrencyMismatchError extends Error {
  constructor(left: string, right: string) {
    super(`Cannot combine ${left} and ${right}: convert explicitly via an FX entry`);
    this.name = 'CurrencyMismatchError';
  }
}

export class InvalidMoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMoneyError';
  }
}

/** Minor units per major unit, by ISO 4217 exponent. */
const CURRENCY_EXPONENT: Readonly<Record<string, number>> = {
  NGN: 2,
  USD: 2,
  EUR: 2,
  GBP: 2,
  GHS: 2,
  KES: 2,
  ZAR: 2,
  // Zero-decimal currencies, listed so the formatter never invents a fraction.
  JPY: 0,
  XOF: 0,
  XAF: 0,
};

const CURRENCY_SYMBOL: Readonly<Record<string, string>> = {
  NGN: '₦',
  USD: '$',
  EUR: '€',
  GBP: '£',
  GHS: '₵',
  KES: 'KSh',
  ZAR: 'R',
  JPY: '¥',
};

const CURRENCY_PATTERN = /^[A-Z]{3}$/;

export class Money {
  private constructor(
    readonly amount: bigint,
    readonly currency: string,
  ) {}

  // -- construction ---------------------------------------------------------

  /** From a whole number of minor units. */
  static of(minorUnits: bigint | number, currency: string): Money {
    const normalisedCurrency = Money.assertCurrency(currency);

    if (typeof minorUnits === 'number') {
      if (!Number.isInteger(minorUnits)) {
        throw new InvalidMoneyError(
          `Amount must be a whole number of minor units, received ${minorUnits}`,
        );
      }
      if (!Number.isSafeInteger(minorUnits)) {
        throw new InvalidMoneyError(
          `Amount ${minorUnits} exceeds the safe integer range; pass a bigint`,
        );
      }
    }

    return new Money(BigInt(minorUnits), normalisedCurrency);
  }

  static zero(currency: string): Money {
    return new Money(0n, Money.assertCurrency(currency));
  }

  /**
   * From a database column. Postgres BIGINT arrives as a string; PGlite is
   * configured to match. Numbers are accepted for convenience but rejected if
   * they have already lost precision.
   */
  static fromDb(value: unknown, currency: string): Money {
    return new Money(toBigInt(value), Money.assertCurrency(currency));
  }

  /**
   * From a decimal string in *major* units, e.g. "1500.75" -> 150075 kobo.
   * Used only at the edges — parsing operator input or a provider payload that
   * quotes decimals. Rejects excess precision rather than rounding it away.
   */
  static fromMajorString(value: string, currency: string): Money {
    const normalisedCurrency = Money.assertCurrency(currency);
    const trimmed = value.trim();

    const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
    if (!match) {
      throw new InvalidMoneyError(`"${value}" is not a valid decimal amount`);
    }

    const [, sign, whole, fraction = ''] = match;
    const exponent = Money.exponentOf(normalisedCurrency);

    if (fraction.length > exponent) {
      throw new InvalidMoneyError(
        `${normalisedCurrency} supports ${exponent} decimal place(s); "${value}" has ${fraction.length}`,
      );
    }

    const padded = fraction.padEnd(exponent, '0');
    const minor = BigInt(`${whole}${padded}`) * (sign === '-' ? -1n : 1n);
    return new Money(minor, normalisedCurrency);
  }

  // -- arithmetic -----------------------------------------------------------

  plus(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.amount + other.amount, this.currency);
  }

  minus(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.amount - other.amount, this.currency);
  }

  negated(): Money {
    return new Money(-this.amount, this.currency);
  }

  abs(): Money {
    return new Money(this.amount < 0n ? -this.amount : this.amount, this.currency);
  }

  /**
   * Percentage in basis points (100 bps = 1%), rounded half-up.
   *
   * Rounding is explicit and total: a fee calculation must always resolve to a
   * whole number of minor units, because the ledger cannot post a fraction.
   */
  percentageBps(basisPoints: number): Money {
    if (!Number.isInteger(basisPoints) || basisPoints < 0) {
      throw new InvalidMoneyError(
        `Basis points must be a non-negative integer, received ${basisPoints}`,
      );
    }

    const numerator = this.amount * BigInt(basisPoints);
    const denominator = 10_000n;
    const quotient = numerator / denominator;
    const remainder = numerator % denominator;

    // Half-up on the absolute remainder, then restore the sign.
    const roundsUp = (remainder < 0n ? -remainder : remainder) * 2n >= denominator;
    if (!roundsUp) return new Money(quotient, this.currency);

    return new Money(quotient + (this.amount < 0n ? -1n : 1n), this.currency);
  }

  // -- comparison -----------------------------------------------------------

  isZero(): boolean {
    return this.amount === 0n;
  }

  isPositive(): boolean {
    return this.amount > 0n;
  }

  isNegative(): boolean {
    return this.amount < 0n;
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.amount === other.amount;
  }

  greaterThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.amount > other.amount;
  }

  greaterThanOrEqual(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.amount >= other.amount;
  }

  lessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.amount < other.amount;
  }

  // -- output ---------------------------------------------------------------

  /** The raw minor-unit value, as a string. This is what goes into SQL. */
  toDb(): string {
    return this.amount.toString();
  }

  /**
   * Minor units as a JavaScript number, for JSON responses.
   *
   * Throws rather than silently rounding if the value is somehow beyond 2^53 —
   * which for NGN would be roughly 90 trillion naira, i.e. a bug worth hearing
   * about rather than a number worth rendering.
   */
  toNumber(): number {
    if (
      this.amount > BigInt(Number.MAX_SAFE_INTEGER) ||
      this.amount < BigInt(Number.MIN_SAFE_INTEGER)
    ) {
      throw new InvalidMoneyError(
        `${this.amount} cannot be represented exactly as a JavaScript number`,
      );
    }
    return Number(this.amount);
  }

  /** Decimal string in major units, e.g. 150075 kobo -> "1500.75". */
  toMajorString(): string {
    const exponent = Money.exponentOf(this.currency);
    if (exponent === 0) return this.amount.toString();

    const negative = this.amount < 0n;
    const digits = (negative ? -this.amount : this.amount).toString().padStart(exponent + 1, '0');
    const whole = digits.slice(0, -exponent);
    const fraction = digits.slice(-exponent);

    return `${negative ? '-' : ''}${whole}.${fraction}`;
  }

  /** Human-readable, e.g. "₦1,500.75". For logs and API `formatted` fields. */
  format(): string {
    const negative = this.amount < 0n;
    const [whole, fraction] = this.abs().toMajorString().split('.');
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const symbol = CURRENCY_SYMBOL[this.currency] ?? `${this.currency} `;

    return `${negative ? '-' : ''}${symbol}${grouped}${fraction ? `.${fraction}` : ''}`;
  }

  /** The shape money takes in every API response. */
  toJSON(): { amount: number; currency: string; formatted: string } {
    return {
      amount: this.toNumber(),
      currency: this.currency,
      formatted: this.format(),
    };
  }

  toString(): string {
    return `${this.amount.toString()} ${this.currency}`;
  }

  // -- internals ------------------------------------------------------------

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  private static assertCurrency(currency: string): string {
    const normalised = currency?.toUpperCase?.() ?? '';
    if (!CURRENCY_PATTERN.test(normalised)) {
      throw new InvalidMoneyError(
        `"${currency}" is not a valid ISO 4217 currency code`,
      );
    }
    return normalised;
  }

  private static exponentOf(currency: string): number {
    return CURRENCY_EXPONENT[currency] ?? 2;
  }
}

/** Coerces a database scalar into a bigint without losing precision on the way. */
export function toBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value;

  if (typeof value === 'string') {
    if (!/^-?\d+$/.test(value.trim())) {
      throw new InvalidMoneyError(`"${value}" is not an integer`);
    }
    return BigInt(value.trim());
  }

  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new InvalidMoneyError(`${value} is not an integer`);
    }
    if (!Number.isSafeInteger(value)) {
      // Reaching here means a driver handed back an already-rounded int8.
      throw new InvalidMoneyError(
        `${value} arrived as an unsafe number; the int8 type parser is misconfigured`,
      );
    }
    return BigInt(value);
  }

  throw new InvalidMoneyError(`Cannot read an integer from ${typeof value}`);
}

/** Same coercion for non-money integers such as row versions and counts. */
export function toInt(value: unknown): number {
  return Number(toBigInt(value));
}
