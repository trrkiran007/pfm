import { describe, expect, it } from 'vitest';
import type { InvitationSender, OtpSender, SecretMessageSender, SecretMessageSenderRequest } from './ports';
import { SECRET_SEND_FAILED_METRIC, SecretMessageInvitationSender, SecretMessageOtpSender } from './secret-senders';

/**
 * I7 slice 5 (OQ-331, OQ-343, ADR-0005 addendum A, ADR-0018 "Secrets"): identity's OTP and invitation senders over Communications'
 * SecretMessageCommand (identity's structural port SecretMessageSender, bound in the composition roots). Email OTP and email
 * invitations go through it, one hop, after identity's commit, with the issuance id as the source id (a resend is a new issuance).
 * A mobile OTP stays on the SMS fake until LG-03; a mobile invitation is never sent by WhatsApp (Q-08): it is shared in person.
 */
const TENANT = '01950000-0000-7000-8000-0000000000a1';
const PROPERTY = '01950000-0000-7000-8000-0000000000b1';
const CHALLENGE = '01950000-0000-7000-8000-0000000000c1';
const INVITATION = '01950000-0000-7000-8000-0000000000d1';
const EXPIRES = new Date('2026-12-13T04:35:00.000Z');

function world(fail = false) {
  const calls: SecretMessageSenderRequest[] = [];
  const secrets: SecretMessageSender = {
    send: async (r) => {
      calls.push(r);
      if (fail) throw Object.assign(new Error('secret message failed: fake_transient'), { code: 'fake_transient' });
      return { status: 'sent', messageId: r.tenantId ? 'm-1' : null };
    },
  };
  const sms: { sent: unknown[] } & OtpSender = {
    sent: [],
    send: async (to, code, purpose) => void sms.sent.push({ to, code, purpose }),
  };
  const inPerson: { sent: unknown[] } & InvitationSender = {
    sent: [],
    send: async (input) => void inPerson.sent.push(input),
  };
  const counts: { metric: string; attrs: Readonly<Record<string, string>> }[] = [];
  const monitor = {
    count: (metric: string, attrs: Readonly<Record<string, string>>) => void counts.push({ metric, attrs }),
  };
  return { calls, secrets, sms, inPerson, counts, monitor };
}

describe('OQ-331 identity OTP through SecretMessageCommand', () => {
  it('OQ-331: an email OTP goes through the command, tenantless, with the challenge id as its source id', async () => {
    const w = world();
    const s = new SecretMessageOtpSender({ secrets: w.secrets, sms: w.sms, monitor: w.monitor });
    await s.send({ kind: 'email', value: 'resident@example.test' }, '481516', 'login', {
      challengeId: CHALLENGE,
      expiresAt: EXPIRES,
    });
    expect(w.calls).toEqual([
      {
        tenantId: null,
        propertyId: null,
        sourceId: CHALLENGE,
        purpose: 'otp',
        channel: 'email',
        to: 'resident@example.test',
        secret: '481516',
        expiresAt: EXPIRES.toISOString(),
      },
    ]);
    expect(w.sms.sent).toEqual([]);
  });

  it('OQ-331 / LG-03: a mobile OTP stays on the SMS fake (never the command)', async () => {
    const w = world();
    const s = new SecretMessageOtpSender({ secrets: w.secrets, sms: w.sms, monitor: w.monitor });
    await s.send({ kind: 'mobile', value: '+919800000001' }, '481516', 'login', {
      challengeId: CHALLENGE,
      expiresAt: EXPIRES,
    });
    expect(w.calls).toEqual([]);
    expect(w.sms.sent).toHaveLength(1);
  });

  it('BR-ACC-03: a failed OTP send never changes the answer (no enumeration): it is counted by purpose only and swallowed', async () => {
    const w = world(true);
    const s = new SecretMessageOtpSender({ secrets: w.secrets, sms: w.sms, monitor: w.monitor });
    await expect(
      s.send({ kind: 'email', value: 'resident@example.test' }, '481516', 'password_reset', {
        challengeId: CHALLENGE,
        expiresAt: EXPIRES,
      }),
    ).resolves.toBeUndefined();
    expect(w.counts).toEqual([
      { metric: SECRET_SEND_FAILED_METRIC, attrs: { purpose: 'otp', code: 'fake_transient' } },
    ]);
    expect(JSON.stringify(w.counts)).not.toContain('481516');
    expect(JSON.stringify(w.counts)).not.toContain('example.test');
  });
});

describe('OQ-331 identity invitations through SecretMessageCommand', () => {
  const input = (to: { kind: 'email' | 'mobile'; value: string }) => ({
    to,
    token: 'synthetic-token-value',
    tenantName: 'Synthetic Estates',
    role: 'PROPERTY_MANAGER' as const,
    expiresAt: EXPIRES,
    invitationId: INVITATION,
    tenantId: TENANT,
    propertyId: PROPERTY,
  });

  it('OQ-331: an email invitation goes through the command with the invitation id as its source id and the role code', async () => {
    const w = world();
    const s = new SecretMessageInvitationSender({ secrets: w.secrets, inPerson: w.inPerson, monitor: w.monitor });
    await s.send(input({ kind: 'email', value: 'invitee@example.test' }));
    expect(w.calls).toEqual([
      {
        tenantId: TENANT,
        propertyId: PROPERTY,
        sourceId: INVITATION,
        purpose: 'invitation',
        channel: 'email',
        to: 'invitee@example.test',
        secret: 'synthetic-token-value',
        expiresAt: EXPIRES.toISOString(),
        role: 'property_manager',
        // R32 nit: the tenant name identity read is passed on (Communications reads tenancy only without it).
        tenantName: 'Synthetic Estates',
      },
    ]);
    expect(w.inPerson.sent).toEqual([]);
  });

  it('OQ-331 / Q-08: a mobile invitation is not sent by WhatsApp: it goes to the in-person fallback', async () => {
    const w = world();
    const s = new SecretMessageInvitationSender({ secrets: w.secrets, inPerson: w.inPerson, monitor: w.monitor });
    await s.send(input({ kind: 'mobile', value: '+919800000001' }));
    expect(w.calls).toEqual([]);
    expect(w.inPerson.sent).toHaveLength(1);
  });

  it('ADR-0005 A1: on failure the staff invitation stands (swallowed and counted); the member invitation consumer rethrows to retry', async () => {
    const w = world(true);
    const api = new SecretMessageInvitationSender({ secrets: w.secrets, inPerson: w.inPerson, monitor: w.monitor });
    await expect(api.send(input({ kind: 'email', value: 'invitee@example.test' }))).resolves.toBeUndefined();
    expect(w.counts).toEqual([
      { metric: SECRET_SEND_FAILED_METRIC, attrs: { purpose: 'invitation', code: 'fake_transient' } },
    ]);
    const worker = new SecretMessageInvitationSender({
      secrets: w.secrets,
      inPerson: w.inPerson,
      monitor: w.monitor,
      onFailure: 'throw',
    });
    await expect(worker.send(input({ kind: 'email', value: 'invitee@example.test' }))).rejects.toThrow();
  });

  it('OQ-343: an invitation without its issuance id is not sent through the command (the source id is required)', async () => {
    const w = world();
    const s = new SecretMessageInvitationSender({ secrets: w.secrets, inPerson: w.inPerson, monitor: w.monitor });
    const { invitationId: _drop, ...withoutId } = input({ kind: 'email', value: 'invitee@example.test' });
    await expect(s.send(withoutId)).rejects.toThrow(/issuance/);
    expect(w.calls).toEqual([]);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-331 secret send failure metrics (mutation review)', () => {
  it('NFR-13 / OQ-331: a failure code that is not a short code is counted as send_failed (never an address or free text) (I06)', async () => {
    const secrets: SecretMessageSender = {
      send: async () => {
        throw Object.assign(new Error('provider said no'), { code: 'Rejected <invitee@example.test>' });
      },
    };
    const w = world();
    const otpSender = new SecretMessageOtpSender({ secrets, sms: w.sms, monitor: w.monitor });
    await otpSender.send({ kind: 'email', value: 'invitee@example.test' } as never, '481516', 'login' as never, {
      challengeId: CHALLENGE,
      expiresAt: EXPIRES,
    });
    expect(w.counts).toEqual([{ metric: SECRET_SEND_FAILED_METRIC, attrs: { purpose: 'otp', code: 'send_failed' } }]);
  });
});

describe('R32 m6 / R34 / nit: the senders after the fix pass', () => {
  it('m6: an email OTP without its issuance throws (never falls to the SMS sender)', async () => {
    const w = world();
    const s = new SecretMessageOtpSender({ secrets: w.secrets, sms: w.sms, monitor: w.monitor });
    await expect(s.send({ kind: 'email', value: 'resident@example.test' }, '481516', 'login')).rejects.toThrow(
      /issuance/,
    );
    expect(w.sms.sent).toEqual([]);
    expect(w.calls).toEqual([]);
  });

  it('R34 / OQ-343: a mobile invitation is not delivered; the sender answers awaiting_in_person (shared in person by staff)', async () => {
    const w = world();
    const s = new SecretMessageInvitationSender({ secrets: w.secrets, inPerson: w.inPerson, monitor: w.monitor });
    const out = await s.send({
      to: { kind: 'mobile', value: '+919700000001' },
      token: 'SynthToken0000000000000000000001',
      tenantName: 'Synthetic Estates',
      role: 'CONSUMER',
      expiresAt: EXPIRES,
      invitationId: INVITATION,
      tenantId: TENANT,
      propertyId: PROPERTY,
    });
    expect(out).toEqual({ delivery: 'awaiting_in_person' });
    expect(w.calls).toEqual([]);
  });

  it('nit: an email invitation passes the tenant name it was given', async () => {
    const w = world();
    const s = new SecretMessageInvitationSender({ secrets: w.secrets, inPerson: w.inPerson, monitor: w.monitor });
    await s.send({
      to: { kind: 'email', value: 'invitee@example.test' },
      token: 'SynthToken0000000000000000000002',
      tenantName: 'Synthetic Estates',
      role: 'CONSUMER',
      expiresAt: EXPIRES,
      invitationId: INVITATION,
      tenantId: TENANT,
      propertyId: PROPERTY,
    });
    expect(w.calls[0]).toMatchObject({ tenantName: 'Synthetic Estates' });
  });
});
