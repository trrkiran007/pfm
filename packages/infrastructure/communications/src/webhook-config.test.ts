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
      // A15 (R30 / OQ-376, OQ-377): in development and test v1 is accepted; open/click tracking is off unless configured.
      acceptSignatureV1: true,
      openClickAsRead: false,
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

  // A15 (R29 m5): "or unset" left the title: outside development and test an unset provider now refuses to start (tested below).
  it('OQ-333: outside development and test a provider not chosen (none or smtp) needs no webhook settings', () => {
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

describe('OQ-333 messagingWebhookConfig bounds (contract-tester additions, slice 4)', () => {
  const ses = (maxAgeSeconds: number) => ({
    nodeEnv: 'test',
    ses: { region: 'ap-south-1', topicArn: 'arn:aws:sns:ap-south-1:000000000000:t', maxAgeSeconds },
  });

  it('OQ-333: the replay window bounds are inclusive (60 and 86400 accepted; 59, 86401 and fractions refused)', () => {
    expect(messagingWebhookConfig(ses(60)).ses?.maxAgeSeconds).toBe(60);
    expect(messagingWebhookConfig(ses(86_400)).ses?.maxAgeSeconds).toBe(86_400);
    for (const bad of [59, 86_401, 600.5])
      expect(() => messagingWebhookConfig(ses(bad)), String(bad)).toThrow(/SES_SNS_MAX_AGE_SECONDS/);
  });
});

describe('COM-07 trust anchors from a single-line environment value (contract-tester additions, slice 4)', () => {
  it('COM-07: literal \\n sequences inside one PEM become line breaks (a PEM X509Certificate can parse)', () => {
    const oneLine = '-----BEGIN CERTIFICATE-----\\nAAAA\\nBBBB\\n-----END CERTIFICATE-----';
    expect(
      messagingWebhookConfig({
        nodeEnv: 'test',
        ses: { region: 'ap-south-1', topicArn: 'arn:aws:sns:ap-south-1:000000000000:t', trustAnchorsPem: oneLine },
      }).ses?.trustAnchorsPem,
    ).toEqual(['-----BEGIN CERTIFICATE-----\nAAAA\nBBBB\n-----END CERTIFICATE-----\n']);
  });
});

const LONG_SECRET = 'synthetic-touchbaze-webhook-secret-0123456789';
const SES_OK = { region: 'ap-south-1', topicArn: 'arn:aws:sns:ap-south-1:000000000000:t' };

describe('R29 m5 outside development and test the providers are named explicitly', () => {
  it.each(['production', 'staging'])(
    'R29 m5: in %s an unset or fake provider refuses to start; none is a valid choice',
    (nodeEnv) => {
      expect(() => messagingWebhookConfig({ nodeEnv, whatsappProvider: 'none' })).toThrow(/MESSAGING_EMAIL_PROVIDER/);
      expect(() => messagingWebhookConfig({ nodeEnv, emailProvider: 'none' })).toThrow(/MESSAGING_WHATSAPP_PROVIDER/);
      expect(() => messagingWebhookConfig({ nodeEnv, emailProvider: 'fake', whatsappProvider: 'none' })).toThrow(
        /fake/,
      );
      expect(messagingWebhookConfig({ nodeEnv, emailProvider: 'none', whatsappProvider: 'none' })).toEqual({
        touchbaze: null,
        ses: null,
      });
    },
  );
});

describe('R29 m6 / OQ-378 the Touchbaze webhook secret', () => {
  it('R29 m6: outside development and test the secret (and a previous one) must be at least 32 bytes', () => {
    const base = { nodeEnv: 'production', emailProvider: 'none', whatsappProvider: 'touchbaze' };
    expect(() => messagingWebhookConfig({ ...base, touchbaze: { secret: 'short-secret' } })).toThrow(
      /TOUCHBAZE_WEBHOOK_SECRET must be at least 32 bytes/,
    );
    expect(() =>
      messagingWebhookConfig({ ...base, touchbaze: { secret: LONG_SECRET, previousSecret: 'short' } }),
    ).toThrow(/TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS must be at least 32 bytes/);
    expect(
      messagingWebhookConfig({ ...base, touchbaze: { secret: LONG_SECRET, previousSecret: `${LONG_SECRET}-old` } })
        .touchbaze,
    ).toEqual({
      secret: LONG_SECRET,
      previousSecret: `${LONG_SECRET}-old`,
      header: 'x-touchbaze-signature',
      algorithm: 'sha256',
    });
  });
});

describe('R30 / OQ-377 production refuses a disabled TLS check and SignatureVersion 1 by default', () => {
  const prod = { nodeEnv: 'production', emailProvider: 'ses', whatsappProvider: 'none', ses: SES_OK };

  it('OQ-377: NODE_TLS_REJECT_UNAUTHORIZED=0 refuses to start outside development and test (allowed locally)', () => {
    expect(() => messagingWebhookConfig({ ...prod, tlsRejectUnauthorized: '0' })).toThrow(
      /NODE_TLS_REJECT_UNAUTHORIZED/,
    );
    expect(messagingWebhookConfig({ nodeEnv: 'test', tlsRejectUnauthorized: '0' })).toEqual({
      touchbaze: null,
      ses: null,
    });
  });

  it('OQ-377: SignatureVersion 1 is refused in production unless the setting accepts it', () => {
    expect(messagingWebhookConfig(prod).ses?.acceptSignatureV1).toBe(false);
    expect(
      messagingWebhookConfig({ ...prod, ses: { ...SES_OK, acceptSignatureV1: true } }).ses?.acceptSignatureV1,
    ).toBe(true);
    expect(messagingWebhookConfig({ nodeEnv: 'test', ses: SES_OK }).ses?.acceptSignatureV1).toBe(true);
  });
});

describe('R30 / OQ-376 SES open and click tracking is off at launch', () => {
  it('OQ-376: open/click events count as read only when SES_OPEN_CLICK_TRACKING is on', () => {
    expect(messagingWebhookConfig({ nodeEnv: 'test', ses: SES_OK }).ses?.openClickAsRead).toBe(false);
    expect(
      messagingWebhookConfig({ nodeEnv: 'test', ses: { ...SES_OK, openClickTracking: true } }).ses?.openClickAsRead,
    ).toBe(true);
  });
});

describe('ADR-0018 the SNS region has an AWS region shape (tester observation)', () => {
  it('ADR-0018: a region that is not an AWS region shape refuses to start, in every environment', () => {
    for (const region of ['evil.s3', 'ap-south', 'AP-SOUTH-1'])
      expect(() => messagingWebhookConfig({ nodeEnv: 'test', ses: { ...SES_OK, region } }), region).toThrow(
        /SES_SNS_REGION/,
      );
  });
});
