import type { Uuid } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import type { EmailMessage } from './ports';
import {
  SECRET_MESSAGE_METRIC,
  SECRET_MESSAGE_RETENTION_DAYS,
  SecretMessageErasure,
  SecretMessageFailed,
  SecretMessagePurge,
  SecretMessageService,
  type SecretMessageClaim,
  type SecretMessageRow,
  type SecretMessageTx,
} from './secret-messages';
import type { SecretMessageRequest } from './public';

/**
 * I7 slice 5 (OQ-331, OQ-343, ADR-0005 addendum A, ADR-0018 "Secrets", R28 M5): SecretMessageCommand. Identity calls it after its
 * own commit; the destination is kept only as a keyed HMAC and a masked form; the secret reaches the provider in memory only and
 * is never in a row, a metric or an error; a tenantless OTP leaves no row; the command is idempotent on (source, HMAC, channel);
 * the send is untracked (its callbacks are skipped).
 */
const TENANT = '01950000-0000-7000-8000-0000000000a1';
const PROPERTY = '01950000-0000-7000-8000-0000000000b1';
const SOURCE = '01950000-0000-7000-8000-0000000000c1';
const NOW = new Date('2026-12-13T04:30:00.000Z');
const SECRET = 'S3CRET-synthetic-481516';

function world(opts: { failNext?: 'transient' | 'permanent' } = {}) {
  const rows = new Map<string, SecretMessageRow>();
  const scopes: unknown[] = [];
  const sent: EmailMessage[] = [];
  const counts: { metric: string; attrs: Readonly<Record<string, string>> }[] = [];
  const alerts: string[] = [];
  let fail = opts.failNext ?? null;
  let n = 0;
  const tx: SecretMessageTx = {
    secretMessages: {
      async claim(row, now, until): Promise<SecretMessageClaim> {
        const existing = [...rows.values()].find(
          (r) => r.sourceId === row.sourceId && r.destinationHmac === row.destinationHmac && r.channel === row.channel,
        );
        if (!existing) {
          rows.set(row.id, { ...row, status: 'sending', attempts: 1, claimedUntil: until, failureCode: null });
          return { kind: 'claimed', id: row.id };
        }
        if (existing.status === 'sent') return { kind: 'sent', id: existing.id };
        if (existing.status === 'sending' && existing.claimedUntil && existing.claimedUntil > now)
          return { kind: 'busy', id: existing.id };
        rows.set(existing.id, { ...existing, status: 'sending', attempts: existing.attempts + 1, claimedUntil: until });
        return { kind: 'claimed', id: existing.id };
      },
      async markSent(id, providerMessageId) {
        const r = rows.get(id)!;
        rows.set(id, { ...r, status: 'sent', providerMessageId, claimedUntil: null });
      },
      async markFailed(id, code) {
        const r = rows.get(id)!;
        rows.set(id, { ...r, status: 'failed', failureCode: code, claimedUntil: null });
      },
      async eraseDestination() {
        return 0;
      },
    },
  };
  const service = new SecretMessageService({
    uow: {
      run: async (scope, fn) => {
        scopes.push(scope);
        return fn(tx);
      },
    },
    ids: { next: () => `01950000-0000-7000-8000-${String(++n).padStart(12, '0')}` as Uuid },
    clock: { now: () => NOW },
    email: {
      send: async (m) => {
        if (fail) {
          const failure = fail;
          fail = null;
          return { ok: false, failure, code: `fake_${failure}` };
        }
        sent.push(m);
        return { ok: true, providerMessageId: `fake-${sent.length}` };
      },
    },
    hasher: { hmac: (v) => `hmac(${v.length})` },
    monitor: { count: (metric, attrs) => void counts.push({ metric, attrs }), alert: (a) => void alerts.push(a) },
    webBaseUrl: 'https://app.propsquare.test',
    tenantNames: { tenantName: async () => 'Synthetic Estates' },
  });
  return { service, rows, sent, counts, alerts, scopes };
}

const invitation = (over: Partial<SecretMessageRequest> = {}): SecretMessageRequest => ({
  tenantId: TENANT,
  propertyId: PROPERTY,
  sourceId: SOURCE,
  purpose: 'invitation',
  channel: 'email',
  to: 'invitee@example.test',
  secret: SECRET,
  expiresAt: '2026-12-20T04:30:00.000Z',
  role: 'PROPERTY_MANAGER',
  ...over,
});
const otp = (over: Partial<SecretMessageRequest> = {}): SecretMessageRequest => ({
  tenantId: null,
  propertyId: null,
  sourceId: SOURCE,
  purpose: 'otp',
  channel: 'email',
  to: 'resident@example.test',
  secret: '481516',
  expiresAt: '2026-12-13T04:35:00.000Z',
  ...over,
});

describe('OQ-331 / OQ-343 SecretMessageCommand', () => {
  it('OQ-331: an invitation is sent once by email with the link built from the secret; the row keeps only the HMAC and a masked address', async () => {
    const w = world();
    const out = await w.service.send(invitation());
    expect(out.status).toBe('sent');
    expect(out.messageId).not.toBeNull();
    expect(w.sent).toHaveLength(1);
    const m = w.sent[0]!;
    expect(m.to).toBe('invitee@example.test');
    expect(m.text).toContain(`https://app.propsquare.test/invite#token=${encodeURIComponent(SECRET)}`);
    expect(m.subject).toContain('Synthetic Estates');
    // R28 M5: untracked, so the webhook skips its status callbacks.
    expect(m.clientReference).toBe(`untracked-${out.messageId}`);
    const [row] = [...w.rows.values()];
    expect(row).toMatchObject({
      propertyId: PROPERTY,
      sourceId: SOURCE,
      purpose: 'invitation',
      channel: 'email',
      destinationHmac: 'hmac(26)',
      status: 'sent',
      templateKey: 'identity.invitation',
    });
    expect(row?.maskedDestination).not.toContain('invitee@');
    expect(JSON.stringify([...w.rows.values()])).not.toContain(SECRET);
    expect(JSON.stringify([...w.rows.values()])).not.toContain('invitee@example.test');
    expect(w.scopes).toContainEqual({ tenantId: TENANT, propertyId: PROPERTY, userId: null });
  });

  it('OQ-343: the same issuance (source, destination, channel) again sends nothing more: duplicate', async () => {
    const w = world();
    const first = await w.service.send(invitation());
    const second = await w.service.send(invitation());
    expect(second).toEqual({ status: 'duplicate', messageId: first.messageId });
    expect(w.sent).toHaveLength(1);
  });

  it('OQ-343: a resend is a new issuance (a new source id) and is sent again', async () => {
    const w = world();
    await w.service.send(invitation());
    const again = await w.service.send(invitation({ sourceId: '01950000-0000-7000-8000-0000000000c2' }));
    expect(again.status).toBe('sent');
    expect(w.sent).toHaveLength(2);
  });

  it('ADR-0005 A1: a provider failure throws SecretMessageFailed with a code only (never the secret); a retry of the same issuance sends it', async () => {
    const w = world({ failNext: 'transient' });
    const error = await w.service.send(invitation()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SecretMessageFailed);
    expect((error as SecretMessageFailed).code).toBe('fake_transient');
    expect(String((error as Error).message)).not.toContain(SECRET);
    expect([...w.rows.values()][0]).toMatchObject({ status: 'failed', failureCode: 'fake_transient' });
    const retry = await w.service.send(invitation());
    expect(retry.status).toBe('sent');
    expect(w.sent).toHaveLength(1);
  });

  it('OQ-343: a tenantless sign-in OTP leaves no row, is sent untracked and counted in metrics only (no message id)', async () => {
    const w = world();
    const out = await w.service.send(otp());
    expect(out).toEqual({ status: 'sent', messageId: null });
    expect(w.rows.size).toBe(0);
    expect(w.scopes).toEqual([]);
    expect(w.sent[0]?.text).toContain('481516');
    expect(w.sent[0]?.clientReference.startsWith('untracked-')).toBe(true);
    expect(w.counts).toContainEqual({
      metric: SECRET_MESSAGE_METRIC,
      attrs: { purpose: 'otp', channel: 'email', status: 'sent', scope: 'tenantless' },
    });
  });

  it('OQ-331: no metric attribute, alert or error carries the secret or the address', async () => {
    const w = world({ failNext: 'permanent' });
    await w.service.send(invitation()).catch(() => undefined);
    await w.service.send(otp());
    const text = JSON.stringify({ counts: w.counts, alerts: w.alerts });
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('481516');
    expect(text).not.toContain('@example.test');
  });

  it('OQ-331: only email in I7 (SMS waits for LG-03, WhatsApp for Q-08): another channel is refused before any row or send', async () => {
    const w = world();
    const error = await w.service.send(invitation({ channel: 'whatsapp', to: '+919800000001' })).catch((e) => e);
    expect(error).toBeInstanceOf(SecretMessageFailed);
    expect((error as SecretMessageFailed).code).toBe('channel_not_supported');
    expect(w.rows.size).toBe(0);
    expect(w.sent).toEqual([]);
  });

  it('OQ-331: an invitation whose tenant name cannot be read fails closed (render refused), never sent with a blank', async () => {
    const w = world();
    const s = new SecretMessageService({
      ...(w.service as unknown as { d: ConstructorParameters<typeof SecretMessageService>[0] }).d,
      tenantNames: { tenantName: async () => null },
    });
    const error = await s.send(invitation()).catch((e) => e);
    expect(error).toBeInstanceOf(SecretMessageFailed);
    expect((error as SecretMessageFailed).code).toBe('merge_value_missing');
    expect(w.sent).toEqual([]);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-331 / OQ-343 SecretMessageCommand (mutation review)', () => {
  const depsOf = (w: ReturnType<typeof world>) =>
    (w.service as unknown as { d: ConstructorParameters<typeof SecretMessageService>[0] }).d;

  it('OQ-343: an expiry that is not an ISO UTC instant is refused before any row or send (S02)', async () => {
    const w = world();
    const error = await w.service.send(invitation({ expiresAt: '2026-12-20 10:00' })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SecretMessageFailed);
    expect((error as SecretMessageFailed).code).toBe('invalid_request');
    expect(w.rows.size).toBe(0);
    expect(w.sent).toEqual([]);
  });

  it('OQ-343: a blank destination is refused before any row or send (S03)', async () => {
    const w = world();
    const error = await w.service.send(invitation({ to: '   ' })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SecretMessageFailed);
    expect((error as SecretMessageFailed).code).toBe('invalid_request');
    expect(w.rows.size).toBe(0);
    expect(w.sent).toEqual([]);
  });

  it('OQ-331: a role that is not a role code never reaches the email (refused, nothing sent) (S06)', async () => {
    const w = world();
    const error = await w.service.send(invitation({ role: 'Owner <a href=x>click</a>' })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SecretMessageFailed);
    expect(w.sent).toEqual([]);
  });

  it('OQ-331: the expiry is shown in India time (Asia/Kolkata), not UTC (S08)', async () => {
    const w = world();
    await w.service.send(otp({ expiresAt: '2026-12-13T04:35:00.000Z' }));
    expect(w.sent[0]?.text).toContain('10:05');
    expect(w.sent[0]?.text).not.toContain('04:35');
  });

  it('ADR-0005 A1: an adapter that throws is a SecretMessageFailed (adapter_error) and the row is failed, never left leased (S10)', async () => {
    const w = world();
    const s = new SecretMessageService({
      ...depsOf(w),
      email: {
        send: async () => {
          throw new Error('synthetic adapter crash');
        },
      },
    });
    const error = await s.send(invitation()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SecretMessageFailed);
    expect((error as SecretMessageFailed).code).toBe('adapter_error');
    expect([...w.rows.values()][0]).toMatchObject({
      status: 'failed',
      failureCode: 'adapter_error',
      claimedUntil: null,
    });
  });

  it('BR-COM-04 / R28: the provider call carries the send deadline (the limiter never waits past the lease) (S15)', async () => {
    const w = world();
    await w.service.send(invitation());
    const deadline = w.sent[0]?.deadline;
    expect(deadline).toBeInstanceOf(Date);
    expect(deadline!.getTime()).toBeGreaterThan(NOW.getTime());
  });

  it('OQ-343: the address is sent trimmed (the same form the HMAC and the mask were made from) (S20)', async () => {
    const w = world();
    await w.service.send(invitation({ to: '  invitee@example.test  ' }));
    expect(w.sent[0]?.to).toBe('invitee@example.test');
  });
  it('OQ-343: an issuance another call holds (a live lease) is never sent a second time (deterministic, unlike the race test) (S05)', async () => {
    const w = world();
    const to = 'invitee@example.test';
    w.rows.set('01950000-0000-7000-8000-00000000f002', {
      id: '01950000-0000-7000-8000-00000000f002',
      propertyId: PROPERTY,
      sourceId: SOURCE,
      purpose: 'invitation',
      channel: 'email',
      destinationHmac: `hmac(${`email:${to}`.length})`,
      maskedDestination: 'i***@example.test',
      templateKey: 'identity.invitation',
      templateVersion: 2,
      status: 'sending',
      attempts: 1,
      claimedUntil: new Date(NOW.getTime() + 60_000),
      failureCode: null,
    });
    await w.service.send(invitation({ to })).catch(() => undefined);
    expect(w.sent).toEqual([]);
  });
  it('NFR-13: a duplicate of a sent issuance is counted as duplicate (purpose, channel, status and scope only) (S13)', async () => {
    const w = world();
    await w.service.send(invitation());
    await w.service.send(invitation());
    expect(w.counts.filter((c) => c.attrs.status === 'duplicate')).toEqual([
      {
        metric: SECRET_MESSAGE_METRIC,
        attrs: { purpose: 'invitation', channel: 'email', status: 'duplicate', scope: 'tenant' },
      },
    ]);
  });
  it('NFR-13: a failed send is counted as failed (purpose, channel, status and scope only) (S18)', async () => {
    const w = world({ failNext: 'permanent' });
    await w.service.send(invitation()).catch(() => undefined);
    expect(w.counts).toContainEqual({
      metric: SECRET_MESSAGE_METRIC,
      attrs: { purpose: 'invitation', channel: 'email', status: 'failed', scope: 'tenant' },
    });
  });
});

// ---- contract-tester probe F1 (I7 slice 5): failed on 8d56f8ed; passes with OQ-391 (R32 M1) ----
// A claim that is still leased (another attempt holds it, or the attempt that held it died before the provider call) is answered
// `duplicate`, exactly like a sent row. The worker's member invitation consumer then marks the invitation sent and records its
// inbox row, so an invitation whose first attempt crashed inside the lease is never delivered. A busy claim must not read as a
// delivery: the caller has to be able to retry (proposed OQ-391).
describe('probe F1: a busy claim is not a delivery', () => {
  it('OQ-343 / ADR-0005 A1: a send while the issuance is leased by another attempt fails retryably (never answered as sent)', async () => {
    const w = world();
    const to = 'invitee@example.test';
    w.rows.set('01950000-0000-7000-8000-00000000f001', {
      id: '01950000-0000-7000-8000-00000000f001',
      propertyId: PROPERTY,
      sourceId: SOURCE,
      purpose: 'invitation',
      channel: 'email',
      destinationHmac: `hmac(${`email:${to}`.length})`,
      maskedDestination: 'i***@example.test',
      templateKey: 'identity.invitation',
      templateVersion: 2,
      status: 'sending',
      attempts: 1,
      claimedUntil: new Date(NOW.getTime() + 60_000),
      failureCode: null,
    });
    const outcome = await w.service.send(invitation({ to })).then(
      (o) => ({ resolved: o }),
      (e: unknown) => ({ rejected: e }),
    );
    expect(w.sent).toEqual([]);
    expect('rejected' in outcome && outcome.rejected instanceof SecretMessageFailed).toBe(true);
  });
});

describe('OQ-391 (R32 M1) a busy claim is retryable; only a sent row is a duplicate', () => {
  it('OQ-391: the busy failure carries the code in_progress (the member invitation job retries it)', async () => {
    const w = world();
    await w.service.send(invitation());
    const id = [...w.rows.keys()][0]!;
    w.rows.set(id, { ...w.rows.get(id)!, status: 'sending', claimedUntil: new Date(NOW.getTime() + 1000) });
    await expect(w.service.send(invitation())).rejects.toMatchObject({ code: 'in_progress' });
    w.rows.set(id, { ...w.rows.get(id)!, status: 'sent', claimedUntil: null });
    await expect(w.service.send(invitation())).resolves.toMatchObject({ status: 'duplicate', messageId: id });
  });
});

describe('R32 nit: the tenant name of an invitation is the caller’s when given', () => {
  it('OQ-331: an invitation naming its tenant is rendered with that name (tenancy is read only when it is absent)', async () => {
    const w = world();
    await w.service.send(invitation({ tenantName: 'Given Estates' }));
    expect(w.sent[0]!.subject).toBe('You are invited to Given Estates on PropSquare');
    await w.service.send(invitation({ sourceId: '01950000-0000-7000-8000-0000000000c2' }));
    expect(w.sent[1]!.subject).toBe('You are invited to Synthetic Estates on PropSquare');
  });
});

describe('R32 m8 secret_message retention and erasure (ADM-08)', () => {
  it('m8: the purge removes rows older than 90 days (SECRET_MESSAGE_RETENTION_DAYS) through the store', async () => {
    const cutoffs: Date[] = [];
    const purge = new SecretMessagePurge({
      store: { purgeBefore: async (cutoff) => (cutoffs.push(cutoff), 3) },
      clock: { now: () => NOW },
    });
    expect(await purge.run()).toEqual({ purged: 3 });
    expect(SECRET_MESSAGE_RETENTION_DAYS).toBe(90);
    expect(cutoffs).toEqual([new Date(NOW.getTime() - 90 * 86_400_000)]);
  });
  it('ADM-08: erasing a person clears the HMAC and masked address of their rows (by the keyed HMAC of the address)', async () => {
    const asked: { scope: unknown; hmac: string }[] = [];
    const erasure = new SecretMessageErasure({
      uow: {
        run: async (scope, fn) =>
          fn({
            secretMessages: {
              eraseDestination: async (hmac: string) => (asked.push({ scope, hmac }), 2),
            },
          } as never),
      },
      hasher: { hmac: (v) => `hmac[${v}]` },
    });
    expect(await erasure.eraseDestination(TENANT, ' Invitee@Example.TEST ')).toEqual({ erased: 2 });
    expect(asked).toEqual([
      { scope: { tenantId: TENANT, propertyId: null, userId: null }, hmac: 'hmac[email:invitee@example.test]' },
    ]);
  });
});

describe('COM-09 / BR-COM-05 the secret messages never pass through the quiet-hours step (I7 slice 8)', () => {
  /**
   * BR-COM-05 / OQ-325: the OTP is sent at once. SecretMessageCommand (OQ-343) never calls decideChannels and has no quiet-hours
   * port: the secret is never stored, so a held send could not be made later. The invitation goes the same way (OQ-448: the
   * catalogue's "held" for identity.invitation cannot be honoured without storing the token).
   */
  it('BR-COM-05 / OQ-448: at 23:30 IST, inside any 22:00 to 07:00 window, the OTP and the invitation are sent at once', async () => {
    const sent: EmailMessage[] = [];
    let n = 0;
    const service = new SecretMessageService({
      uow: {
        run: async (_scope, fn) =>
          fn({
            secretMessages: {
              claim: async (row) => ({ kind: 'claimed', id: row.id }),
              markSent: async () => undefined,
              markFailed: async () => undefined,
              eraseDestination: async () => 0,
            },
          }),
      },
      ids: { next: () => `01950000-0000-7000-8000-${String(++n).padStart(12, '0')}` as Uuid },
      clock: { now: () => new Date('2026-12-14T18:00:00.000Z') },
      email: { send: async (m) => (sent.push(m), { ok: true, providerMessageId: `fake-${sent.length}` }) },
      hasher: { hmac: (v) => `hmac(${v.length})` },
      monitor: { count: () => undefined, alert: () => undefined },
      webBaseUrl: 'https://app.propsquare.test',
      tenantNames: { tenantName: async () => 'Synthetic Estates' },
    });
    expect((await service.send(otp({ expiresAt: '2026-12-14T18:05:00.000Z' }))).status).toBe('sent');
    expect((await service.send(invitation({ sourceId: '01950000-0000-7000-8000-0000000000c2' }))).status).toBe('sent');
    expect(sent).toHaveLength(2);
  });
});
