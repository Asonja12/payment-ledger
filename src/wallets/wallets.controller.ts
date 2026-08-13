import { Controller, Get, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';

import { CurrentUser } from '../auth/current-user.decorator';
import type { AuthenticatedUser } from '../auth/jwt-auth.guard';
import { WalletNotFoundException } from '../common/exceptions';
import { ListTransactionsDto } from './wallets.dto';
import { WalletsService } from './wallets.service';

@ApiTags('wallets')
@ApiBearerAuth()
@Controller('v1/wallets')
export class WalletsController {
  constructor(private readonly wallets: WalletsService) {}

  @Get('me')
  @ApiOperation({
    summary: 'The authenticated user’s wallet and current balance',
    description:
      'Balance is the maintained running total from the ledger, not a recomputation — it is written in the same transaction as the postings that move it.',
  })
  @ApiQuery({ name: 'currency', required: false, example: 'NGN' })
  async myWallet(
    @CurrentUser() user: AuthenticatedUser,
    @Query('currency') currency?: string,
  ) {
    const wallet = await this.wallets.getForUser(
      user.id,
      currency?.toUpperCase(),
    );

    return {
      id: wallet.id,
      currency: wallet.currency,
      status: wallet.status,
      balance: wallet.balance.toJSON(),
      version: wallet.version,
      createdAt: wallet.createdAt,
      balanceUpdatedAt: wallet.balanceUpdatedAt,
    };
  }

  @Get('me/transactions')
  @ApiOperation({
    summary: 'Statement lines for the authenticated user’s wallet',
    description:
      'Newest first, keyset-paginated. `direction` is relative to the wallet: CREDIT is money in, DEBIT is money out. `balanceAfter` is the wallet balance immediately after that line was posted.',
  })
  async myTransactions(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListTransactionsDto,
  ) {
    const wallet = await this.wallets.getForUser(
      user.id,
      query.currency?.toUpperCase(),
    );

    const limit = query.limit ?? 25;
    const transactions = await this.wallets.listTransactions(wallet.id, {
      limit: limit + 1, // one extra row tells us whether another page exists
      cursor:
        query.cursorCreatedAt && query.cursorId
          ? { createdAt: new Date(query.cursorCreatedAt), id: query.cursorId }
          : undefined,
    });

    const hasMore = transactions.length > limit;
    const page = hasMore ? transactions.slice(0, limit) : transactions;
    const last = page.at(-1);

    return {
      walletId: wallet.id,
      transactions: page.map((line) => ({
        id: line.id,
        entryId: line.entryId,
        reference: line.reference,
        kind: line.kind,
        direction: line.direction,
        amount: line.amount.toJSON(),
        balanceAfter: line.balanceAfter.toJSON(),
        narration: line.narration,
        metadata: line.metadata,
        postedAt: line.postedAt,
      })),
      pageInfo: {
        hasMore,
        nextCursor:
          hasMore && last
            ? { cursorCreatedAt: last.createdAt.toISOString(), cursorId: last.id }
            : null,
      },
    };
  }

  @Get(':walletId')
  @ApiOperation({ summary: 'A wallet the caller owns' })
  async byId(
    @CurrentUser() user: AuthenticatedUser,
    @Param('walletId', ParseUUIDPipe) walletId: string,
  ) {
    const wallet = await this.wallets.getById(walletId);

    // Not a 403: confirming that someone else's wallet id exists is itself a
    // small information leak, so an unauthorised read is indistinguishable
    // from a missing wallet.
    if (wallet.userId !== user.id) throw new WalletNotFoundException();

    return {
      id: wallet.id,
      currency: wallet.currency,
      status: wallet.status,
      balance: wallet.balance.toJSON(),
      version: wallet.version,
    };
  }
}
