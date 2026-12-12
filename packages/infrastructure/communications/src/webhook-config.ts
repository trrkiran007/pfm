import type { SesSnsWebhookConfig, TouchbazeWebhookConfig } from './webhooks';

/** The API's provider-webhook settings (from the environment; the Touchbaze secret from the vault in a deployed environment). */
export interface MessagingWebhookSettings {
  readonly nodeEnv: string;
  readonly emailProvider?: string | undefined;
  readonly whatsappProvider?: string | undefined;
  readonly touchbaze?:
    | {
        readonly secret?: string | undefined;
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
      }
    | undefined;
}

const DEFAULT_HEADER = 'x-touchbaze-signature';
const DEFAULT_MAX_AGE_SECONDS = 3600;
const present = (v: string | undefined): v is string => v !== undefined && v.trim() !== '';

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
  const maxAgeSeconds = e.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 60 || maxAgeSeconds > 86_400)
    throw new Error('SES_SNS_MAX_AGE_SECONDS must be an integer from 60 to 86400');
  return {
    touchbaze: present(t.secret)
      ? {
          secret: t.secret,
          header: (present(t.header) ? t.header : DEFAULT_HEADER).toLowerCase(),
          algorithm: t.algorithm ?? 'sha256',
        }
      : null,
    ses:
      region && present(e.topicArn)
        ? { region, topicArn: e.topicArn, maxAgeSeconds, trustAnchorsPem: anchorsOf(e.trustAnchorsPem) }
        : null,
  };
}
