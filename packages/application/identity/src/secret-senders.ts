import type { Identifier, OtpPurpose } from '@propsquare/domain-identity';
import type { InvitationDelivery, InvitationSender, OtpIssuance, OtpSender, SecretMessageSender } from './ports';

/** NFR-13: a secret send that failed (purpose and a short code only; never the address, the secret or the tenant). */
export const SECRET_SEND_FAILED_METRIC = 'identity_secret_send_failed';

export interface SecretSenderMonitor {
  count(metric: string, attrs: Readonly<Record<string, string>>): void;
}

const codeOf = (e: unknown): string => {
  const code = (e as { code?: unknown })?.code;
  return typeof code === 'string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/.test(code) ? code : 'send_failed';
};

/**
 * I7 slice 5 (OQ-331, OQ-343, ADR-0005 addendum A): the OTP sender over Communications' SecretMessageCommand. An email OTP goes
 * through the command (tenantless: no message row, OQ-343), after the challenge committed, with the challenge as its source id.
 * A mobile OTP stays on the SMS fake until LG-03. A failure never changes the answer to the caller (BR-ACC-03: no enumeration):
 * it is counted and swallowed; the user asks for a new code.
 */
export class SecretMessageOtpSender implements OtpSender {
  constructor(
    private readonly d: {
      readonly secrets: SecretMessageSender;
      readonly sms: OtpSender;
      readonly monitor: SecretSenderMonitor;
    },
  ) {}

  async send(to: Identifier, code: string, purpose: OtpPurpose, issuance?: OtpIssuance): Promise<void> {
    if (to.kind !== 'email') return this.d.sms.send(to, code, purpose, issuance);
    // R32 m6: an email OTP is sent only with its issuance (the challenge); never falls to the SMS sender.
    if (!issuance) throw new Error('an email OTP is sent through SecretMessageCommand only with its issuance (OQ-343)');
    try {
      await this.d.secrets.send({
        tenantId: null,
        propertyId: null,
        sourceId: issuance.challengeId,
        purpose: 'otp',
        channel: 'email',
        to: to.value,
        secret: code,
        expiresAt: issuance.expiresAt.toISOString(),
      });
    } catch (e) {
      this.d.monitor.count(SECRET_SEND_FAILED_METRIC, { purpose: 'otp', code: codeOf(e) });
    }
  }
}

/**
 * I7 slice 5 (OQ-331, OQ-343): the invitation sender over SecretMessageCommand. An email invitation goes through the command
 * with the invitation as its issuance (source id) and the role code. A mobile invitation is never sent by WhatsApp until the
 * consent ruling (Q-08): it goes to `inPerson` (staff share it in person). On a failure the staff invitation stands (counted and
 * swallowed; staff may resend), while the member invitation consumer rethrows (`onFailure: 'throw'`) so its job is retried.
 */
export class SecretMessageInvitationSender implements InvitationSender {
  constructor(
    private readonly d: {
      readonly secrets: SecretMessageSender;
      readonly inPerson: InvitationSender;
      readonly monitor: SecretSenderMonitor;
      readonly onFailure?: 'swallow' | 'throw';
    },
  ) {}

  async send(input: Parameters<InvitationSender['send']>[0]): Promise<InvitationDelivery | void> {
    // R34 (M5): a mobile invitation is not delivered (no WhatsApp before Q-08): `inPerson` sees it (development logs the token)
    // and the invitation waits for staff to share it in person.
    if (input.to.kind !== 'email') {
      await this.d.inPerson.send(input);
      return { delivery: 'awaiting_in_person' };
    }
    if (!input.invitationId || !input.tenantId)
      throw new Error('an invitation is sent through SecretMessageCommand only with its issuance (OQ-343)');
    try {
      await this.d.secrets.send({
        tenantId: input.tenantId,
        propertyId: input.propertyId ?? null,
        sourceId: input.invitationId,
        purpose: 'invitation',
        channel: 'email',
        to: input.to.value,
        secret: input.token,
        expiresAt: input.expiresAt.toISOString(),
        role: input.role.toLowerCase(),
        ...(input.tenantName ? { tenantName: input.tenantName } : {}),
      });
    } catch (e) {
      this.d.monitor.count(SECRET_SEND_FAILED_METRIC, { purpose: 'invitation', code: codeOf(e) });
      if (this.d.onFailure === 'throw') throw e;
    }
  }
}
