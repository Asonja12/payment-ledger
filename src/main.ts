import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import helmet from 'helmet';

import { AppModule } from './app.module';
import { APP_CONFIG, type AppConfig } from './config/app-config';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, {
    // Keeps the untouched request bytes on `request.rawBody`. Webhook signature
    // verification needs the exact payload the provider signed — re-serialising
    // parsed JSON changes whitespace and key order, and every HMAC then fails.
    rawBody: true,
    logger: ['error', 'warn', 'log', 'debug'],
  });

  const config = app.get<AppConfig>(APP_CONFIG);
  const logger = new Logger('Bootstrap');

  app.use(helmet());
  app.enableCors({ origin: true, credentials: true });

  app.useGlobalPipes(
    new ValidationPipe({
      // Strips unknown properties, then rejects requests that sent any. On a
      // payments API, a silently ignored field is a client that thinks it set
      // something it did not.
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    }),
  );

  app.enableShutdownHooks();

  const swagger = new DocumentBuilder()
    .setTitle('Wallet & Ledger API')
    .setDescription(
      [
        'Wallet and transaction service backed by a double-entry ledger.',
        '',
        '**Amounts are always integers in the currency’s minor unit** — kobo for NGN.',
        '`500000` means ₦5,000.00. The API never accepts or returns a decimal amount.',
        '',
        'Money-moving endpoints require an `Idempotency-Key` header and are safe to retry.',
      ].join('\n'),
    )
    .setVersion('1.0')
    .addBearerAuth()
    .addTag('auth', 'Registration and tokens')
    .addTag('wallets', 'Balances and statements')
    .addTag('funding', 'Topping a wallet up through a provider')
    .addTag('transfers', 'Wallet-to-wallet movement')
    .addTag('withdrawals', 'Payouts to bank accounts')
    .addTag('ledger', 'Journal entries, trial balance and integrity checks')
    .addTag('webhooks', 'Provider callbacks')
    .build();

  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, swagger), {
    swaggerOptions: { persistAuthorization: true },
  });

  await app.listen(config.PORT, '0.0.0.0');

  logger.log(`Listening on http://localhost:${config.PORT}`);
  logger.log(`API documentation at http://localhost:${config.PORT}/docs`);
  logger.log(`Database driver: ${config.DB_DRIVER}`);
}

void bootstrap();
