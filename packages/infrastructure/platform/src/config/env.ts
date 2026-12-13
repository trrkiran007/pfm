import { z } from 'zod';

/** Runtime configuration, parsed once in each composition root. Secrets come from the vault in staging/production. */
export const EnvSchema = z.object({
  /** Required (I1 review M4): development fallbacks for secrets apply only when explicitly 'development'/'test'. */
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  SERVICE_VERSION: z.string().default('0.1.0'),
  DATABASE_URL: z.string().url(),
  DATABASE_SYSTEM_URL: z.string().url().optional(),
  DATABASE_MIGRATOR_URL: z.string().url().optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** B2: how long a request waits for a pooled connection before failing (ms). */
  DATABASE_POOL_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(10_000),
  REDIS_URL: z.string().url(),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  MIN_CLIENT_VERSION: z
    .string()
    .regex(/^\d+\.\d+\.\d+$/)
    .default('0.0.0'),
  OTEL_EXPORTER_OTLP_ENDPOINT: z
    .string()
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),
  SENTRY_DSN: z
    .string()
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),
  REDIS_READY_TIMEOUT_MS: z.coerce.number().int().min(0).default(5_000),
  /** Ed25519 PKCS8 PEM for access tokens (ADR-0013). Vault in staging/production. */
  AUTH_JWT_PRIVATE_KEY: z.string().optional(),
  AUTH_JWT_KEY_ID: z.string().default('dev-1'),
  /** HMAC pepper for OTP codes and identifiers (ADR-0013). */
  AUTH_OTP_PEPPER: z.string().min(16).optional(),
  /** Base64 32-byte key-encryption key for audit PII (ADR-0014). */
  AUDIT_KEK: z.string().optional(),
  /** RWA-01: base64 32-byte key-encryption key for collecting-entity bank details (ADR-0014 pattern). Vault outside development. */
  RECEIVABLES_KEK: z.string().optional(),
  /** Base64 32-byte key for encrypting TOTP secrets at rest (IAM-08). */
  MFA_SECRET_KEY: z.string().optional(),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('ap-south-1'),
  S3_BUCKET: z.string().default('propsquare-local'),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  /** CLAUDE.md section 11: SSE-S3 for stored documents. Required by the production bucket policy; off for the local store. */
  /** I5 slice 0 fix F6: optional (OQ-109 is open); empty means unset; the adapters send only AES256. */
  S3_SERVER_SIDE_ENCRYPTION: z
    .enum(['AES256'])
    .optional()
    .or(z.literal('').transform(() => undefined)),
  /** m13 (fix 3, OQ-77): the web app's origin; signed-in deep links in documents are built on it (no trailing slash). */
  WEB_BASE_URL: z.string().url().default('http://localhost:3001'),
  /** Browser origins allowed to call the API (web client). Comma-separated. */
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:3001')
    .transform((v) =>
      v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  /** m4: join codes that answer nothing, per user per hour, before 429 (residency policy default). */
  RESIDENCY_JOIN_MISSES_PER_HOUR: z.coerce.number().int().min(1).max(10_000).default(10),
  /** m5: family invitations per unit per 24 hours, before 429 (residency policy default). */
  RESIDENCY_FAMILY_INVITES_PER_UNIT_PER_DAY: z.coerce.number().int().min(1).max(10_000).default(10),
  OUTBOX_RELAY_INTERVAL_MS: z.coerce.number().int().min(50).default(500),
  OUTBOX_RELAY_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
  /**
   * Comma-separated context schemas whose outbox the relay drains. Every context whose events a worker consumer
   * reads must be listed; the worker refuses to start otherwise (m6).
   */
  OUTBOX_SCHEMAS: z
    .string()
    .default('tenancy,identity,property_registry,residency,bookings,receivables,communications')
    .transform((s) =>
      s
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  /** ADR-0007: how long an Idempotency-Key stays claimed. A key used after this may be reused as new. */
  IDEMPOTENCY_RETENTION_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(24 * 366)
    .default(24),
  /** ADR-0006: how often each worker replica checks for due scheduled slots (duplicates are deduplicated by job id). */
  SCHEDULER_TICK_MS: z.coerce.number().int().min(1_000).max(600_000).default(15_000),
  /** BKG-10: how often each replica's scheduler runs the reminder dispatcher, per tenant. Must be >= SCHEDULER_TICK_MS. */
  BOOKINGS_REMINDER_INTERVAL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
  /** BKG-04: how often the stale-hold sweep runs, per tenant. Must be >= SCHEDULER_TICK_MS. */
  BOOKINGS_HOLD_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
  /** Rows per claim of the bookings scheduled jobs, so one tick never holds a long transaction (NFR-02). */
  BOOKINGS_JOB_BATCH_SIZE: z.coerce.number().int().min(1).max(1_000).default(100),
  /** m2: how often each replica's scheduler purges expired bookings idempotency keys, per tenant. */
  IDEMPOTENCY_PURGE_INTERVAL_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(3_600_000),
  /** BIL-06: how often the invoice-run scheduler checks for due properties (a property is due from its invoice day). */
  RUN_SCHEDULE_INTERVAL_MS: z.coerce.number().int().min(1_000).max(86_400_000).default(3_600_000),
  /** BIL-05: how often runs stuck in posting are asked again (the stale-posting sweep). */
  RUN_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1_000).max(86_400_000).default(900_000),
  /** BIL-05: a run still posting after this long without an update is stuck and is swept. */
  RUN_STALE_AFTER_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(1_800_000),
  /** R-01: how often the nightly reconciliation runs (it never corrects a value; it records findings). */
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(60_000).max(604_800_000).default(86_400_000),
  /**
   * I5 slice 4 fix (architect m14, OQ-101): the payment gateway adapter, `fake` or `razorpay`. Unset means the fake in development
   * and test; elsewhere `razorpay` (the composition roots refuse `fake` outside development and test at startup).
   */
  PAYMENT_GATEWAY: z.enum(['fake', 'razorpay']).optional(),
  /**
   * I7 slice 3 (COM-01, COM-15, ADR-0018): the worker's email and WhatsApp providers. Unset: the fakes in development and test, and
   * fail closed elsewhere (`not_configured`); `fake` is refused outside development and test. Credentials come from the vault.
   */
  MESSAGING_EMAIL_PROVIDER: z.enum(['fake', 'ses', 'smtp', 'none']).optional(),
  MESSAGING_WHATSAPP_PROVIDER: z.enum(['fake', 'touchbaze', 'none']).optional(),
  /** ADR-0018: concurrent calls per provider per worker. */
  MESSAGING_PROVIDER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  /**
   * OQ-389 (R32): outside development and test the API refuses to start with MESSAGING_EMAIL_PROVIDER=none unless this says the
   * email OTP is knowingly disabled (sign-in by email then fails closed).
   */
  MESSAGING_EMAIL_OTP_DISABLED: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  /**
   * R32 m7: the dedicated key of the secret-message destination HMAC (base64, at least 32 bytes; from the vault). Required outside
   * development and test; there the composition derives version 1 from the OTP pepper. The version is stored with each row.
   */
  COMMUNICATIONS_DESTINATION_HMAC_KEY: z.string().optional(),
  COMMUNICATIONS_DESTINATION_HMAC_KEY_VERSION: z.coerce.number().int().min(1).max(1000).default(1),
  SES_REGION: z.string().optional(),
  SES_FROM_ADDRESS: z.string().optional(),
  SES_CONFIGURATION_SET: z.string().optional(),
  SES_ACCESS_KEY_ID: z.string().optional(),
  SES_SECRET_ACCESS_KEY: z.string().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  SMTP_SECURE: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  SMTP_USERNAME: z.string().optional(),
  SMTP_CREDENTIAL: z.string().optional(),
  SMTP_FROM_ADDRESS: z.string().optional(),
  SMTP_HELO_NAME: z.string().optional(),
  TOUCHBAZE_BASE_URL: z.string().url().optional(),
  TOUCHBAZE_API_KEY: z.string().optional(),
  /**
   * I7 slice 4 (COM-07, COM-15, ADR-0018, OQ-333): the API's provider status webhooks. A provider's webhook is served when its
   * settings are present; outside development and test a chosen provider without them refuses to start (the composition checks).
   */
  TOUCHBAZE_WEBHOOK_SECRET: z.string().optional(),
  TOUCHBAZE_WEBHOOK_SIGNATURE_HEADER: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,64}$/)
    .optional(),
  TOUCHBAZE_WEBHOOK_SIGNATURE_ALGORITHM: z.enum(['sha256', 'sha512']).optional(),
  SES_SNS_REGION: z.string().optional(),
  SES_SNS_TOPIC_ARN: z.string().optional(),
  SES_SNS_MAX_AGE_SECONDS: z.coerce.number().int().min(60).max(86_400).optional(),
  SES_SNS_TRUST_ANCHORS_PEM: z.string().optional(),
  // I7 slice 4 fix (R29 m6, R30 / OQ-376, OQ-377, OQ-378): rotation, SNS signature version 1, open/click as read, the TLS switch.
  TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS: z.string().optional(),
  SES_SNS_ACCEPT_SIGNATURE_V1: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  SES_OPEN_CLICK_TRACKING: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  NODE_TLS_REJECT_UNAUTHORIZED: z.string().optional(),
  /** BR-COM-04 / ADR-0018: the delivery sweep (retries due, queued messages whose event was lost). */
  COMMUNICATIONS_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1000).default(60_000),
  /** I5 slice 4 fix (OQ-141): how often online orders past their window are asked of the gateway, per tenant. */
  ONLINE_ORDER_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1_000).max(86_400_000).default(300_000),
  /**
   * I6 slice 7 fix F3 (BR-BKG-06, OQ-219): how long a booking or a quote waits for Receivables' AccountStanding before the standing
   * is unavailable (consumers are then refused, fail closed). The database read is cancelled just under it.
   */
  BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(2_000),
});
export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    // Report variable names only, never values (they may be secrets).
    const names = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid environment configuration: ${names}`);
  }
  return parsed.data;
}
