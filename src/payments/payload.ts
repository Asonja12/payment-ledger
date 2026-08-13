/**
 * Readers for untrusted provider payloads.
 *
 * A webhook body is parsed JSON of unknown shape, so every field is `unknown`
 * until proven otherwise. Calling `String(value)` on it would happily produce
 * `"[object Object]"` for a nested object and carry that string onward as if
 * it were a reference or a currency code. These helpers return `undefined`
 * instead, so a malformed field fails a check rather than becoming plausible
 * nonsense.
 */

/** A string, or a scalar rendered as one. Objects, arrays and null yield undefined. */
export function readString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean'
  ) {
    return String(value);
  }
  return undefined;
}

/** A finite number, whether it arrived as a number or a numeric string. */
export function readNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** A nested object, or an empty one — never `undefined`, so callers can index freely. */
export function readObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
