import type { EmailChannel, WhatsAppChannel } from '@propsquare/application-communications';
import {
  FakeEmailChannel,
  FakeWhatsAppChannel,
  NotConfiguredEmailChannel,
  NotConfiguredWhatsAppChannel,
} from './channels';
import { limitConcurrency, SesEmailChannel, SmtpEmailChannel, TouchbazeWhatsAppChannel } from './providers';

/** The worker's messaging settings (from the environment; the credentials from the vault in a deployed environment). */
export interface MessagingConfig {
  readonly nodeEnv: string;
  readonly emailProvider?: 'fake' | 'ses' | 'smtp' | 'none' | undefined;
  readonly whatsappProvider?: 'fake' | 'touchbaze' | 'none' | undefined;
  /** ADR-0018: concurrent calls per provider per worker (default 4). */
  readonly concurrency?: number | undefined;
  readonly ses?:
    | {
        readonly region?: string | undefined;
        readonly from?: string | undefined;
        readonly configurationSet?: string | undefined;
        readonly accessKeyId?: string | undefined;
        readonly secretAccessKey?: string | undefined;
      }
    | undefined;
  readonly smtp?:
    | {
        readonly host?: string | undefined;
        readonly port?: number | undefined;
        readonly secure?: boolean | undefined;
        readonly username?: string | undefined;
        readonly credential?: string | undefined;
        readonly from?: string | undefined;
        readonly heloName?: string | undefined;
      }
    | undefined;
  readonly touchbaze?: { readonly baseUrl?: string | undefined; readonly apiKey?: string | undefined } | undefined;
}

const required = (value: string | number | undefined, name: string): never | string | number => {
  if (value === undefined || value === '')
    throw new Error(`${name} must be configured for the chosen messaging provider`);
  return value;
};

/**
 * I7 slice 3 (COM-01, COM-15, ADR-0018): the email and WhatsApp adapters of the worker. Unset choices are the fakes in development
 * and test; elsewhere each choice must be set explicitly (R25 m5), and `none` fails closed (every send answers `not_configured`,
 * the message fails with that code); the fakes are refused outside development and test. A provider chosen without a setting refuses to start, naming the setting only (never a value).
 */
export function messagingChannels(c: MessagingConfig): {
  readonly email: EmailChannel;
  readonly whatsapp: WhatsAppChannel;
} {
  const local = c.nodeEnv === 'development' || c.nodeEnv === 'test';
  // R25 m5: outside development and test every provider is a deliberate choice (`none` included); nothing defaults.
  if (!local && c.emailProvider === undefined)
    throw new Error('MESSAGING_EMAIL_PROVIDER must be set outside development and test (ses, smtp or none)');
  if (!local && c.whatsappProvider === undefined)
    throw new Error('MESSAGING_WHATSAPP_PROVIDER must be set outside development and test (touchbaze or none)');
  const emailChoice = c.emailProvider ?? (local ? 'fake' : 'none');
  const whatsappChoice = c.whatsappProvider ?? (local ? 'fake' : 'none');
  if (!local && (emailChoice === 'fake' || whatsappChoice === 'fake'))
    throw new Error('the fake messaging providers are refused outside development and test');
  const max = c.concurrency ?? 4;

  let email: EmailChannel;
  if (emailChoice === 'fake') email = new FakeEmailChannel();
  else if (emailChoice === 'ses') {
    const s = c.ses ?? {};
    const region = required(s.region, 'SES_REGION') as string;
    const from = required(s.from, 'SES_FROM_ADDRESS') as string;
    const accessKeyId = required(s.accessKeyId, 'SES_ACCESS_KEY_ID') as string;
    const secretAccessKey = required(s.secretAccessKey, 'SES_SECRET_ACCESS_KEY') as string;
    email = limitConcurrency(
      new SesEmailChannel({
        region,
        from,
        configurationSet: s.configurationSet,
        credentials: { accessKeyId, secretAccessKey },
      }),
      max,
    );
  } else if (emailChoice === 'smtp') {
    const s = c.smtp ?? {};
    const host = required(s.host, 'SMTP_HOST') as string;
    const from = required(s.from, 'SMTP_FROM_ADDRESS') as string;
    const heloName = required(s.heloName, 'SMTP_HELO_NAME') as string;
    const secure = s.secure ?? false;
    email = limitConcurrency(
      new SmtpEmailChannel({
        host,
        port: s.port ?? (secure ? 465 : 587),
        secure,
        requireTls: !local,
        username: s.username,
        credential: s.credential,
        from,
        heloName,
      }),
      max,
    );
  } else email = new NotConfiguredEmailChannel();

  let whatsapp: WhatsAppChannel;
  if (whatsappChoice === 'fake') whatsapp = new FakeWhatsAppChannel();
  else if (whatsappChoice === 'touchbaze') {
    const t = c.touchbaze ?? {};
    const baseUrl = required(t.baseUrl, 'TOUCHBAZE_BASE_URL') as string;
    const apiKey = required(t.apiKey, 'TOUCHBAZE_API_KEY') as string;
    whatsapp = limitConcurrency(new TouchbazeWhatsAppChannel({ baseUrl, apiKey }), max);
  } else whatsapp = new NotConfiguredWhatsAppChannel();
  return { email, whatsapp };
}
