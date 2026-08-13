import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Domain exceptions carry a stable machine-readable `code` alongside the HTTP
 * status. Clients integrating a payments API need to branch on *why* something
 * failed — retry on `IDEMPOTENT_REQUEST_IN_PROGRESS`, show a top-up prompt on
 * `INSUFFICIENT_FUNDS`, give up on `WALLET_FROZEN` — and parsing prose to work
 * that out is not an integration contract.
 */

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'EMAIL_ALREADY_REGISTERED'
  | 'INVALID_CREDENTIALS'
  | 'WALLET_NOT_FOUND'
  | 'WALLET_FROZEN'
  | 'INSUFFICIENT_FUNDS'
  | 'SELF_TRANSFER_NOT_ALLOWED'
  | 'CURRENCY_MISMATCH'
  | 'AMOUNT_OUT_OF_RANGE'
  | 'DUPLICATE_REFERENCE'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENT_REQUEST_IN_PROGRESS'
  | 'LEDGER_INVARIANT_VIOLATION'
  | 'WEBHOOK_SIGNATURE_INVALID'
  | 'WEBHOOK_PROCESSING_FAILED'
  | 'PROVIDER_ERROR'
  | 'PAYOUT_NOT_REVERSIBLE'
  | 'INVALID_TRANSACTION_STATE'
  | 'CONCURRENCY_CONFLICT'
  | 'INTERNAL_ERROR';

export class AppException extends HttpException {
  constructor(
    readonly code: ErrorCode,
    message: string,
    status: HttpStatus,
    readonly details?: Record<string, unknown>,
  ) {
    super({ code, message, details }, status);
  }
}

export class ValidationException extends AppException {
  constructor(message: string, details?: Record<string, unknown>) {
    super('VALIDATION_ERROR', message, HttpStatus.BAD_REQUEST, details);
  }
}

export class NotFoundException extends AppException {
  constructor(message: string, code: ErrorCode = 'NOT_FOUND') {
    super(code, message, HttpStatus.NOT_FOUND);
  }
}

export class InvalidCredentialsException extends AppException {
  constructor() {
    super(
      'INVALID_CREDENTIALS',
      'Email or password is incorrect',
      HttpStatus.UNAUTHORIZED,
    );
  }
}

export class EmailAlreadyRegisteredException extends AppException {
  constructor(email: string) {
    super(
      'EMAIL_ALREADY_REGISTERED',
      `An account already exists for ${email}`,
      HttpStatus.CONFLICT,
    );
  }
}

export class WalletNotFoundException extends AppException {
  constructor(message = 'Wallet not found') {
    super('WALLET_NOT_FOUND', message, HttpStatus.NOT_FOUND);
  }
}

export class WalletFrozenException extends AppException {
  constructor(walletId: string) {
    super(
      'WALLET_FROZEN',
      'This wallet is frozen and cannot send or receive funds',
      HttpStatus.FORBIDDEN,
      { walletId },
    );
  }
}

/**
 * 422 rather than 400: the request was well-formed and understood, it just
 * cannot be satisfied against the current balance.
 */
export class InsufficientFundsException extends AppException {
  constructor(details?: Record<string, unknown>) {
    super(
      'INSUFFICIENT_FUNDS',
      'Insufficient funds for this operation',
      HttpStatus.UNPROCESSABLE_ENTITY,
      details,
    );
  }
}

export class SelfTransferException extends AppException {
  constructor() {
    super(
      'SELF_TRANSFER_NOT_ALLOWED',
      'A wallet cannot transfer to itself',
      HttpStatus.BAD_REQUEST,
    );
  }
}

export class CurrencyMismatchException extends AppException {
  constructor(message: string, details?: Record<string, unknown>) {
    super('CURRENCY_MISMATCH', message, HttpStatus.BAD_REQUEST, details);
  }
}

export class AmountOutOfRangeException extends AppException {
  constructor(message: string, details?: Record<string, unknown>) {
    super('AMOUNT_OUT_OF_RANGE', message, HttpStatus.BAD_REQUEST, details);
  }
}

export class DuplicateReferenceException extends AppException {
  constructor(reference: string) {
    super(
      'DUPLICATE_REFERENCE',
      `A ledger entry already exists for reference "${reference}"`,
      HttpStatus.CONFLICT,
      { reference },
    );
  }
}

/** Same Idempotency-Key, different request body — a client-side bug. */
export class IdempotencyKeyReusedException extends AppException {
  constructor(key: string) {
    super(
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used with a different request body',
      HttpStatus.UNPROCESSABLE_ENTITY,
      { idempotencyKey: key },
    );
  }
}

/** The original request is still running; the client should retry shortly. */
export class IdempotentRequestInProgressException extends AppException {
  constructor(key: string) {
    super(
      'IDEMPOTENT_REQUEST_IN_PROGRESS',
      'A request with this Idempotency-Key is still being processed. Retry in a moment.',
      HttpStatus.CONFLICT,
      { idempotencyKey: key },
    );
  }
}

/**
 * Raised when the database rejects a posting because it would break double
 * entry. This is never the caller's fault — it means the service tried to post
 * something incoherent, and it should page someone.
 */
export class LedgerInvariantViolationException extends AppException {
  constructor(message: string, details?: Record<string, unknown>) {
    super(
      'LEDGER_INVARIANT_VIOLATION',
      message,
      HttpStatus.INTERNAL_SERVER_ERROR,
      details,
    );
  }
}

export class WebhookSignatureInvalidException extends AppException {
  constructor(provider: string) {
    super(
      'WEBHOOK_SIGNATURE_INVALID',
      `The ${provider} webhook signature did not verify`,
      HttpStatus.UNAUTHORIZED,
      { provider },
    );
  }
}

/**
 * A verified webhook that could not be processed.
 *
 * Deliberately a 500 whatever the underlying cause was, and this is a
 * correctness decision rather than a cosmetic one. Providers read a 4xx as
 * "permanently rejected, stop retrying" and a 5xx as "try again later". A
 * handler failing because the matching intent has not committed yet, or because
 * the database blipped, is transient — surfacing the natural 404 or 422 would
 * tell the provider to give up on an event that would have succeeded moments
 * later, and the customer is the one who pays for that.
 *
 * The real cause is logged and stored on `webhook_events.error`; only the
 * status code is flattened.
 */
export class WebhookProcessingFailedException extends AppException {
  constructor(eventId: string, details?: Record<string, unknown>) {
    super(
      'WEBHOOK_PROCESSING_FAILED',
      'The webhook was accepted but could not be processed. It will be retried.',
      HttpStatus.INTERNAL_SERVER_ERROR,
      { eventId, ...details },
    );
  }
}

export class ProviderException extends AppException {
  constructor(provider: string, message: string, details?: Record<string, unknown>) {
    super('PROVIDER_ERROR', `${provider}: ${message}`, HttpStatus.BAD_GATEWAY, {
      provider,
      ...details,
    });
  }
}

/**
 * An operation was asked of an entity in a state that does not permit it —
 * settling a reversed payout, crediting an intent that already succeeded.
 *
 * 409 rather than 422: the request is valid and would have been fine earlier or
 * later; it is the current state of the resource that conflicts.
 */
export class InvalidTransactionStateException extends AppException {
  constructor(message: string, details?: Record<string, unknown>) {
    super('INVALID_TRANSACTION_STATE', message, HttpStatus.CONFLICT, details);
  }
}

/**
 * The database aborted the transaction to preserve isolation, and the retries
 * were exhausted. Safe for the client to retry — no effect was committed.
 */
export class ConcurrencyConflictException extends AppException {
  constructor(details?: Record<string, unknown>) {
    super(
      'CONCURRENCY_CONFLICT',
      'This resource is being modified concurrently. Retry the request.',
      HttpStatus.CONFLICT,
      details,
    );
  }
}

export class PayoutNotReversibleException extends AppException {
  constructor(payoutId: string, status: string) {
    super(
      'PAYOUT_NOT_REVERSIBLE',
      `Payout ${payoutId} is ${status} and cannot be reversed`,
      HttpStatus.CONFLICT,
      { payoutId, status },
    );
  }
}
