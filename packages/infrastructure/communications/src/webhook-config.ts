import { isAwsRegion, type SesSnsWebhookConfig, type TouchbazeWebhookConfig } from './webhooks';

/** The API's provider-webhook settings (from the environment; the Touchbaze secret from the vault in a deployed environment). */
export interface MessagingWebhookSettings {
  readonly nodeEnv: string;
  readonly emailProvider?: string | undefined;
  readonly whatsappProvider?: string | undefined;
  /** R30 / OQ-377: NODE_TLS_REJECT_UNAUTHORIZED as the process sees it ('0' disables TLS verification). */
  readonly tlsRejectUnauthorized?: string | undefined;
  readonly touchbaze?:
    | {
        readonly secret?: string | undefined;
        /** R29 m6 / OQ-378: TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS, accepted during a rotation. */
        readonly previousSecret?: string | undefined;
        readonly header?: string | undefined;
        readonly algorithm?: 'sha256' | 'sha512' | undefined;
      }
    | undefined;
  readonly ses?:
    | {
        /** SES_SNS_REGION; SES_REGION when unset. */
        readonly region?: string | undefined;
        readonly sesRegion?: string | undefined;
        readonly topicArn?: string | undefined;
        readonly maxAgeSeconds?: number | undefined;
        /** One or more PEM certificates; a literal `\n` stands for a line break (single-line environment values). */
        readonly trustAnchorsPem?: string | undefined;
        /** R30 / OQ-377: SES_SNS_ACCEPT_SIGNATURE_V1 (default: accepted in development and test only). */
        readonly acceptSignatureV1?: boolean | undefined;
        /** R30 / OQ-376: SES_OPEN_CLICK_TRACKING (default off: open and click events are ignored). */
        readonly openClickTracking?: boolean | undefined;
      }
    | undefined;
}

const DEFAULT_HEADER = 'x-touchbaze-signature';
const DEFAULT_MAX_AGE_SECONDS = 3600;
const present = (v: string | undefined): v is string => v !== undefined && v.trim() !== '';
/** R29 m6: the least length of a Touchbaze webhook secret outside development and test (bytes). */
const MIN_SECRET_BYTES = 32;

function anchorsOf(raw: string | undefined): string[] {
  if (!present(raw)) return [];
  const text = raw.replace(/\\n/g, '\n');
  return (text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []).map((c) => `${c}\n`);
}

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018, OQ-333): the webhook readers' settings. A provider's webhook is enabled when its settings
 * are present (else its route answers 404). Outside development and test, a provider chosen for sending (MESSAGING_*_PROVIDER)
 * without its webhook settings refuses to start, naming the setting only (never a value): status callbacks of a live provider are
 * never silently dropped.
 */
export function messagingWebhookConfig(s: MessagingWebhookSettings): {
  readonly touchbaze: TouchbazeWebhookConfig | null;
  readonly ses: SesSnsWebhookConfig | null;
} {
  const local = s.nodeEnv === 'development' || s.nodeEnv === 'test';
  const t = s.touchbaze ?? {};
  const e = s.ses ?? {};
  const region = present(e.region) ? e.region : present(e.sesRegion) ? e.sesRegion : undefined;
  if (!local && s.whatsappProvider === 'touchbaze' && !present(t.secret))
    throw new Error('TOUCHBAZE_WEBHOOK_SECRET must be configured when MESSAGING_WHATSAPP_PROVIDER is touchbaze');
  if (!local && s.emailProvider === 'ses') {
    if (!region)
      throw new Error('SES_SNS_REGION (or SES_REGION) must be configured when MESSAGING_EMAIL_PROVIDER is ses');
    if (!present(e.topicArn))
      throw new Error('SES_SNS_TOPIC_ARN must be configured when MESSAGING_EMAIL_PROVIDER is ses');
  }
  if (!local) {
    // R29 m5 (as slice 3 m5): the providers are named explicitly; `none` is a valid choice; the fakes are refused.
    if (!present(s.emailProvider))
      throw new Error('MESSAGING_EMAIL_PROVIDER must be set outside development and test (ses, smtp or none)');
    if (!present(s.whatsappProvider))
      throw new Error('MESSAGING_WHATSAPP_PROVIDER must be set outside development and test (touchbaze or none)');
    if (s.emailProvider === 'fake' || s.whatsappProvider === 'fake')
      throw new Error('the fake messaging providers are refused outside development and test');
    // R30 / OQ-377: certificate checks cannot be switched off for the process.
    if (s.tlsRejectUnauthorized === '0')
      throw new Error('NODE_TLS_REJECT_UNAUTHORIZED=0 is refused outside development and test');
    // R29 m6: a guessable secret is refused.
    if (present(t.secret) && Buffer.byteLength(t.secret) < MIN_SECRET_BYTES)
      throw new Error(`TOUCHBAZE_WEBHOOK_SECRET must be at least ${MIN_SECRET_BYTES} bytes`);
    if (present(t.previousSecret) && Buffer.byteLength(t.previousSecret) < MIN_SECRET_BYTES)
      throw new Error(`TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS must be at least ${MIN_SECRET_BYTES} bytes`);
  }
  if (region && !isAwsRegion(region))
    throw new Error('SES_SNS_REGION (or SES_REGION) must be an AWS region such as ap-south-1');
  const maxAgeSeconds = e.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 60 || maxAgeSeconds > 86_400)
    throw new Error('SES_SNS_MAX_AGE_SECONDS must be an integer from 60 to 86400');
  return {
    touchbaze: present(t.secret)
      ? {
          secret: t.secret,
          ...(present(t.previousSecret) ? { previousSecret: t.previousSecret } : {}),
          header: (present(t.header) ? t.header : DEFAULT_HEADER).toLowerCase(),
          algorithm: t.algorithm ?? 'sha256',
        }
      : null,
    ses:
      region && present(e.topicArn)
        ? {
            region,
            topicArn: e.topicArn,
            maxAgeSeconds,
            trustAnchorsPem: anchorsOf(e.trustAnchorsPem),
            acceptSignatureV1: e.acceptSignatureV1 ?? local,
            openClickAsRead: e.openClickTracking ?? false,
          }
        : null,
  };
}
