import { Logger } from '@nestjs/common';

import { ProviderException } from '../common/exceptions';

/**
 * A small JSON client for provider APIs.
 *
 * Deliberately thin, but not naive: every call is bounded by a timeout, and
 * transport failures and 5xx responses are retried with jittered backoff while
 * 4xx responses are not — retrying a rejected payout does not make it succeed,
 * it just risks a duplicate.
 */

export interface JsonRequest {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  retries?: number;
}

export class ProviderHttpClient {
  private readonly logger: Logger;

  constructor(
    private readonly providerName: string,
    private readonly baseUrl: string,
    private readonly authHeader: () => Record<string, string>,
  ) {
    this.logger = new Logger(`${providerName}HttpClient`);
  }

  async request<TResponse>(options: JsonRequest): Promise<TResponse> {
    const {
      method,
      path,
      body,
      headers = {},
      timeoutMs = 15_000,
      retries = 2,
    } = options;

    const url = `${this.baseUrl.replace(/\/$/, '')}${path}`;
    let lastError: unknown;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const response = await fetch(url, {
          method,
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            ...this.authHeader(),
            ...headers,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });

        const text = await response.text();
        const parsed = safeJsonParse(text);

        if (!response.ok) {
          // 4xx means the request itself is wrong. Retrying cannot help and,
          // on a payout endpoint, could duplicate a transfer.
          if (response.status < 500) {
            throw new ProviderException(
              this.providerName,
              extractMessage(parsed) ?? `HTTP ${response.status}`,
              { status: response.status },
            );
          }

          lastError = new ProviderException(
            this.providerName,
            extractMessage(parsed) ?? `HTTP ${response.status}`,
            { status: response.status },
          );

          if (attempt < retries) {
            await sleep(backoffMs(attempt));
            continue;
          }
          throw lastError;
        }

        return parsed as TResponse;
      } catch (error) {
        // A 4xx has already been converted and must not be retried.
        if (error instanceof ProviderException && error.details?.status) {
          const status = error.details.status as number;
          if (status < 500) throw error;
        }

        lastError = error;

        if (attempt < retries) {
          this.logger.warn(
            `${method} ${path} failed (attempt ${attempt + 1}/${retries + 1}): ${describe(error)}`,
          );
          await sleep(backoffMs(attempt));
          continue;
        }

        if (error instanceof ProviderException) throw error;
        throw new ProviderException(this.providerName, describe(error));
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new ProviderException(this.providerName, 'Request failed');
  }
}

function backoffMs(attempt: number): number {
  return 200 * 2 ** attempt + Math.floor(Math.random() * 100);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeJsonParse(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 500) };
  }
}

function extractMessage(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const record = payload as Record<string, unknown>;
  return typeof record.message === 'string' ? record.message : undefined;
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    return error.name === 'TimeoutError' ? 'request timed out' : error.message;
  }
  return String(error);
}
