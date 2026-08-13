import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { runWithRequestContext } from '../common/request-context';
import { WebhookEventsRepository } from './webhook-events.repository';
import { WebhooksService } from './webhooks.service';

/**
 * Drains failed webhooks on a timer.
 *
 * Deliberately not a queue broker. The work is small, already durably queued in
 * `webhook_events`, and adding Redis plus a worker process to run a handful of
 * retries a day would be infrastructure serving the architecture diagram rather
 * than the problem. What actually matters — durability, backoff, a bounded
 * attempt count and a dead-letter state — is in the table, not the transport,
 * so this can be swapped for a broker later without touching the handlers.
 *
 * Safety properties worth being explicit about:
 *   * The claim in `WebhookEventsRepository.claim` is what stops two instances
 *     of this worker (or a worker and a live redelivery) from processing the
 *     same event twice, so running several application instances is fine.
 *   * The tick never overlaps itself, so a slow batch cannot pile up.
 *   * Failures are swallowed here: the event has already been marked FAILED with
 *     its next backoff, and an unhandled rejection in a timer would take the
 *     process down.
 */
@Injectable()
export class WebhookRetryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookRetryWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly events: WebhookEventsRepository,
    private readonly webhooks: WebhooksService,
  ) {}

  onModuleInit(): void {
    if (!this.config.WEBHOOK_RETRY_ENABLED) {
      this.logger.log('Webhook retry worker disabled by configuration');
      return;
    }

    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.WEBHOOK_RETRY_INTERVAL_MS);

    // Never hold the event loop open on account of the retry timer: a process
    // that has finished serving should be allowed to exit.
    this.timer.unref?.();

    this.logger.log(
      `Webhook retry worker started (every ${this.config.WEBHOOK_RETRY_INTERVAL_MS}ms)`,
    );
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  /** One pass. Exposed so tests can drive it without waiting on a timer. */
  async tick(): Promise<{ attempted: number; succeeded: number }> {
    if (this.running || this.stopped) return { attempted: 0, succeeded: 0 };
    this.running = true;

    let attempted = 0;
    let succeeded = 0;

    try {
      const due = await this.events.dueForRetry(this.config.WEBHOOK_RETRY_BATCH);

      for (const event of due) {
        if (this.stopped) break;

        // Claiming again is what makes the retry safe across instances: if a
        // live redelivery beat us to it, there is nothing to do.
        const claim = await this.events.claim({
          provider: event.provider,
          eventId: event.eventId,
          eventType: event.eventType,
          reference: event.reference,
          payload: event.payload,
        });

        if (!claim.claimed) continue;

        attempted += 1;

        // A synthetic request context so retried work is still traceable, and
        // distinguishable in the audit trail from the original delivery.
        await runWithRequestContext(
          {
            requestId: `webhook-retry:${event.id}`,
            actorType: 'SYSTEM',
          },
          async () => {
            try {
              const result = await this.webhooks.replay(claim.claimed!);
              if (result.outcome === 'PROCESSED' || result.outcome === 'IGNORED') {
                succeeded += 1;
                this.logger.log(
                  `Retried ${event.provider} event ${event.eventId}: ${result.outcome}`,
                );
              }
            } catch {
              // Already recorded as FAILED with a fresh backoff by `process`.
            }
          },
        );
      }
    } catch (error) {
      this.logger.error(`Webhook retry sweep failed: ${String(error)}`);
    } finally {
      this.running = false;
    }

    return { attempted, succeeded };
  }
}
