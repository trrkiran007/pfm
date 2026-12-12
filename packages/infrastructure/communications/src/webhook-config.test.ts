import { describe, expect, it } from 'vitest';
import { messagingWebhookConfig } from './webhook-config';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018, OQ-333): the webhook settings of the API. A provider's webhook is enabled when its settings
 * are present; outside development and test a provider chosen for sending without its webhook settings refuses to start, naming
 * the setting only (never a value). Synthetic values only.
 */
const SECRET = 'synthetic-webhook-secret-value';

describe('OQ-333 messagingWebhookConfig', () => {
  it('ADR-0018: in development and test nothing is required; no settings means both webhooks are off (404)', () => {
    expect(messagingWebhookConfig({ nodeEnv: 'test' })).toEqual({ touchbaze: null, ses: null });
  });

  it('COM-15: the Touchbaze webhook takes the secret, the header (lower-cased, default x-touchbaze-signature) and the algorithm', () => {
    expect(messagingWebhookConfig({ nodeEnv: 'test', touchbaze: { secret: SECRET } }).touchbaze).toEqual({
      secret: SECRET,
      header: 'x-touchbaze-signature',
      algorithm: 'sha256',
    });
    expect(
      messagingWebhookConfig({
        nodeEnv: 'test',
        touchbaze: { secret: SECRET, header: 'X-Signature', algorithm: 'sha512' },
      }).touchbaze,
    ).toEqual({ secret: SECRET, header: 'x-signature', algorithm: 'sha512' });
  });

  it('COM-07: the SES webhook takes the region (or SES_REGION), the topic, the replay window (default 3600 s) and the trust anchors', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----';
    expect(
      messagingWebhookConfig({
        nodeEnv: 'test',
        ses: {
          sesRegion: 'ap-south-1',
          topicArn: 'arn:aws:sns:ap-south-1:000000000000:t',
          trustAnchorsPem: `${pem}\\n${pem}`,
        },
      }).ses,
    ).toEqual({
      region: 'ap-south-1',
      topicArn: 'arn:aws:sns:ap-south-1:000000000000:t',
      maxAgeSeconds: 3600,
      trustAnchorsPem: [`${pem}\n`, `${pem}\n`],
    });
    expect(
      messagingWebhookConfig({ nodeEnv: 'test', ses: { region: 'eu-west-1', sesRegion: 'ap-south-1' } }).ses,
    ).toBeNull();
  });

  it.each(['production', 'staging'])(
    'OQ-333: in %s a chosen provider without its webhook settings refuses to start, naming the setting only',
    (nodeEnv) => {
      expect(() => messagingWebhookConfig({ nodeEnv, whatsappProvider: 'touchbaze' })).toThrow(
        /TOUCHBAZE_WEBHOOK_SECRET/,
      );
      expect(() => messagingWebhookConfig({ nodeEnv, emailProvider: 'ses', ses: { sesRegion: 'ap-south-1' } })).toThrow(
        /SES_SNS_TOPIC_ARN/,
      );
      const err = (() => {
        try {
          messagingWebhookConfig({ nodeEnv, emailProvider: 'ses', ses: { topicArn: SECRET } });
          return null;
        } catch (e) {
          return e as Error;
        }
      })();
      expect(err?.message).toMatch(/SES_SNS_REGION/);
      expect(err?.message).not.toContain(SECRET);
    },
  );

  it('OQ-333: outside development and test a provider not chosen (none, smtp, or unset) needs no webhook settings', () => {
    expect(messagingWebhookConfig({ nodeEnv: 'production', emailProvider: 'smtp', whatsappProvider: 'none' })).toEqual({
      touchbaze: null,
      ses: null,
    });
  });

  it('OQ-333: a replay window outside 60 to 86400 seconds is refused', () => {
    expect(() =>
      messagingWebhookConfig({
        nodeEnv: 'test',
        ses: { region: 'ap-south-1', topicArn: 'arn:aws:sns:ap-south-1:000000000000:t', maxAgeSeconds: 10 },
      }),
    ).toThrow(/SES_SNS_MAX_AGE_SECONDS/);
  });
});
