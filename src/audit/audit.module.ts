import { Global, Module } from '@nestjs/common';

import { AuditService } from './audit.service';

/**
 * Global: almost every module needs to write audit rows, and threading an
 * import through each of them adds noise without adding isolation — there is
 * exactly one audit trail and no plausible second implementation.
 */
@Global()
@Module({
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
