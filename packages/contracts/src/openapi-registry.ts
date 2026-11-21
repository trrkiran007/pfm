import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { API_BASE_PATH, CLIENT_VERSION_HEADER, ErrorEnvelopeSchema, REQUEST_ID_HEADER } from './common';
import { HealthResponseSchema, ReadinessResponseSchema } from './health';
import { registerV1Routes } from './v1/routes';
import { z } from './zod';

/**
 * The OpenAPI document is generated from these registrations (API-03, NFR-17). Every endpoint a
 * context adds is registered here (or in a context registry merged here) — never written by hand.
 */
export function buildRegistry(): OpenAPIRegistry {
  const registry = new OpenAPIRegistry();

  registry.registerComponent('securitySchemes', 'bearerAuth', { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' });
  registry.register('ErrorEnvelope', ErrorEnvelopeSchema);

  const errorResponse = (description: string) => ({
    description,
    content: { 'application/json': { schema: ErrorEnvelopeSchema } },
  });

  const commonHeaders = z.object({
    [CLIENT_VERSION_HEADER]: z
      .string()
      .optional()
      .openapi({ description: 'Client semver (API-05).', example: '0.1.0' }),
    [REQUEST_ID_HEADER]: z.string().optional().openapi({ description: 'Correlation id; generated when absent.' }),
  });

  registry.registerPath({
    method: 'get',
    path: `${API_BASE_PATH}/health`,
    operationId: 'getHealth',
    tags: ['platform'],
    summary: 'Liveness probe',
    description:
      'Returns 200 while the process is running. No dependency checks; exempt from the client-version check.',
    responses: {
      200: { description: 'Alive', content: { 'application/json': { schema: HealthResponseSchema } } },
    },
  });

  registry.registerPath({
    method: 'get',
    path: `${API_BASE_PATH}/health/ready`,
    operationId: 'getReadiness',
    tags: ['platform'],
    summary: 'Readiness probe',
    request: { headers: commonHeaders },
    responses: {
      200: { description: 'Ready', content: { 'application/json': { schema: ReadinessResponseSchema } } },
      426: errorResponse('Client below the minimum supported version (CLIENT_UPDATE_REQUIRED).'),
      503: errorResponse('A dependency is unavailable (NOT_READY).'),
    },
  });

  registerV1Routes(registry);
  return registry;
}

export type OpenApiDocument = ReturnType<OpenApiGeneratorV31['generateDocument']>;

export function generateOpenApiDocument(version: string): OpenApiDocument {
  const generator = new OpenApiGeneratorV31(buildRegistry().definitions);
  return generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'PropSquare API',
      version,
      description:
        'Public, versioned API used by every PropSquare client (API-01). Generated from code; do not edit by hand.',
    },
    servers: [{ url: 'https://propsquare.app' }, { url: 'http://localhost:3000' }],
  });
}
