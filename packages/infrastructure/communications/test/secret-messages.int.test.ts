import { SecretMessageFailed, SecretMessageService } from '@propsquare/application-communications';
import { UuidV7Generator, withRequestTransaction, type RequestDbContext } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeEmailChannel, HmacDestinationHasher, PgSecretMessageUnitOfWork } from '../src';
import { startDb, type TestDb } from './support/db';

/**
 * I7 slice 5 (OQ-331, OQ-343, ADR-0005 addendum A, ADR-0018 "Secrets", NFR-08): migration 0126 and SecretMessageCommand on a
 * real database with the fake email channel. A tenant's issuance leaves one row holding the keyed HMAC of the destination and a
 * masked address, never the address or the secret; the same issuance again sends nothing; a failure is retried by the same
 * issuance; a tenantless OTP leaves no row; RLS isolates the rows. Synthetic data only.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const clock = new FixedClock(new Date('2026-12-13T04:30:00.000Z'));
const SECRET = 'SYNTHETIC-SECRET-7f3a9c2e1b';
const TO = 'Invitee.Synthetic@example.test';
const EXPIRES = '2026-12-20T04:30:00.000Z';
const TENANT_A = ids.next();
const TENANT_B = ids.next();
const A_P1 = ids.next();
const A_P2 = ids.next();
const metrics: { metric: string; attrs: Readonly<Record<string, string>> }[] = [];

const asApp = (ctx: RequestDbContext, sql: string, params: unknown[] = []) =>
  withRequestTransaction(db.appPool, ctx, async ({ client }) => client.query(sql, params));

function service(email = new FakeEmailChannel()) {
  const svc = new SecretMessageService({
    uow: new PgSecretMessageUnitOfWork(db.appPool),
    ids,
    clock,
    email,
    hasher: new HmacDestinationHasher(Buffer.alloc(32, 9)),
    monitor: {
      count: (metric: string, attrs: Readonly<Record<string, string>>) => void metrics.push({ metric, attrs }),
      alert: () => undefined,
    },
    webBaseUrl: 'https://app.propsquare.test',
    tenantNames: { tenantName: async () => 'Demo Estates' },
  });
  return { svc, email };
}
const invitation = (sourceId: string, tenantId = TENANT_A, propertyId: string | null = A_P1) => ({
  tenantId,
  propertyId,
  sourceId,
  purpose: 'invitation' as const,
  channel: 'email' as const,
  to: TO,
  secret: SECRET,
  expiresAt: EXPIRES,
  role: 'consumer',
});
const rowsOf = async (tenantId: string) =>
  (
    await db.superPool.query<Record<string, unknown>>(
      `SELECT * FROM communications.secret_message WHERE tenant_id = $1 ORDER BY created_at, id`,
      [tenantId],
    )
  ).rows;

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe('OQ-343 migration 0126: communications.secret_message', () => {
  it('ADR-0004: RLS enabled and forced; ps_app may not DELETE; ps_readonly and ps_system have no access', async () => {
    const { rows } = await db.superPool.query<{ on: boolean; forced: boolean }>(
      `SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class
        WHERE relnamespace = 'communications'::regnamespace AND relname = 'secret_message'`,
    );
    expect(rows).toEqual([{ on: true, forced: true }]);
    const grants = await db.superPool.query<{ g: string }>(
      `SELECT grantee || ':' || privilege_type AS g FROM information_schema.role_table_grants
        WHERE table_schema = 'communications' AND table_name = 'secret_message'
          AND (grantee IN ('ps_readonly', 'ps_system') OR (grantee = 'ps_app' AND privilege_type = 'DELETE'))`,
    );
    expect(grants.rows).toEqual([]);
  });

  it('OQ-343: the table has no column that could hold an address, a secret or a rendered text', async () => {
    const { rows } = await db.superPool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'communications' AND table_name = 'secret_message' ORDER BY column_name`,
    );
    const names = rows.map((r) => r.column_name);
    for (const banned of [
      'to',
      'destination',
      'address',
      'email',
      'secret',
      'token',
      'code',
      'body',
      'subject',
      'data',
      'text',
    ])
      expect(names).not.toContain(banned);
    expect(names).toContain('destination_hmac');
    expect(names).toContain('masked_destination');
  });
});

describe('OQ-331 / OQ-343 SecretMessageCommand on PostgreSQL', () => {
  it('OQ-331: an invitation is sent once (untracked reference, link with the secret); the row keeps only the HMAC and a masked address', async () => {
    const { svc, email } = service();
    const source = ids.next();
    const out = await svc.send(invitation(source));
    expect(out.status).toBe('sent');
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]!.clientReference).toBe(`untracked-${out.messageId}`);
    expect(email.sent[0]!.text).toContain(`https://app.propsquare.test/invite#token=${SECRET}`);
    const [row] = (await rowsOf(TENANT_A)).filter((r) => r.source_id === source);
    expect(row).toMatchObject({
      id: out.messageId,
      property_id: A_P1,
      purpose: 'invitation',
      channel: 'email',
      template_key: 'identity.invitation',
      status: 'sent',
      attempts: 1,
      claimed_until: null,
      provider_message_id: 'fake-email-1',
    });
    expect(row!.destination_hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.masked_destination).not.toContain('Invitee.Synthetic');
    const stored = JSON.stringify(row).toLowerCase();
    expect(stored).not.toContain(SECRET.toLowerCase());
    expect(stored).not.toContain(TO.toLowerCase());
  });

  it('OQ-343: the same issuance again (any case of the address) is a duplicate: nothing more is sent, one row', async () => {
    const { svc, email } = service();
    const source = ids.next();
    const first = await svc.send(invitation(source));
    const again = await svc.send({ ...invitation(source), to: TO.toUpperCase() });
    expect(again).toEqual({ status: 'duplicate', messageId: first.messageId });
    expect(email.sent).toHaveLength(1);
    expect((await rowsOf(TENANT_A)).filter((r) => r.source_id === source)).toHaveLength(1);
  });

  it('OQ-343: a resend is a new issuance (new source id): a second row and a second email', async () => {
    const { svc, email } = service();
    await svc.send(invitation(ids.next()));
    await svc.send(invitation(ids.next()));
    expect(email.sent).toHaveLength(2);
  });

  it('ADR-0005 A1: a provider failure leaves the row failed with a code; a retry of the same issuance claims it again and sends', async () => {
    const { svc, email } = service();
    const source = ids.next();
    email.failNext('transient');
    await expect(svc.send(invitation(source))).rejects.toBeInstanceOf(SecretMessageFailed);
    expect((await rowsOf(TENANT_A)).find((r) => r.source_id === source)).toMatchObject({
      status: 'failed',
      failure_code: 'fake_transient',
      claimed_until: null,
    });
    await expect(svc.send(invitation(source))).resolves.toMatchObject({ status: 'sent' });
    expect(email.sent).toHaveLength(1);
    expect((await rowsOf(TENANT_A)).find((r) => r.source_id === source)).toMatchObject({ status: 'sent', attempts: 2 });
  });

  it('OQ-343: two concurrent sends of one issuance send one email (the other is busy or a duplicate)', async () => {
    const { svc, email } = service();
    const source = ids.next();
    const outs = await Promise.all([svc.send(invitation(source)), svc.send(invitation(source))]);
    expect(email.sent).toHaveLength(1);
    expect(outs.map((o) => o.status).sort()).toEqual(['duplicate', 'sent']);
  });

  it('OQ-343: a tenantless sign-in OTP is sent untracked and leaves no row anywhere (metrics only)', async () => {
    const before = (await db.superPool.query(`SELECT count(*)::int AS n FROM communications.secret_message`)).rows[0];
    const { svc, email } = service();
    const out = await svc.send({
      tenantId: null,
      propertyId: null,
      sourceId: ids.next(),
      purpose: 'otp',
      channel: 'email',
      to: 'signin.synthetic@example.test',
      secret: '493817',
      expiresAt: '2026-12-13T04:35:00.000Z',
    });
    expect(out).toEqual({ status: 'sent', messageId: null });
    expect(email.sent[0]!.clientReference).toMatch(/^untracked-/);
    expect(email.sent[0]!.text).toContain('493817');
    const after = (await db.superPool.query(`SELECT count(*)::int AS n FROM communications.secret_message`)).rows[0];
    expect(after).toEqual(before);
    expect(metrics.at(-1)).toEqual({
      metric: 'secret_message',
      attrs: { purpose: 'otp', channel: 'email', status: 'sent', scope: 'tenantless' },
    });
  });
});

describe('@isolation NFR-08 secret_message rows', () => {
  it('@isolation NFR-08: tenant B never reads A’s rows; another property of A neither; no context reads none; no forged tenant write', async () => {
    const { svc } = service();
    await svc.send(invitation(ids.next(), TENANT_A, A_P1));
    await svc.send(invitation(ids.next(), TENANT_B, null));
    const sql = `SELECT tenant_id, property_id FROM communications.secret_message`;
    const a = (await asApp({ tenantId: TENANT_A, propertyId: null, userId: null }, sql)).rows;
    expect(a.length).toBeGreaterThan(0);
    expect(a.every((r) => r.tenant_id === TENANT_A)).toBe(true);
    const b = (await asApp({ tenantId: TENANT_B, propertyId: null, userId: null }, sql)).rows;
    expect(b.length).toBeGreaterThan(0);
    expect(b.every((r) => r.tenant_id === TENANT_B)).toBe(true);
    const p2 = (await asApp({ tenantId: TENANT_A, propertyId: A_P2, userId: null }, sql)).rows;
    expect(p2.every((r) => r.property_id === null || r.property_id === A_P2)).toBe(true);
    expect(p2.some((r) => r.property_id === A_P1)).toBe(false);
    const none = await db.appPool.query(sql);
    expect(none.rows).toEqual([]);
    await expect(
      asApp(
        { tenantId: TENANT_A, propertyId: null, userId: null },
        `INSERT INTO communications.secret_message (id, tenant_id, source_id, purpose, channel, destination_hmac,
           masked_destination, template_key, template_version)
         VALUES ($1, $2, $3, 'invitation', 'email', repeat('a', 64), 'i***@example.test', 'identity.invitation', 2)`,
        [ids.next(), TENANT_B, ids.next()],
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApp({ tenantId: TENANT_A, propertyId: null, userId: null }, `DELETE FROM communications.secret_message`),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-343 secret_message claim and marks (mutation review)', () => {
  const hasher = new HmacDestinationHasher(Buffer.alloc(32, 9));
  const insertRow = async (over: Record<string, unknown>) => {
    const row = {
      id: ids.next(),
      tenant_id: TENANT_A,
      property_id: A_P1,
      source_id: ids.next(),
      purpose: 'invitation',
      channel: 'email',
      destination_hmac: hasher.hmac(`email:${TO.toLowerCase()}`),
      masked_destination: 'i***@example.test',
      template_key: 'identity.invitation',
      template_version: 2,
      status: 'sending',
      claimed_until: null as Date | null,
      ...over,
    };
    await db.superPool.query(
      `INSERT INTO communications.secret_message (id, tenant_id, property_id, source_id, purpose, channel, destination_hmac,
         masked_destination, template_key, template_version, status, claimed_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        row.id,
        row.tenant_id,
        row.property_id,
        row.source_id,
        row.purpose,
        row.channel,
        row.destination_hmac,
        row.masked_destination,
        row.template_key,
        row.template_version,
        row.status,
        row.claimed_until,
      ],
    );
    return row;
  };
  const rowById = async (id: string) =>
    (
      await db.superPool.query<Record<string, unknown>>(`SELECT * FROM communications.secret_message WHERE id = $1`, [
        id,
      ])
    ).rows[0]!;
  const uow = () => new PgSecretMessageUnitOfWork(db.appPool);
  const scopeA = { tenantId: TENANT_A, propertyId: A_P1, userId: null } as const;

  it('OQ-343: a claim whose lease expired (its sender died) is claimed again and sent (R04)', async () => {
    const stale = await insertRow({ claimed_until: new Date(clock.now().getTime() - 1_000) });
    const { svc, email } = service();
    await expect(svc.send(invitation(stale.source_id))).resolves.toMatchObject({ status: 'sent', messageId: stale.id });
    expect(email.sent).toHaveLength(1);
    expect(await rowById(stale.id)).toMatchObject({ status: 'sent', attempts: 2, claimed_until: null });
  });

  it('ADR-0005 A1: a retry that succeeds clears the failure code of the earlier attempt (R13)', async () => {
    const { svc, email } = service();
    const source = ids.next();
    email.failNext('transient');
    await expect(svc.send(invitation(source))).rejects.toBeInstanceOf(SecretMessageFailed);
    await svc.send(invitation(source));
    expect((await rowsOf(TENANT_A)).find((r) => r.source_id === source)).toMatchObject({
      status: 'sent',
      failure_code: null,
    });
  });

  it('OQ-343: markSent and markFailed move only a sending row (a late answer never rewrites a final one) (R06, R07)', async () => {
    const failed = await insertRow({ status: 'failed' });
    const sent = await insertRow({ status: 'sent' });
    await uow().run(scopeA, (tx) => tx.secretMessages.markSent(failed.id, 'late-provider-id', clock.now()));
    await uow().run(scopeA, (tx) => tx.secretMessages.markFailed(sent.id, 'late_failure', clock.now()));
    expect(await rowById(failed.id)).toMatchObject({ status: 'failed', provider_message_id: null });
    expect(await rowById(sent.id)).toMatchObject({ status: 'sent', failure_code: null });
  });

  it('OQ-343: a failure code that is not a short code is stored as send_failed; an oversized provider id as null (R08, R09)', async () => {
    const a = await insertRow({ claimed_until: new Date(clock.now().getTime() + 60_000) });
    const b = await insertRow({ claimed_until: new Date(clock.now().getTime() + 60_000) });
    await uow().run(scopeA, (tx) => tx.secretMessages.markFailed(a.id, 'Bad Code: <x@example.test>', clock.now()));
    await uow().run(scopeA, (tx) => tx.secretMessages.markSent(b.id, 'x'.repeat(300), clock.now()));
    expect(await rowById(a.id)).toMatchObject({ status: 'failed', failure_code: 'send_failed' });
    expect(await rowById(b.id)).toMatchObject({ status: 'sent', provider_message_id: null });
  });

  it('OQ-343 migration 0126: the checks refuse a non-hex HMAC, a free-text failure code, a lease on a final row, a long mask, another channel and runaway attempts (M06, M07, M08, M10, M13, M14)', async () => {
    const violation = { code: '23514' };
    await expect(insertRow({ destination_hmac: 'Invitee.Synthetic@example.test' })).rejects.toMatchObject(violation);
    await expect(insertRow({ status: 'sent', claimed_until: new Date() })).rejects.toMatchObject(violation);
    await expect(insertRow({ masked_destination: 'm'.repeat(121) })).rejects.toMatchObject(violation);
    await expect(insertRow({ channel: 'sms' })).rejects.toMatchObject(violation);
    const ok = await insertRow({});
    await expect(
      db.superPool.query(`UPDATE communications.secret_message SET failure_code = 'Bad Code' WHERE id = $1`, [ok.id]),
    ).rejects.toMatchObject(violation);
    await expect(
      db.superPool.query(`UPDATE communications.secret_message SET attempts = 51 WHERE id = $1`, [ok.id]),
    ).rejects.toMatchObject(violation);
  });

  it('OQ-343: a retry claim waits on the row lock and re-reads it: a row that became sent meanwhile is a duplicate, never sent twice (R02)', async () => {
    const failed = await insertRow({ status: 'failed' });
    const holder = await db.superPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM communications.secret_message WHERE id = $1 FOR UPDATE`, [failed.id]);
      const { svc, email } = service();
      const pending = svc.send(invitation(failed.source_id));
      await new Promise((r) => setTimeout(r, 400));
      await holder.query(`UPDATE communications.secret_message SET status = 'sent', sent_at = now() WHERE id = $1`, [
        failed.id,
      ]);
      await holder.query('COMMIT');
      await expect(pending).resolves.toMatchObject({ status: 'duplicate' });
      expect(email.sent).toEqual([]);
    } finally {
      holder.release();
    }
  });
});
