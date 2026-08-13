import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import {
  REQUEST_ID_HEADER,
  normaliseRequestId,
  runWithRequestContext,
} from '../request-context';

/**
 * Opens a request context for every inbound request and echoes the id back.
 *
 * Returning the id matters as much as generating it: when a client reports "my
 * transfer said 502", the id in their response is what turns a support ticket
 * into a single indexed lookup across the application logs, the audit trail and
 * the journal entry metadata.
 */
@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  use(request: Request, response: Response, next: NextFunction): void {
    const requestId = normaliseRequestId(request.header(REQUEST_ID_HEADER));

    response.setHeader(REQUEST_ID_HEADER, requestId);

    runWithRequestContext(
      {
        requestId,
        ip: clientIp(request),
        userAgent: request.header('user-agent')?.slice(0, 256),
        actorType: 'ANONYMOUS',
      },
      () => next(),
    );
  }
}

/**
 * `x-forwarded-for` is only meaningful behind a proxy that overwrites it; when
 * Express is not configured to trust one, `request.ip` is the socket address and
 * that is the honest value. Express applies `trust proxy` for us, so this reads
 * `request.ip` first and falls back to the socket.
 */
function clientIp(request: Request): string | undefined {
  return request.ip ?? request.socket?.remoteAddress ?? undefined;
}
