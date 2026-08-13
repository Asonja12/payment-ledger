import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Length, MaxLength } from 'class-validator';

/**
 * Every administrative action carries a mandatory reason.
 *
 * Not decoration: freezing a wallet or reversing a settled entry is a decision
 * someone will have to justify later, and the audit row is worth far less if it
 * records only *that* it happened. Requiring it at the API boundary means the
 * justification exists at the moment of the action rather than being
 * reconstructed afterwards.
 */
export class AdminReasonDto {
  @ApiProperty({
    example: 'Suspected account takeover, ticket SUP-4821',
    description: 'Why this action is being taken. Recorded in the audit trail.',
  })
  @IsString()
  @Length(8, 500)
  reason!: string;
}

export class ReverseEntryDto extends AdminReasonDto {
  @ApiPropertyOptional({
    description:
      'Reference for the reversing entry. Defaults to a derived reference, which makes repeated reversal attempts collide on the ledger unique index instead of reversing twice.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  reversalReference?: string;
}

export class ResolveDiscrepancyDto extends AdminReasonDto {
  @ApiProperty({
    enum: ['RESOLVED', 'IGNORED'],
    description:
      'RESOLVED means the underlying problem was corrected. IGNORED means it was judged benign — both are recorded, neither deletes the finding.',
  })
  @IsIn(['RESOLVED', 'IGNORED'])
  status!: 'RESOLVED' | 'IGNORED';
}

export class RunReconciliationDto {
  @ApiPropertyOptional({ enum: ['FUNDING', 'PAYOUTS', 'LEDGER', 'ALL'] })
  @IsOptional()
  @IsIn(['FUNDING', 'PAYOUTS', 'LEDGER', 'ALL'])
  scope?: 'FUNDING' | 'PAYOUTS' | 'LEDGER' | 'ALL';

  @ApiPropertyOptional({ example: 'NGN' })
  @IsOptional()
  @IsString()
  @Length(3, 3)
  currency?: string;
}
