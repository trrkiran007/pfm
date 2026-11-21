import { z } from './zod';

export const HealthResponseSchema = z
  .object({
    status: z.literal('ok'),
    service: z.string().openapi({ example: 'propsquare-api' }),
    version: z.string().openapi({ example: '0.1.0' }),
    time: z.string().datetime().openapi({ description: 'Server time, ISO 8601 UTC.' }),
  })
  .openapi('HealthResponse');
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const DependencyStatusSchema = z.enum(['up', 'down']).openapi('DependencyStatus');

export const ReadinessResponseSchema = z
  .object({
    status: z.enum(['ready', 'not_ready']),
    checks: z.object({
      database: DependencyStatusSchema,
      redis: DependencyStatusSchema,
    }),
  })
  .openapi('ReadinessResponse');
export type ReadinessResponse = z.infer<typeof ReadinessResponseSchema>;
