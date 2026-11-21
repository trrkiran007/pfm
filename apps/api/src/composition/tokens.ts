// DI tokens. NestJS code always uses @Inject(TOKEN): no reliance on emitted decorator metadata,
// so tsx and Vitest (esbuild) run the app unchanged (docs/iterations/I0.md).
export const READINESS_PROBE = Symbol('READINESS_PROBE');
export const APP_INFO = Symbol('APP_INFO');
export const CLOCK = Symbol('CLOCK');

export interface ReadinessProbe {
  database(): Promise<boolean>;
  redis(): Promise<boolean>;
}

export interface AppInfo {
  service: string;
  version: string;
  minClientVersion: string;
}
