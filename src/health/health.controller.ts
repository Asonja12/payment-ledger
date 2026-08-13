import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import { Public } from '../auth/public.decorator';
import { DatabaseService } from '../database/database.service';
import { LedgerService } from '../ledger/ledger.service';

@ApiTags('health')
@Controller()
export class HealthController {
  constructor(
    private readonly db: DatabaseService,
    private readonly ledger: LedgerService,
  ) {}

  @Public()
  @Get('healthz')
  @ApiOperation({ summary: 'Liveness — is the process up' })
  live() {
    return { status: 'ok', uptimeSeconds: Math.floor(process.uptime()) };
  }

  @Public()
  @Get('readyz')
  @ApiOperation({
    summary: 'Readiness — can the service safely take traffic',
    description:
      'Checks the database, and then checks that the ledger has not drifted. A service whose ledger does not reconcile should be pulled out of the load balancer, not left quietly taking payments.',
  })
  async ready() {
    const database = await this.db.ping().catch(() => false);

    let ledgerHealthy = false;
    let driftedAccounts = 0;

    if (database) {
      const drift = await this.ledger
        .detectDrift(this.db.executor)
        .catch(() => undefined);
      ledgerHealthy = drift !== undefined && drift.length === 0;
      driftedAccounts = drift?.length ?? 0;
    }

    return {
      status: database && ledgerHealthy ? 'ok' : 'degraded',
      checks: {
        database: database ? 'ok' : 'failing',
        ledgerIntegrity: ledgerHealthy ? 'ok' : 'failing',
        driftedAccounts,
      },
      driver: this.db.driverName,
    };
  }
}
