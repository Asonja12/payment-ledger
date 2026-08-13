import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsPositive,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export class WithdrawDto {
  @ApiProperty({
    description:
      'Amount the recipient receives, in minor units. The withdrawal fee is charged on top and debited from the wallet as well.',
    example: 500_000,
    minimum: 1,
  })
  @IsInt({ message: 'amount must be an integer number of minor units (kobo)' })
  @IsPositive()
  amount!: number;

  @ApiPropertyOptional({ example: 'NGN', default: 'NGN' })
  @IsOptional()
  @Matches(/^[A-Za-z]{3}$/, { message: 'currency must be a 3-letter ISO code' })
  currency?: string;

  @ApiProperty({ example: '058', description: 'Provider bank code (GTBank is 058).' })
  @IsString()
  @MinLength(3)
  @MaxLength(10)
  bankCode!: string;

  @ApiProperty({ example: '0123456789', description: '10-digit NUBAN.' })
  @Matches(/^\d{10}$/, { message: 'accountNumber must be a 10-digit NUBAN' })
  accountNumber!: string;

  @ApiProperty({ example: 'Ada Lovelace' })
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  accountName!: string;

  @ApiPropertyOptional({ example: 'Payout for August' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  narration?: string;

  @ApiPropertyOptional({ enum: ['paystack', 'flutterwave'] })
  @IsOptional()
  @IsIn(['paystack', 'flutterwave'])
  provider?: 'paystack' | 'flutterwave';
}
