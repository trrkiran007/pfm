import type { ChannelKind } from './channels';

/**
 * OQ-350 (owner ruling R8, 2026-12-10): the texts of the secret notices (OQ-331: an OTP, an invitation link) are versioned
 * constants of the domain, not table rows. They are never offered to a property, never edited and never read through a
 * platform-scope transaction: SecretMessageCommand (slice 3, ADR-0005 addendum) renders them from here. A change of wording is a
 * new constant with the next `version`, so a message can name the exact text it was sent with.
 */
export interface SecretTemplate {
  readonly templateKey: string;
  readonly channel: Extract<ChannelKind, 'email' | 'in_app'>;
  readonly language: 'en';
  readonly version: number;
  readonly subject: string;
  readonly body: string;
}

const secret = (t: SecretTemplate): SecretTemplate => Object.freeze({ ...t });

export const SECRET_TEMPLATES: readonly SecretTemplate[] = Object.freeze([
  secret({
    templateKey: 'identity.invitation',
    channel: 'email',
    language: 'en',
    version: 1,
    subject: 'You are invited to {{tenant.name}} on PropSquare',
    body: 'Dear {{recipient.name}},\n\nYou have been invited to join {{tenant.name}} as {{invitation.role}}. Accept the invitation before {{invitation.expiresAt}}: {{invitation.link}}\n\nRegards,\nPropSquare',
  }),
  secret({
    templateKey: 'identity.otp',
    channel: 'email',
    language: 'en',
    version: 1,
    subject: 'Your PropSquare verification code',
    body: 'Hello,\n\nYour verification code is {{otp.code}}. It expires at {{otp.expiresAt}}. Never share this code with anyone.\n\nRegards,\nPropSquare',
  }),
]);

/** The current constant of a secret key, channel and language; null for anything else. */
export function secretTemplate(templateKey: string, channel: ChannelKind, language = 'en'): SecretTemplate | null {
  return (
    SECRET_TEMPLATES.find((t) => t.templateKey === templateKey && t.channel === channel && t.language === language) ??
    null
  );
}
