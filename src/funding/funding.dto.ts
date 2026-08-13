import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsPositive,
  Matches,
  Min,
} from 'class-validator';

export class FundWalletDto {
  @ApiProperty({
    description:
      'Amount in minor units — kobo for NGN. 1000000 is ₦10,000.00.',
    example: 1_000_000,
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

  @ApiPropertyOptional({
    enum: ['paystack', 'flutterwave'],
    description: 'Defaults to the provider configured as PAYMENT_PROVIDER.',
  })
  @IsOptional()
  @IsIn(['paystack', 'flutterwave'])
  provider?: 'paystack' | 'flutterwave';

  @ApiPropertyOptional({
    description: 'Arbitrary key/value data echoed back on the webhook.',
  })
  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;
}
