import { z } from 'zod';

/**
 * Environment is parsed and validated once, at boot, into a frozen typed
 * object. A missing or malformed variable crashes the process immediately with
 * a readable message rather than surfacing as `undefined` somewhere inside a
 * payment flow at 3am.
 */

const booleanish = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const positiveInt = (defaultValue: number) =>
  z.coerce.number().int().nonnegative().default(defaultValue);

export const APP_CONFIG = Symbol('APP_CONFIG');

export const appConfigSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    PORT: positiveInt(3000),
    LOG_LEVEL: z
      .enum(['error', 'warn', 'log', 'debug', 'verbose'])
      .default('log'),

    // --- database ---------------------------------------------------------
    DB_DRIVER: z.enum(['postgres', 'pglite']).default('postgres'),
    DATABASE_URL: z.string().optional(),
    DATABASE_POOL_MAX: positiveInt(10),
    DATABASE_SSL: booleanish.default('false'),
    PGLITE_DATA_DIR: z.string().optional(),
    RUN_MIGRATIONS_ON_BOOT: booleanish.default('true'),

    // --- auth -------------------------------------------------------------
    JWT_SECRET: z
      .string()
      .min(32, 'JWT_SECRET must be at least 32 characters'),
    JWT_EXPIRES_IN: z.string().default('1h'),

    // --- ledger -----------------------------------------------------------
    DEFAULT_CURRENCY: z
      .string()
      .regex(/^[A-Z]{3}$/, 'DEFAULT_CURRENCY must be a 3-letter ISO 4217 code')
      .default('NGN'),
    TRANSFER_FEE_BPS: positiveInt(0),
    TRANSFER_FEE_FLAT: positiveInt(0),
    WITHDRAWAL_FEE_FLAT: positiveInt(2500),
    MIN_WITHDRAWAL_AMOUNT: positiveInt(10_000),
    MAX_WITHDRAWAL_AMOUNT: positiveInt(50_000_000),

    // --- providers --------------------------------------------------------
    PAYMENT_PROVIDER: z.enum(['paystack', 'flutterwave']).default('paystack'),

    PAYSTACK_SECRET_KEY: z.string().default(''),
    PAYSTACK_BASE_URL: z.string().url().default('https://api.paystack.co'),
    PAYSTACK_CALLBACK_URL: z.string().optional(),

    FLUTTERWAVE_SECRET_KEY: z.string().default(''),
    FLUTTERWAVE_BASE_URL: z
      .string()
      .url()
      .default('https://api.flutterwave.com/v3'),
    FLUTTERWAVE_WEBHOOK_HASH: z.string().default(''),
    FLUTTERWAVE_CALLBACK_URL: z.string().optional(),

    // --- webhook delivery -------------------------------------------------
    /**
     * Attempts before an event is dead-lettered. Five, with the exponential
     * backoff in `WebhookEventsRepository`, spans roughly half a day — long
     * enough to ride out a database failover, short enough that a genuinely
     * broken event surfaces the same working day.
     */
    WEBHOOK_MAX_ATTEMPTS: positiveInt(5),
    WEBHOOK_RETRY_ENABLED: booleanish.default('true'),
    WEBHOOK_RETRY_INTERVAL_MS: positiveInt(30_000),
    WEBHOOK_RETRY_BATCH: positiveInt(20),

    // --- reconciliation ---------------------------------------------------
    RECONCILIATION_ENABLED: booleanish.default('true'),
    RECONCILIATION_INTERVAL_MS: positiveInt(300_000),
    /**
     * How long a funding intent or payout may sit un-finalised before the
     * reconciler asks the provider directly. Comfortably longer than a normal
     * webhook round trip, so the reconciler is a safety net rather than a race
     * against the provider.
     */
    RECONCILIATION_STALE_AFTER_MS: positiveInt(900_000),
    RECONCILIATION_BATCH: positiveInt(100),

    // --- rate limiting ----------------------------------------------------
    THROTTLE_TTL_MS: positiveInt(60_000),
    THROTTLE_LIMIT: positiveInt(120),
    /**
     * A separate, much higher ceiling for provider webhooks. Sharing the user
     * limit means a burst of legitimate callbacks gets 429'd, the provider
     * treats that as a delivery failure, and settlement is delayed by the very
     * defence meant to protect it.
     */
    THROTTLE_WEBHOOK_LIMIT: positiveInt(1_000),
  })
  .superRefine((config, ctx) => {
    if (config.DB_DRIVER === 'postgres' && !config.DATABASE_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DATABASE_URL'],
        message: 'DATABASE_URL is required when DB_DRIVER=postgres',
      });
    }

    if (config.MIN_WITHDRAWAL_AMOUNT > config.MAX_WITHDRAWAL_AMOUNT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MIN_WITHDRAWAL_AMOUNT'],
        message: 'MIN_WITHDRAWAL_AMOUNT cannot exceed MAX_WITHDRAWAL_AMOUNT',
      });
    }

    // Production must not run on placeholder credentials.
    if (config.NODE_ENV === 'production') {
      if (config.PAYMENT_PROVIDER === 'paystack' && !config.PAYSTACK_SECRET_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PAYSTACK_SECRET_KEY'],
          message: 'PAYSTACK_SECRET_KEY is required in production',
        });
      }
      if (
        config.PAYMENT_PROVIDER === 'flutterwave' &&
        (!config.FLUTTERWAVE_SECRET_KEY || !config.FLUTTERWAVE_WEBHOOK_HASH)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['FLUTTERWAVE_SECRET_KEY'],
          message:
            'FLUTTERWAVE_SECRET_KEY and FLUTTERWAVE_WEBHOOK_HASH are required in production',
        });
      }
    }
  });

export type AppConfig = z.infer<typeof appConfigSchema>;

export function loadAppConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = appConfigSchema.safeParse(source);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  return Object.freeze(result.data);
}
