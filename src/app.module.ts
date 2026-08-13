import { MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';

import { AdminModule } from './admin/admin.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter';
import { ResponseEnvelopeInterceptor } from './common/interceptors/response-envelope.interceptor';
import { RequestContextMiddleware } from './common/middleware/request-context.middleware';
import { AppConfigModule } from './config/config.module';
import { APP_CONFIG, type AppConfig } from './config/app-config';
import { DatabaseModule } from './database/database.module';
import { FundingModule } from './funding/funding.module';
import { HealthModule } from './health/health.module';
import { IdempotencyModule } from './idempotency/idempotency.module';
import { LedgerModule } from './ledger/ledger.module';
import { PaymentsModule } from './payments/payments.module';
import { ReconciliationModule } from './reconciliation/reconciliation.module';
import { TransfersModule } from './transfers/transfers.module';
import { UsersModule } from './users/users.module';
import { WalletsModule } from './wallets/wallets.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { WithdrawalsModule } from './withdrawals/withdrawals.module';

@Module({
  imports: [
    AppConfigModule,
    DatabaseModule,
    AuditModule,
    IdempotencyModule,
    ThrottlerModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => ({
        throttlers: [
          { name: 'default', ttl: config.THROTTLE_TTL_MS, limit: config.THROTTLE_LIMIT },
          // Applied by name via @Throttle on the webhook controller.
          {
            name: 'webhook',
            ttl: config.THROTTLE_TTL_MS,
            limit: config.THROTTLE_WEBHOOK_LIMIT,
          },
        ],
      }),
    }),

    UsersModule,
    AuthModule,
    LedgerModule,
    WalletsModule,
    PaymentsModule,
    FundingModule,
    TransfersModule,
    WithdrawalsModule,
    WebhooksModule,
    ReconciliationModule,
    AdminModule,
    HealthModule,
  ],
  providers: [
    // Order matters: the throttler runs before authentication so that an
    // unauthenticated flood is rejected without ever reaching token
    // verification, which is the expensive part.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_INTERCEPTOR, useClass: ResponseEnvelopeInterceptor },
  ],
})
export class AppModule implements NestModule {
  /**
   * The request context has to be established before anything else runs —
   * guards, interceptors, the exception filter and every audit write read from
   * it — which is why it is middleware rather than an interceptor. Interceptors
   * run after guards, and a 401 from the auth guard would then have no request
   * id to report.
   */
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }
}
