import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';

import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard';
import { NotFoundException } from '../common/exceptions';
import { ReconciliationService } from '../reconciliation/reconciliation.service';
import { WebhookEventsRepository } from '../webhooks/webhook-events.repository';
import { WebhooksService } from '../webhooks/webhooks.service';
import { AdminGuard } from './admin.guard';
import {
  ResolveDiscrepancyDto,
  ReverseEntryDto,
  RunReconciliationDto,
  AdminReasonDto,
} from './admin.dto';
import { AdminService } from './admin.service';

/**
 * Operator surface.
 *
 * Guarded twice over: the global `JwtAuthGuard` authenticates, then `AdminGuard`
 * re-reads the role from the database. Every handler records who did what and
 * why — an administrative endpoint that is not audited is a back door with
 * documentation.
 */
@ApiTags('admin')
@ApiBearerAuth()
@UseGuards(AdminGuard)
@Controller('v1/admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly reconciliation: ReconciliationService,
    private readonly webhooks: WebhooksService,
    private readonly webhookEvents: WebhookEventsRepository,
    private readonly audit: AuditService,
  ) {}

  // -- wallets --------------------------------------------------------------

  @Post('wallets/:walletId/freeze')
  @ApiOperation({
    summary: 'Freeze a wallet',
    description:
      'A frozen wallet cannot send or receive. Existing balances and history are untouched — freezing is a control on new movement, not a way to seize funds.',
  })
  async freeze(
    @CurrentUser() user: AuthenticatedUser,
    @Param('walletId', ParseUUIDPipe) walletId: string,
    @Body() dto: AdminReasonDto,
  ) {
    return this.admin.setWalletStatus(walletId, 'FROZEN', dto.reason, user.id);
  }

  @Post('wallets/:walletId/unfreeze')
  @ApiOperation({ summary: 'Return a frozen wallet to active service' })
  async unfreeze(
    @CurrentUser() user: AuthenticatedUser,
    @Param('walletId', ParseUUIDPipe) walletId: string,
    @Body() dto: AdminReasonDto,
  ) {
    return this.admin.setWalletStatus(walletId, 'ACTIVE', dto.reason, user.id);
  }

  // -- reversals ------------------------------------------------------------

  @Post('entries/:reference/reverse')
  @ApiOperation({
    summary: 'Reverse a posted journal entry',
    description:
      'Posts the exact mirror of the original as a new entry, linked back to it. The original is never modified — the ledger is append-only and both the error and the correction stay visible. Fails with INSUFFICIENT_FUNDS if reversing would overdraw a customer wallet.',
  })
  async reverse(
    @CurrentUser() user: AuthenticatedUser,
    @Param('reference') reference: string,
    @Body() dto: ReverseEntryDto,
  ) {
    const entry = await this.admin.reverseEntry(
      reference,
      dto.reason,
      user.id,
      dto.reversalReference,
    );

    return {
      reference: entry.reference,
      reverses: reference,
      kind: entry.kind,
      postedAt: entry.postedAt,
      lines: entry.lines.map((line) => ({
        account: line.accountCode,
        direction: line.direction,
        amount: line.amount.toJSON(),
        balanceAfter: line.balanceAfter.toJSON(),
      })),
    };
  }

  // -- reconciliation -------------------------------------------------------

  @Post('reconciliation')
  @ApiOperation({
    summary: 'Run reconciliation now',
    description:
      'Compares internal state against the payment providers and against the ledger itself. Safe to run at any time: healing paths go through the same idempotent services a webhook would.',
  })
  async runReconciliation(@Body() dto: RunReconciliationDto) {
    const report = await this.reconciliation.run(
      dto.scope ?? 'ALL',
      dto.currency?.toUpperCase(),
    );

    return {
      runId: report.runId,
      scope: report.scope,
      currency: report.currency,
      checked: report.checked,
      healed: report.healed,
      discrepancies: report.discrepancies.map(summariseDiscrepancy),
      startedAt: report.startedAt,
      finishedAt: report.finishedAt,
    };
  }

  @Get('discrepancies')
  @ApiOperation({
    summary: 'Open reconciliation findings, most severe first',
  })
  async discrepancies(@Query('limit') limit?: string) {
    const rows = await this.reconciliation.listOpen(boundedLimit(limit));
    return { discrepancies: rows.map(summariseDiscrepancy) };
  }

  @Post('discrepancies/:id/resolve')
  @ApiOperation({
    summary: 'Close a discrepancy',
    description:
      'Records a human decision against a finding. The row is never deleted, and closing it does not change any financial record.',
  })
  async resolveDiscrepancy(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ResolveDiscrepancyDto,
  ) {
    const resolved = await this.reconciliation.resolve(
      id,
      dto.status,
      dto.reason,
      user.id,
    );

    if (!resolved) {
      throw new NotFoundException(
        `No open discrepancy ${id}; it may already have been closed`,
      );
    }

    return { id, status: dto.status };
  }

  // -- webhooks -------------------------------------------------------------

  @Get('webhooks/failed')
  @ApiOperation({
    summary: 'Webhook events that failed or were dead-lettered',
  })
  async failedWebhooks(@Query('limit') limit?: string) {
    return { events: await this.webhooks.listFailed(boundedLimit(limit)) };
  }

  @Post('webhooks/:id/replay')
  @ApiOperation({
    summary: 'Return a failed or dead-lettered webhook to the retry queue',
    description:
      'Re-runs the original handler against the stored payload. The signature was verified when the event was first received; replay does not re-verify it, and it processes through the same idempotent handlers, so replaying an event that already took effect is a no-op.',
  })
  async replayWebhook(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AdminReasonDto,
  ) {
    const event = await this.webhookEvents.findById(id);
    if (!event) throw new NotFoundException(`No webhook event ${id}`);

    const requeued = await this.webhookEvents.requeue(id);
    if (!requeued) {
      throw new NotFoundException(
        `Webhook event ${id} is ${event.status} and cannot be replayed`,
      );
    }

    await this.audit.recordDetached({
      event: 'webhook.replayed',
      actorType: 'ADMIN',
      actorId: user.id,
      entityType: 'webhook',
      entityId: `${event.provider}:${event.eventId}`,
      action: 'EXECUTE',
      metadata: { reason: dto.reason, previousStatus: event.status },
    });

    // Claim it straight away so the operator gets the outcome in the response
    // rather than having to poll for the worker's next sweep.
    const claim = await this.webhookEvents.claim({
      provider: event.provider,
      eventId: event.eventId,
      eventType: event.eventType,
      reference: event.reference,
      payload: event.payload,
    });

    if (!claim.claimed) {
      return { id, outcome: 'QUEUED' as const };
    }

    try {
      const result = await this.webhooks.replay(claim.claimed);
      return { id, outcome: result.outcome };
    } catch {
      // Already recorded as FAILED with a backoff; the worker will pick it up.
      return { id, outcome: 'FAILED' as const };
    }
  }

  // -- audit ----------------------------------------------------------------

  /**
   * Declared *before* the `:entityType/:entityId` route below.
   *
   * Express matches in registration order, so the two-parameter route would
   * otherwise swallow this one — `/audit/request/abc` would be read as
   * entityType "request", entityId "abc" and quietly return an empty list
   * rather than the request's trail.
   */
  @Get('audit/request/:requestId')
  @ApiOperation({
    summary: 'Everything one API request caused, across every entity',
  })
  async byRequest(@Param('requestId') requestId: string) {
    return { requestId, events: await this.audit.byRequestId(requestId) };
  }

  @Get('audit/:entityType/:entityId')
  @ApiOperation({
    summary: 'The audit trail for one entity',
    description:
      'Every recorded action against a wallet, payout, journal entry or webhook, newest first.',
  })
  @ApiQuery({ name: 'limit', required: false })
  async trail(
    @Param('entityType') entityType: string,
    @Param('entityId') entityId: string,
    @Query('limit') limit?: string,
  ) {
    return {
      entityType,
      entityId,
      events: await this.audit.trail(entityType, entityId, boundedLimit(limit)),
    };
  }
}

function boundedLimit(value: string | undefined, fallback = 50): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, 500);
}

function summariseDiscrepancy(row: {
  id: string;
  kind: string;
  severity: string;
  entityType: string;
  entityId: string;
  detail: string;
  status: string;
  expected?: Record<string, unknown>;
  actual?: Record<string, unknown>;
  createdAt: Date;
}) {
  return {
    id: row.id,
    kind: row.kind,
    severity: row.severity,
    entity: { type: row.entityType, id: row.entityId },
    detail: row.detail,
    status: row.status,
    expected: row.expected,
    actual: row.actual,
    createdAt: row.createdAt,
  };
}
