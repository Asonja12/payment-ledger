import { Global, Module } from '@nestjs/common';
import { ConfigModule as NestConfigModule } from '@nestjs/config';

import { APP_CONFIG, loadAppConfig } from './app-config';

/**
 * Loads `.env` into `process.env` (via @nestjs/config), then parses it once
 * into a validated, frozen `AppConfig` published under the `APP_CONFIG` token.
 *
 * Consumers inject the typed object rather than `ConfigService.get('SOME_KEY')`,
 * so a typo is a compile error instead of an `undefined` at runtime.
 */
@Global()
@Module({
  imports: [
    NestConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      envFilePath: ['.env.local', '.env'],
    }),
  ],
  providers: [
    {
      provide: APP_CONFIG,
      useFactory: () => loadAppConfig(),
    },
  ],
  exports: [APP_CONFIG],
})
export class AppConfigModule {}
