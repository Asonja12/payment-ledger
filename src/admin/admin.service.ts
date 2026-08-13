import { Injectable, Logger } from '@nestjs/common';

import { AuditService } from '../audit/audit.service';
import { NotFoundException, ValidationException } from '../common/exceptions';
import { ReferencePrefix, generateReference } from '../common/reference';
import { DatabaseService } from '../database/database.service';
import { SqlState, isSqlState } from '../database/sql-executor';
import { LedgerService } from '../ledger/ledger.service';
import type { PostedEntry } from '../ledger/ledger.types';
import { WalletsRepository } from '../wallets/wallets.repository';

/**
 * Administrative operations.
 *
 * Everything here is deliberately narrow. An admin can change a wallet's
 * *status* and can post a *compensating* entry — they cannot edit a balance,
 * amend an entry or delete history, because none of those operations exist
 * anywhere in the system and the database triggers would reject them if they
 * did. The powerful action available to an administrator is posting a new
 * entry, which is exactly as auditable as any other posting.
 */
@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly ledger: LedgerService,
    private readonly wallets: WalletsRepository,
    private readonly audit: AuditService,
  ) {}

  /**
   * Freezes or unfreezes a wallet.
   *
   * The status change and its audit row share one transaction: a freeze whose
   * justification was lost to a rollback is a freeze nobody can explain.
   * Illegal transitions (anything out of CLOSED) are rejected by the database
   * trigger from 0004 rather than by a check here.
   */
  async setWalletStatus(
    walletId: string,
    status: 'ACTIVE' | 'FROZEN' | 'CLOSED',
    reason: string,
    actorId: string,
  ): Promise<{ walletId: string; status: string; previousStatus: string }> {
    return this.db.transaction(async (tx) => {
      const wallet = await this.wallets.findById(tx, walletId);
      if (!wallet) throw new NotFoundException(`No wallet ${walletId}`);

      if (wallet.status === status) {
        return {
          walletId,
          status,
          previousStatus: wallet.status,
        };
      }

      try {
        await tx.query(
          `UPDATE wallets SET status = $2, updated_at = now() WHERE id = $1`,
          [walletId, status],
        );
      } catch (error) {
        if (isSqlState(error, SqlState.ILLEGAL_TRANSITION)) {
          throw new ValidationException(
            `A ${wallet.status} wallet cannot become ${status}`,
            { walletId, from: wallet.status, to: status },
          );
        }
        throw error;
      }

      await this.audit.record(tx, {
        event:
          status === 'FROZEN'
            ? 'wallet.frozen'
            : status === 'CLOSED'
              ? 'wallet.closed'
              : 'wallet.unfrozen',
        actorType: 'ADMIN',
        actorId,
        entityType: 'wallet',
        entityId: walletId,
        action: 'UPDATE',
        metadata: {
          from: wallet.status,
          to: status,
          reason,
          ownerId: wallet.userId,
        },
      });

      this.logger.warn(
        `Wallet ${walletId} moved ${wallet.status} -> ${status} by admin ${actorId}: ${reason}`,
      );

      return { walletId, status, previousStatus: wallet.status };
    });
  }

  /**
   * Reverses a posted journal entry by posting its mirror.
   *
   * The original is never touched — it cannot be, the triggers forbid it. What
   * this produces is a second entry with the opposite legs and a pointer back,
   * so the books show both the mistake and the correction. That is the only
   * honest way to undo a financial event.
   *
   * Note what this can still fail on, and should: reversing a credit the user
   * has already spent hits the overdraft check and raises INSUFFICIENT_FUNDS.
   * Forcing it through would push a customer wallet negative, which is a
   * decision for a collections process, not for a reversal endpoint.
   */
  async reverseEntry(
    reference: string,
    reason: string,
    actorId: string,
    reversalReference?: string,
  ): Promise<PostedEntry> {
    return this.db.transaction(async (tx) => {
      const original = await this.ledger.findEntryByReference(tx, reference);
      if (!original) {
        throw new NotFoundException(`No ledger entry with reference "${reference}"`);
      }

      /**
       * Deriving the default reference from the original means a double-clicked
       * reversal collides with the UNIQUE index rather than reversing twice.
       * An explicit reference is accepted for the legitimate case of a second,
       * different correction against the same entry.
       */
      const target =
        reversalReference ??
        `${original.reference}#REVERSAL`;

      const reversal = await this.ledger.reverseEntry(
        tx,
        reference,
        target,
        `Administrative reversal: ${reason}`,
      );

      await this.audit.record(tx, {
        event: 'ledger.entry.reversed',
        actorType: 'ADMIN',
        actorId,
        entityType: 'journal_entry',
        entityId: original.reference,
        action: 'EXECUTE',
        entryReference: reversal.reference,
        metadata: {
          reason,
          originalEntryId: original.id,
          originalKind: original.kind,
          reversalReference: reversal.reference,
          amount: reversal.lines[0]?.amount.toDb(),
          currency: reversal.currency,
        },
      });

      this.logger.warn(
        `Entry ${reference} reversed as ${reversal.reference} by admin ${actorId}: ${reason}`,
      );

      return reversal;
    });
  }

  /** A fresh, unused reference, for an operator opening a manual adjustment. */
  newAdjustmentReference(): string {
    return generateReference(ReferencePrefix.adjustment);
  }
}
