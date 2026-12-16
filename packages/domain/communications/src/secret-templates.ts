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
  // I7 slice 5 (OQ-331): version 2 replaces version 1 (never sent: SecretMessageCommand starts with this slice). An invitee is
  // known by address only, so the greeting names nobody (version 1 named {{recipient.name}}, which no invitation can resolve).
  secret({
    templateKey: 'identity.invitation',
    channel: 'email',
    language: 'en',
    version: 2,
    subject: 'You are invited to {{tenant.name}} on PropSquare',
    body: 'Hello,\n\nYou have been invited to join {{tenant.name}} as {{invitation.role}}. Accept the invitation before {{invitation.expiresAt}}: {{invitation.link}}\n\nIf you did not expect this invitation, ignore this email.\n\nRegards,\nPropSquare',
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

/**
 * OQ-331 / R32 m9: the web page an invitation link opens; the token travels in its fragment (`#token=`), which the browser never
 * sends to a server (no request line, no referrer, no access log). The page reads it client-side.
 */
export function invitationLink(webBaseUrl: string, token: string): string {
  return `${webBaseUrl.replace(/\/+$/, '')}/invite#token=${encodeURIComponent(token)}`;
}

/**
 * OQ-331 / OQ-343: the merge values of a secret message, built in memory for one render and never stored. An OTP carries its
 * code and expiry; an invitation its link (built from the token), the tenant's name, the role code and the expiry. A missing
 * value stays absent, so the render refuses (never a blank).
 */
export function secretMessageValues(
  purpose: 'otp' | 'invitation',
  input: {
    readonly secret: string;
    readonly expiresAt: string;
    readonly webBaseUrl: string;
    readonly tenantName: string | null;
    readonly role: string | null;
  },
): Record<string, string> {
  if (purpose === 'otp') return { 'otp.code': input.secret, 'otp.expiresAt': input.expiresAt };
  const out: Record<string, string> = {
    'invitation.link': invitationLink(input.webBaseUrl, input.secret),
    'invitation.expiresAt': input.expiresAt,
  };
  if (input.tenantName) out['tenant.name'] = input.tenantName;
  if (input.role) out['invitation.role'] = input.role;
  return out;
}

/** OQ-331: the secret template key of each purpose. */
export const SECRET_TEMPLATE_KEYS = { otp: 'identity.otp', invitation: 'identity.invitation' } as const;
