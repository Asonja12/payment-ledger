import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  Matches,
  MaxLength,
  Min,
  IsUUID,
  ValidateIf,
} from 'class-validator';

export class TransferDto {
  @ApiPropertyOptional({
    description: 'Recipient wallet id. Supply this or `recipientEmail`.',
    format: 'uuid',
  })
  @ValidateIf((dto: TransferDto) => !dto.recipientEmail)
  @IsUUID('4', {
    message: 'Provide either recipientWalletId (a UUID) or recipientEmail',
  })
  recipientWalletId?: string;

  @ApiPropertyOptional({
    description: 'Recipient email. Supply this or `recipientWalletId`.',
    example: 'grace@example.com',
  })
  @ValidateIf((dto: TransferDto) => !dto.recipientWalletId)
  @IsEmail({}, { message: 'Provide either recipientWalletId or a valid recipientEmail' })
  recipientEmail?: string;

  @ApiProperty({
    description:
      'Amount in minor units — kobo for NGN. 500000 is ₦5,000.00. Integers only: this API never accepts a decimal amount, so there is nothing to round.',
    example: 500_000,
    minimum: 1,
  })
  @IsInt({ message: 'amount must be an integer number of minor units (kobo)' })
  @IsPositive()
  @Min(1)
  amount!: number;

  @ApiPropertyOptional({ example: 'NGN', default: 'NGN' })
  @IsOptional()
  @Matches(/^[A-Za-z]{3}$/, { message: 'currency must be a 3-letter ISO code' })
  currency?: string;

  @ApiPropertyOptional({ example: 'Rent for August' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  narration?: string;

  @ApiPropertyOptional({
    description:
      'Optional caller-supplied ledger reference. Must be globally unique; a repeat is rejected as a duplicate.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;
}
