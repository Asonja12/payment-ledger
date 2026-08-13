import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import { runWithRequestContext } from '../common/request-context';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { ReconciliationService } from './reconciliation.service';

/**
 * Runs reconciliation on a timer.
 *
 * The same reasoning as the webhook retry worker: the durable state lives in
 * `reconciliation_runs` and `reconciliation_discrepancies`, so the scheduler is
 * the replaceable part. Running it in-process keeps a single deployable while
 * the volume is small; pointing a cron job at `POST /v1/admin/reconciliation`
 * instead is a configuration change, not a rewrite.
 *
 * Multiple instances running this concurrently is safe but wasteful — the
 * healing paths are all idempotent and the discrepancy index collapses
 * duplicates — so a deployment with several replicas should disable the worker
 * on all but one, or drive it externally.
 */
@Injectable()
export class ReconciliationWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReconciliationWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly reconciliation: ReconciliationService,
  ) {}

  onModuleInit(): void {
    if (!this.config.RECONCILIATION_ENABLED) {
      this.logger.log('Reconciliation worker disabled by configuration');
      return;
    }

    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.RECONCILIATION_INTERVAL_MS);

    this.timer.unref?.();
    this.logger.log(
      `Reconciliation worker started (every ${this.config.RECONCILIATION_INTERVAL_MS}ms)`,
    );
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;

    try {
      await runWithRequestContext(
        { requestId: `reconciliation:${Date.now()}`, actorType: 'SYSTEM' },
        () => this.reconciliation.run('ALL', this.config.DEFAULT_CURRENCY),
      );
    } catch (error) {
      // A failed sweep is recorded on the run row; it must not take the
      // process down or stop the next one from being scheduled.
      this.logger.error(`Reconciliation sweep failed: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }
}
