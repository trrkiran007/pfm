import { z } from './zod';

/** API version this contract describes (API-05). Bumped only with a breaking change. */
export const API_VERSION = 'v1';
export const API_BASE_PATH = `/api/${API_VERSION}`;

/** Headers every client sends (API-05). */
export const CLIENT_VERSION_HEADER = 'x-client-version';
export const CLIENT_PLATFORM_HEADER = 'x-client-platform';
export const REQUEST_ID_HEADER = 'x-request-id';
export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
/** ADR-0007: a UUID or 16 to 128 safe characters. Enforced by the API before the use case runs. */
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.-]{16,128}$/;
export const IdempotencyKeyHeaderSchema = z
  .string()
  .regex(IDEMPOTENCY_KEY_RE, 'must be a UUID or 16 to 128 characters of letters, digits, "_", "." or "-"')
  .openapi({
    description:
      'Required on writes that create money or bookings (ADR-0007). Repeating the key returns the first response; the same key with another payload is 422 IDEMPOTENCY_KEY_REUSED.',
    example: '0193a1c2-7b4e-7c1d-9f00-1a2b3c4d5e6f',
  });

export const UuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'must be a lower-case UUID')
  .openapi({ format: 'uuid', example: '0193a1c2-7b4e-7c1d-9f00-1a2b3c4d5e6f' });

/** H-2: every id the API accepts is a UUID v7 (ADR-0004, ADR-0008). */
export const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const UuidV7Schema = z
  .string()
  .regex(UUID_V7_RE, 'must be a lower-case UUID v7')
  .openapi({ format: 'uuid', example: '0193a1c2-7b4e-7c1d-9f00-1a2b3c4d5e6f' });

/** Money on the wire: integer minor units as a string (safe beyond 2^53) + ISO currency (section 11). */
export const MoneySchema = z
  .object({
    amountMinor: z
      .string()
      .regex(/^-?\d+$/)
      .openapi({ example: '118000', description: 'Integer minor units (paise).' }),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .openapi({ example: 'INR' }),
  })
  .openapi('Money');

export const ErrorDetailSchema = z.record(z.unknown()).openapi('ErrorDetail');

/** Error envelope (section 11). `code` values are stable and documented. */
export const ErrorEnvelopeSchema = z
  .object({
    error: z.object({
      code: z.string().openapi({ example: 'BOOKING_SLOT_TAKEN' }),
      message: z.string(),
      details: z.array(ErrorDetailSchema),
      requestId: z.string(),
    }),
  })
  .openapi('ErrorEnvelope');
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;

/** Stable error codes known to the platform layer. Contexts add their own in their contract modules. */
export const PlatformErrorCodes = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  MODULE_DISABLED: 'MODULE_DISABLED',
  NOT_FOUND: 'NOT_FOUND',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  INVALID_STATE: 'INVALID_STATE',
  BUSINESS_RULE_VIOLATION: 'BUSINESS_RULE_VIOLATION',
  CLIENT_UPDATE_REQUIRED: 'CLIENT_UPDATE_REQUIRED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  RATE_LIMITED: 'RATE_LIMITED',
  NOT_READY: 'NOT_READY',
  INTERNAL: 'INTERNAL',
} as const;
export type PlatformErrorCode = (typeof PlatformErrorCodes)[keyof typeof PlatformErrorCodes];

/** Cursor pagination, connection style (section 11, GraphQL readiness). */
export const PageInfoSchema = z
  .object({
    nextCursor: z.string().nullable(),
    hasNextPage: z.boolean(),
  })
  .openapi('PageInfo');

export const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
  fields: z.string().optional().openapi({ description: 'Comma-separated field names to return (API-08).' }),
  include: z.string().optional().openapi({ description: 'Comma-separated relations to embed (API-08).' }),
});
