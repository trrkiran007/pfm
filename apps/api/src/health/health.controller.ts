import { Controller, Get, HttpStatus, Inject, Res } from '@nestjs/common';
import { Public } from '../http/decorators';
import { PlatformErrorCodes, type HealthResponse, type ReadinessResponse } from '@propsquare/contracts';
import type { Clock } from '@propsquare/shared-kernel';
import type { Response } from 'express';
import { ApiError } from '../http/api-error';
import { APP_INFO, CLOCK, READINESS_PROBE, type AppInfo, type ReadinessProbe } from '../composition/tokens';

@Public()
@Controller({ path: 'health', version: '1' })
export class HealthController {
  constructor(
    @Inject(READINESS_PROBE) private readonly probe: ReadinessProbe,
    @Inject(APP_INFO) private readonly info: AppInfo,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Liveness: no dependency checks (contract: getHealth). */
  @Get()
  health(): HealthResponse {
    return {
      status: 'ok',
      service: this.info.service,
      version: this.info.version,
      time: this.clock.now().toISOString(),
    };
  }

  /** Readiness: PostgreSQL and Redis reachable (contract: getReadiness). */
  @Get('ready')
  async ready(@Res({ passthrough: true }) res: Response): Promise<ReadinessResponse> {
    const [database, redis] = await Promise.all([this.probe.database(), this.probe.redis()]);
    const body: ReadinessResponse = {
      status: database && redis ? 'ready' : 'not_ready',
      checks: { database: database ? 'up' : 'down', redis: redis ? 'up' : 'down' },
    };
    if (body.status !== 'ready') {
      throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, PlatformErrorCodes.NOT_READY, 'A dependency is unavailable', [
        body.checks,
      ]);
    }
    res.status(HttpStatus.OK);
    return body;
  }
}
