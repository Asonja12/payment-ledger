import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsISO8601,
  IsOptional,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class ListTransactionsDto {
  @ApiPropertyOptional({ example: 'NGN' })
  @IsOptional()
  @Matches(/^[A-Za-z]{3}$/, { message: 'currency must be a 3-letter ISO code' })
  currency?: string;

  @ApiPropertyOptional({ default: 25, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({
    description: 'From `pageInfo.nextCursor`. Supply both cursor fields together.',
  })
  @IsOptional()
  @IsISO8601()
  cursorCreatedAt?: string;

  @ApiPropertyOptional({ description: 'From `pageInfo.nextCursor`.' })
  @IsOptional()
  @IsUUID()
  cursorId?: string;
}
