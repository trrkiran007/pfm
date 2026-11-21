import { Module, type DynamicModule } from '@nestjs/common';
import type { Clock } from '@propsquare/shared-kernel';
import { APP_INFO, CLOCK, READINESS_PROBE, type AppInfo, type ReadinessProbe } from './composition/tokens';
import { HealthController } from './health/health.controller';

export interface AppDependencies {
  readiness: ReadinessProbe;
  info: AppInfo;
  clock: Clock;
}

/** Root module. Context modules (tenancy, identity, …) are added here from I1, each a thin presentation layer. */
@Module({})
export class AppModule {
  static forRoot(deps: AppDependencies): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController],
      providers: [
        { provide: READINESS_PROBE, useValue: deps.readiness },
        { provide: APP_INFO, useValue: deps.info },
        { provide: CLOCK, useValue: deps.clock },
      ],
    };
  }
}
