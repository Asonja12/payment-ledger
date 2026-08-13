import {
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import { AppException, type ErrorCode } from '../exceptions';

interface ErrorEnvelope {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
  requestId?: string;
  timestamp: string;
  path: string;
}

/**
 * One error shape for the whole API, whatever threw.
 *
 * Unexpected errors are logged with their stack and returned as a generic
 * INTERNAL_ERROR: a payments API must never leak a SQL fragment, a table name
 * or a provider key into a response body.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionFilter');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    const requestId = request.header('x-request-id') ?? undefined;

    const { status, body } = this.describe(exception);

    if (status >= 500) {
      this.logger.error(
        `${request.method} ${request.url} -> ${status} ${body.code}: ${body.message}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
    } else {
      this.logger.warn(
        `${request.method} ${request.url} -> ${status} ${body.code}: ${body.message}`,
      );
    }

    const envelope: ErrorEnvelope = {
      success: false,
      error: body,
      requestId,
      timestamp: new Date().toISOString(),
      path: request.url,
    };

    response.status(status).json(envelope);
  }

  private describe(exception: unknown): {
    status: number;
    body: ErrorEnvelope['error'];
  } {
    if (exception instanceof AppException) {
      return {
        status: exception.getStatus(),
        body: {
          code: exception.code,
          message: exception.message,
          details: exception.details,
        },
      };
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const payload = exception.getResponse();

      // Nest's ValidationPipe returns { message: string[], error, statusCode }.
      if (typeof payload === 'object' && payload !== null) {
        const record = payload as Record<string, unknown>;
        const violations = Array.isArray(record.message)
          ? (record.message as unknown[]).map((entry) => String(entry))
          : undefined;

        return {
          status,
          body: {
            code:
              typeof record.code === 'string'
                ? record.code
                : defaultCodeFor(status),
            message: violations
              ? violations.join('; ')
              : (readMessage(record.message) ?? exception.message),
            details: violations ? { violations } : (record.details ?? undefined),
          },
        };
      }

      return {
        status,
        body: { code: defaultCodeFor(status), message: String(payload) },
      };
    }

    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
      },
    };
  }
}

/** Only strings and scalars become a message; an object would stringify to junk. */
function readMessage(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return undefined;
}

function defaultCodeFor(status: number): ErrorCode {
  const codes: Record<number, ErrorCode> = {
    [HttpStatus.BAD_REQUEST]: 'VALIDATION_ERROR',
    [HttpStatus.UNAUTHORIZED]: 'UNAUTHENTICATED',
    [HttpStatus.FORBIDDEN]: 'FORBIDDEN',
    [HttpStatus.NOT_FOUND]: 'NOT_FOUND',
    [HttpStatus.CONFLICT]: 'CONFLICT',
  };

  return codes[status] ?? 'INTERNAL_ERROR';
}
