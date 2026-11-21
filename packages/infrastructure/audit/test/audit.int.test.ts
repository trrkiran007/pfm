import type { AuditEntry } from '@propsquare/application-kernel';
import { UuidV7Generator, withRequestTransaction } from '@propsquare/platform';
import { FixedClock } from '@propsquare/shared-kernel';
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ERASED,
  getOrCreateDataKey,
  PgAuditRecorder,
  readDataKey,
  searchAuditLog,
  shredSubject,
  type AuditSearchFilters,
} from '../src';
import { startAuditDb, type AuditTestDb } from './support/db';

let db: AuditTestDb;
const ids = new UuidV7Generator();
const clock = new FixedClock(new Date('2026-05-01T10:00:00Z'));
const kek = randomBytes(32);
const deps = { kek, ids, clock };

const TENANT_A = '0193a1c2-7b4e-7c1d-9f00-00000000000a';
const TENANT_B = '0193a1c2-7b4e-7c1d-9f00-00000000000b';
const USER = '0193a1c2-7b4e-7c1d-9f00-0000000000d1';
const meta = { requestId: 'req-1', ip: '10.1.2.3', userAgent: 'vitest' };
const subject = () => ids.next();

beforeAll(async () => {
  db = await startAuditDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const entry = (over: Partial<AuditEntry> = {}): AuditEntry => ({
  action: 'identity.user.created',
  entityType: 'user',
  entityId: null,
  tenantId: TENANT_A,
  propertyId: null,
  actorUserId: USER,
  actorKind: 'user',
  meta,
  ...over,
});

/** Record in the caller's tenant transaction, as the use cases do. */
const record = (e: AuditEntry, ctxTenant: string | null = e.tenantId) =>
  withRequestTransaction(db.appPool, { tenantId: ctxTenant }, ({ client }) =>
    new PgAuditRecorder(client, deps).record(e),
  );

const read = (
  tenantId: string | null,
  filters: AuditSearchFilters = {},
  page: { limit: number; cursor?: string } = { limit: 200 },
  opts: { k?: Buffer; scope?: 'platform' } = {},
) =>
  withRequestTransaction(db.appPool, { tenantId, ...(opts.scope ? { scope: opts.scope } : {}) }, ({ client }) =>
    searchAuditLog(client, opts.k ?? kek, filters, page),
  );

const storedRow = async (action: string, entityId: string | null = null) =>
  (
    await db.superPool.query(
      `SELECT id, before, after, pii_subject_id FROM audit.audit_log WHERE action = $1 AND ($2::uuid IS NULL OR entity_id = $2) ORDER BY occurred_at DESC, id DESC LIMIT 1`,
      [action, entityId],
    )
  ).rows[0] as {
    id: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    pii_subject_id: string | null;
  };

const dump = async () =>
  (await db.superPool.query(`SELECT string_agg(t::text, '|' ORDER BY id) AS d FROM audit.audit_log t`)).rows[0]
    .d as string;
const dumpHash = async () =>
  createHash('sha256')
    .update((await dump()) ?? '')
    .digest('hex');

describe('OQ-16 PII is stored only as {"$pii": n} and encrypted in audit_pii', () => {
  it('OQ-16: Given an entry naming PII fields, Then audit_log JSON holds only {"$pii": n} markers and audit_pii holds ciphertext', async () => {
    const s = subject();
    const e = ids.next();
    await record(
      entry({
        entityId: e,
        after: {
          email: 'ravi.k@example.test',
          mobile: '+919876543210',
          displayName: 'Ravi Kumar',
          role: 'CONSUMER',
          via: 'invitation',
        },
        pii: { subjectId: s, fields: ['email', 'mobile', 'displayName'] },
      }),
    );
    const row = await storedRow('identity.user.created', e);
    expect(row.after).toEqual({
      email: { $pii: 0 },
      mobile: { $pii: 1 },
      displayName: { $pii: 2 },
      role: 'CONSUMER',
      via: 'invitation',
    });
    expect(row.before).toBeNull();
    expect(row.pii_subject_id).toBe(s);
    const everything = JSON.stringify((await db.superPool.query('SELECT t::text AS t FROM audit.audit_log t')).rows);
    for (const secret of ['ravi.k@example.test', '+919876543210', 'Ravi Kumar'])
      expect(everything).not.toContain(secret);
    const pii = await db.superPool.query(
      'SELECT idx, tenant_id, subject_id, ciphertext FROM audit.audit_pii WHERE audit_id = $1 ORDER BY idx',
      [row.id],
    );
    expect(pii.rows.map((r) => r.idx)).toEqual([0, 1, 2]);
    for (const r of pii.rows) {
      expect(r).toMatchObject({ tenant_id: TENANT_A, subject_id: s });
      const ct = (r.ciphertext as Buffer).toString('latin1') + (r.ciphertext as Buffer).toString('base64');
      for (const secret of ['ravi.k', '9876543210', 'Ravi']) expect(ct).not.toContain(secret);
    }
    const key = await db.superPool.query(
      'SELECT wrapped_dek, shredded_at FROM audit.pii_subject_key WHERE subject_id = $1',
      [s],
    );
    expect(key.rows).toHaveLength(1);
    expect(key.rows[0].shredded_at).toBeNull();
    expect((key.rows[0].wrapped_dek as Buffer).length).toBeGreaterThan(32);
  });

  it('OQ-16: before and after share one index space; null/undefined PII values and fields not named stay as they are; non-object values are encrypted whole', async () => {
    const s = subject();
    const e = ids.next();
    await record(
      entry({
        action: 'tenancy.tenant.updated',
        entityType: 'tenant',
        entityId: e,
        before: { billingContact: { name: 'Old Name', email: 'old@example.test' }, supportPhone: null, name: 'Acme' },
        after: {
          billingContact: { name: 'New Name', email: 'new@example.test' },
          supportPhone: '+911112223334',
          note: undefined,
          name: 'Acme',
        },
        pii: { subjectId: s, fields: ['billingContact', 'supportPhone', 'note'] },
      }),
    );
    const row = await storedRow('tenancy.tenant.updated', e);
    expect(row.before).toEqual({ billingContact: { $pii: 0 }, supportPhone: null, name: 'Acme' });
    expect(row.after).toEqual({ billingContact: { $pii: 1 }, supportPhone: { $pii: 2 }, name: 'Acme' });
    const page = await read(TENANT_A, { entityId: e });
    expect(page.items[0]?.before).toEqual({
      billingContact: { name: 'Old Name', email: 'old@example.test' },
      supportPhone: null,
      name: 'Acme',
    });
    expect(page.items[0]?.after).toEqual({
      billingContact: { name: 'New Name', email: 'new@example.test' },
      supportPhone: '+911112223334',
      name: 'Acme',
    });
  });

  it('OQ-16: search reveals the PII to authorised reads of the tenant', async () => {
    const s = subject();
    const e = ids.next();
    await record(
      entry({
        entityId: e,
        after: { email: 'reveal@example.test', displayName: 'Rita' },
        pii: { subjectId: s, fields: ['email', 'displayName'] },
      }),
    );
    const page = await read(TENANT_A, { entityId: e });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.after).toEqual({ email: 'reveal@example.test', displayName: 'Rita' });
    expect(page.items[0]).toMatchObject({
      actorUserId: USER,
      actorKind: 'user',
      requestId: 'req-1',
      ip: '10.1.2.3',
      userAgent: 'vitest',
      tenantId: TENANT_A,
    });
  });

  it('OQ-16: without the KEK the values cannot be revealed (a different key fails; nothing is returned in clear)', async () => {
    const s = subject();
    const e = ids.next();
    await record(
      entry({ entityId: e, after: { email: 'kek@example.test' }, pii: { subjectId: s, fields: ['email'] } }),
    );
    const page = await read(TENANT_A, { entityId: e }, { limit: 10 }, { k: randomBytes(32) });
    expect(page.items[0]?.after?.email).toBe(ERASED);
    expect(JSON.stringify(page)).not.toContain('kek@example.test');
  });

  it('OQ-16: one data key per (tenant scope, subject): repeated entries reuse it; another subject or another tenant gets its own', async () => {
    const s1 = subject();
    const s2 = subject();
    for (const [t, s] of [
      [TENANT_A, s1],
      [TENANT_A, s1],
      [TENANT_A, s2],
      [TENANT_B, s1],
    ] as const) {
      await record(
        entry({ tenantId: t, after: { email: 'k@example.test' }, pii: { subjectId: s, fields: ['email'] } }),
      );
    }
    const keys = await db.superPool.query(
      'SELECT tenant_scope, subject_id, wrapped_dek FROM audit.pii_subject_key WHERE subject_id = ANY($1::uuid[]) ORDER BY tenant_scope, subject_id',
      [[s1, s2]],
    );
    expect(keys.rows).toHaveLength(3);
    const wrapped = keys.rows.map((r) => (r.wrapped_dek as Buffer).toString('hex'));
    expect(new Set(wrapped).size).toBe(3);
  });

  it('OQ-16: concurrent first use of a subject key converges on ONE key and every record stays decryptable', async () => {
    const s = subject();
    const rows = Array.from({ length: 8 }, (_v, i) => ({ e: ids.next(), email: `race${i}@example.test` }));
    await Promise.all(
      rows.map((r) =>
        record(entry({ entityId: r.e, after: { email: r.email }, pii: { subjectId: s, fields: ['email'] } })),
      ),
    );
    const keys = await db.superPool.query(
      'SELECT count(*)::int AS n FROM audit.pii_subject_key WHERE subject_id = $1',
      [s],
    );
    expect(keys.rows[0].n).toBe(1);
    const page = await read(TENANT_A, { actorUserId: USER }, { limit: 200 });
    for (const r of rows) expect(page.items.find((i) => i.entityId === r.e)?.after).toEqual({ email: r.email });
  });

  it("OQ-16: the audit row and its PII side-car are written in the caller's transaction: a rollback leaves neither (nor a key)", async () => {
    const s = subject();
    const e = ids.next();
    await expect(
      withRequestTransaction(db.appPool, { tenantId: TENANT_A }, async ({ client }) => {
        await new PgAuditRecorder(client, deps).record(
          entry({ entityId: e, after: { email: 'rollback@example.test' }, pii: { subjectId: s, fields: ['email'] } }),
        );
        throw new Error('business rule failed after auditing');
      }),
    ).rejects.toThrow(/business rule/);
    expect(
      (await db.superPool.query('SELECT count(*)::int AS n FROM audit.audit_log WHERE entity_id = $1', [e])).rows[0].n,
    ).toBe(0);
    expect(
      (await db.superPool.query('SELECT count(*)::int AS n FROM audit.audit_pii WHERE subject_id = $1', [s])).rows[0].n,
    ).toBe(0);
    expect(
      (await db.superPool.query('SELECT count(*)::int AS n FROM audit.pii_subject_key WHERE subject_id = $1', [s]))
        .rows[0].n,
    ).toBe(0);
  });

  it('OQ-16: bigint values (money) are stored as decimal strings; non-object before/after is refused', async () => {
    const e = ids.next();
    await record(
      entry({ action: 'receivables.payment.recorded', entityId: e, after: { amountMinor: 12345678901234567890n } }),
    );
    expect((await storedRow('receivables.payment.recorded', e)).after).toEqual({ amountMinor: '12345678901234567890' });
    await expect(record(entry({ after: ['a'] as unknown as Record<string, unknown> }))).rejects.toThrow(
      /plain objects/,
    );
  });

  it('OQ-16: forged or swapped ciphertext is rejected: a ciphertext copied onto another audit row is shown as [erased], never as data', async () => {
    const s = subject();
    const victim = ids.next();
    const forged = ids.next();
    await record(
      entry({ entityId: victim, after: { email: 'victim@example.test' }, pii: { subjectId: s, fields: ['email'] } }),
    );
    const v = await storedRow('identity.user.created', victim);
    const ct = (await db.superPool.query('SELECT ciphertext FROM audit.audit_pii WHERE audit_id = $1', [v.id])).rows[0]
      .ciphertext as Buffer;
    const forgedId = ids.next();
    await db.superPool.query(
      `INSERT INTO audit.audit_log (id, tenant_id, actor_kind, action, entity_type, entity_id, after, pii_subject_id, occurred_at)
       VALUES ($1, $2, 'user', 'identity.user.forged', 'user', $3, '{"email": {"$pii": 0}}', $4, now())`,
      [forgedId, TENANT_A, forged, s],
    );
    await db.superPool.query(
      'INSERT INTO audit.audit_pii (audit_id, occurred_at, idx, tenant_id, subject_id, ciphertext) SELECT $1, occurred_at, 0, $2, $3, $4 FROM audit.audit_log WHERE id = $1',
      [forgedId, TENANT_A, s, ct],
    );
    const page = await read(TENANT_A, { entityId: forged });
    expect(page.items[0]?.after).toEqual({ email: ERASED });
  });
});

describe('OQ-16 crypto-shredding (ADM-08 precursor)', () => {
  it('OQ-16: shredSubject makes the PII [erased] in search while the audit rows themselves are untouched', async () => {
    const s = subject();
    const e1 = ids.next();
    const e2 = ids.next();
    await record(
      entry({
        entityId: e1,
        after: { email: 'shred1@example.test', displayName: 'Sam', role: 'CONSUMER' },
        pii: { subjectId: s, fields: ['email', 'displayName'] },
      }),
    );
    await record(
      entry({
        action: 'identity.user.updated',
        entityId: e2,
        before: { mobile: '+919000000001' },
        after: { mobile: '+919000000002' },
        pii: { subjectId: s, fields: ['mobile'] },
      }),
    );
    expect((await read(TENANT_A, { entityId: e1 })).items[0]?.after).toEqual({
      email: 'shred1@example.test',
      displayName: 'Sam',
      role: 'CONSUMER',
    });

    const rowsBefore = await dumpHash();
    const piiBefore = (
      await db.superPool.query('SELECT count(*)::int AS n FROM audit.audit_pii WHERE subject_id = $1', [s])
    ).rows[0].n;
    const shredded = await withRequestTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
      shredSubject(client, s),
    );
    expect(shredded).toBe(1);

    expect((await read(TENANT_A, { entityId: e1 })).items[0]?.after).toEqual({
      email: ERASED,
      displayName: ERASED,
      role: 'CONSUMER',
    });
    const second = (await read(TENANT_A, { entityId: e2 })).items[0];
    expect(second?.before).toEqual({ mobile: ERASED });
    expect(second?.after).toEqual({ mobile: ERASED });
    // Audit rows are unchanged (byte for byte), and the ciphertexts are still there but useless.
    expect(await dumpHash()).toBe(rowsBefore);
    expect(
      (await db.superPool.query('SELECT count(*)::int AS n FROM audit.audit_pii WHERE subject_id = $1', [s])).rows[0].n,
    ).toBe(piiBefore);
    const key = await db.superPool.query(
      'SELECT wrapped_dek, shredded_at FROM audit.pii_subject_key WHERE subject_id = $1',
      [s],
    );
    expect(key.rows[0].wrapped_dek).toBeNull();
    expect(key.rows[0].shredded_at).toBeInstanceOf(Date);
  });

  it('ADR-0014 (0008): a live key may be re-wrapped only with a higher kek_version', async () => {
    const s = subject();
    await record(entry({ after: { email: 'rotate@example.test' }, pii: { subjectId: s, fields: ['email'] } }));
    await expect(
      db.superPool.query(`UPDATE audit.pii_subject_key SET wrapped_dek = '\\x0102' WHERE subject_id = $1`, [s]),
    ).rejects.toThrow(/higher kek_version/);
    const r = await db.superPool.query(
      `UPDATE audit.pii_subject_key SET wrapped_dek = '\\x0102', kek_version = kek_version + 1 WHERE subject_id = $1`,
      [s],
    );
    expect(r.rowCount).toBe(1);
  });

  it('OQ-16: shredding is idempotent and a shredded key can never be restored', async () => {
    const s = subject();
    await record(entry({ after: { email: 'once@example.test' }, pii: { subjectId: s, fields: ['email'] } }));
    expect(
      await withRequestTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) => shredSubject(client, s)),
    ).toBe(1);
    expect(
      await withRequestTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) => shredSubject(client, s)),
    ).toBe(0);
    await expect(
      db.superPool.query(
        `UPDATE audit.pii_subject_key SET wrapped_dek = '\\x0102', shredded_at = NULL WHERE subject_id = $1`,
        [s],
      ),
    ).rejects.toThrow();
    await expect(
      db.superPool.query(`UPDATE audit.pii_subject_key SET wrapped_dek = '\\x0102' WHERE subject_id = $1`, [s]),
    ).rejects.toThrow(/shredded or re-wrapped/);
    await expect(db.superPool.query('DELETE FROM audit.pii_subject_key WHERE subject_id = $1', [s])).rejects.toThrow(
      /never deleted/,
    );
    const stillGone = await withRequestTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
      readDataKey(client, kek, TENANT_A, s),
    );
    expect(stillGone).toBeNull();
  });

  it('OQ-16: new records for a shredded subject store {"$pii": null}, no ciphertext and no new key; the rest of the record is kept', async () => {
    const s = subject();
    await record(entry({ after: { email: 'before@example.test' }, pii: { subjectId: s, fields: ['email'] } }));
    await withRequestTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) => shredSubject(client, s));
    const e = ids.next();
    await record(
      entry({
        action: 'identity.user.updated',
        entityId: e,
        before: { email: 'late@example.test' },
        after: { email: 'later@example.test', role: 'AUDITOR' },
        pii: { subjectId: s, fields: ['email'] },
      }),
    );
    const row = await storedRow('identity.user.updated', e);
    expect(row.before).toEqual({ email: { $pii: null } });
    expect(row.after).toEqual({ email: { $pii: null }, role: 'AUDITOR' });
    expect(
      (await db.superPool.query('SELECT count(*)::int AS n FROM audit.audit_pii WHERE audit_id = $1', [row.id])).rows[0]
        .n,
    ).toBe(0);
    expect(JSON.stringify(await dump())).not.toContain('later@example.test');
    expect((await read(TENANT_A, { entityId: e })).items[0]?.after).toEqual({ email: ERASED, role: 'AUDITOR' });
    expect(
      (await db.superPool.query('SELECT count(*)::int AS n FROM audit.pii_subject_key WHERE subject_id = $1', [s]))
        .rows[0].n,
    ).toBe(1);
  });

  it('OQ-16: shredding one subject leaves other subjects readable', async () => {
    const s1 = subject();
    const s2 = subject();
    const e1 = ids.next();
    const e2 = ids.next();
    await record(
      entry({ entityId: e1, after: { email: 'gone@example.test' }, pii: { subjectId: s1, fields: ['email'] } }),
    );
    await record(
      entry({ entityId: e2, after: { email: 'stays@example.test' }, pii: { subjectId: s2, fields: ['email'] } }),
    );
    await withRequestTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) => shredSubject(client, s1));
    expect((await read(TENANT_A, { entityId: e1 })).items[0]?.after).toEqual({ email: ERASED });
    expect((await read(TENANT_A, { entityId: e2 })).items[0]?.after).toEqual({ email: 'stays@example.test' });
  });

  it('OQ-16: erasure of a person known in two tenants: a tenant context shreds only its own scope; the system role shreds every scope', async () => {
    const s = subject();
    const ea = ids.next();
    const eb = ids.next();
    await record(
      entry({
        tenantId: TENANT_A,
        entityId: ea,
        after: { email: 'two@example.test' },
        pii: { subjectId: s, fields: ['email'] },
      }),
    );
    await record(
      entry({
        tenantId: TENANT_B,
        entityId: eb,
        after: { email: 'two@example.test' },
        pii: { subjectId: s, fields: ['email'] },
      }),
    );
    expect(
      await withRequestTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) => shredSubject(client, s)),
    ).toBe(1);
    expect((await read(TENANT_A, { entityId: ea })).items[0]?.after).toEqual({ email: ERASED });
    expect((await read(TENANT_B, { entityId: eb })).items[0]?.after).toEqual({ email: 'two@example.test' });
    const client = await db.systemPool.connect();
    try {
      expect(await shredSubject(client, s)).toBe(1);
    } finally {
      client.release();
    }
    expect((await read(TENANT_B, { entityId: eb })).items[0]?.after).toEqual({ email: ERASED });
  });

  it('OQ-16: platform-level records (no tenant, e.g. a user created by invitation) use the platform scope and shred the same way', async () => {
    const s = subject();
    const e = ids.next();
    await record(
      entry({
        tenantId: null,
        entityId: e,
        after: { email: 'platform@example.test' },
        pii: { subjectId: s, fields: ['email'] },
      }),
      null,
    );
    const key = await db.superPool.query('SELECT tenant_scope FROM audit.pii_subject_key WHERE subject_id = $1', [s]);
    expect(key.rows[0].tenant_scope).toBe('00000000-0000-0000-0000-000000000000');
    expect((await read(null, { entityId: e }, { limit: 10 }, { scope: 'platform' })).items[0]?.after).toEqual({
      email: 'platform@example.test',
    });
    expect((await read(TENANT_A, { entityId: e })).items).toEqual([]); // not visible in a tenant's log
    await withRequestTransaction(db.appPool, { tenantId: null, scope: 'platform' }, ({ client }) =>
      shredSubject(client, s),
    );
    expect((await read(null, { entityId: e }, { limit: 10 }, { scope: 'platform' })).items[0]?.after).toEqual({
      email: ERASED,
    });
  });
});

describe('NFR-08 audit isolation between tenants', () => {
  it("NFR-08: tenant A cannot read tenant B audit rows, PII or keys (search, and raw SELECT with A's context)", async () => {
    const s = subject();
    const e = ids.next();
    await record(
      entry({
        tenantId: TENANT_B,
        entityId: e,
        action: 'identity.user.created',
        after: { email: 'b-only@example.test' },
        pii: { subjectId: s, fields: ['email'] },
      }),
    );
    await record(entry({ tenantId: TENANT_A, action: 'tenancy.property.created' }));
    const a = await read(TENANT_A, {}, { limit: 1000 });
    expect(a.items.length).toBeGreaterThan(3);
    for (const i of a.items) expect(i.tenantId).toBe(TENANT_A);
    expect(a.items.find((i) => i.entityId === e)).toBeUndefined();
    expect((await read(TENANT_A, { entityId: e })).items).toEqual([]);
    const b = await read(TENANT_B, {}, { limit: 1000 });
    for (const i of b.items) expect(i.tenantId).toBe(TENANT_B);
    const raw = await withRequestTransaction(db.appPool, { tenantId: TENANT_A }, async ({ client }) => ({
      log: (await client.query('SELECT count(*)::int AS n FROM audit.audit_log WHERE tenant_id = $1', [TENANT_B]))
        .rows[0].n,
      pii: (await client.query('SELECT count(*)::int AS n FROM audit.audit_pii WHERE tenant_id = $1', [TENANT_B]))
        .rows[0].n,
      keys: (
        await client.query('SELECT count(*)::int AS n FROM audit.pii_subject_key WHERE tenant_scope = $1', [TENANT_B])
      ).rows[0].n,
      pii2: (await client.query('SELECT count(*)::int AS n FROM audit.audit_pii WHERE subject_id = $1', [s])).rows[0].n,
    }));
    expect(raw).toEqual({ log: 0, pii: 0, keys: 0, pii2: 0 });
    // Without any context: nothing at all.
    expect((await db.appPool.query('SELECT count(*)::int AS n FROM audit.audit_log')).rows[0].n).toBe(0);
  });

  it('NFR-08: a tenant cannot write audit rows for another tenant (WITH CHECK)', async () => {
    await expect(
      withRequestTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
        new PgAuditRecorder(client, deps).record(entry({ tenantId: TENANT_B })),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it("NFR-08: getOrCreateDataKey cannot reach another tenant's key (RLS on pii_subject_key)", async () => {
    const s = subject();
    await record(
      entry({ tenantId: TENANT_B, after: { email: 'x@example.test' }, pii: { subjectId: s, fields: ['email'] } }),
    );
    const seen = await withRequestTransaction(db.appPool, { tenantId: TENANT_A }, ({ client }) =>
      readDataKey(client, kek, TENANT_B, s),
    );
    expect(seen).toBeUndefined();
    const own = await withRequestTransaction(db.appPool, { tenantId: TENANT_B }, ({ client }) =>
      getOrCreateDataKey(client, kek, TENANT_B, s),
    );
    expect(own).toHaveLength(32);
  });
});

describe('ADM-02 search at the infrastructure level', () => {
  it('ADM-02: filters (actor, entity, exact action, action prefix, action prefix list, date range, property) and keyset pagination', async () => {
    const t = '0193a1c2-7b4e-7c1d-9f00-0000000000ee';
    const prop = ids.next();
    const actor = ids.next();
    const mk = (action: string, at: string, over: Partial<AuditEntry> = {}) => {
      clock.set(new Date(at));
      return record(entry({ tenantId: t, actorUserId: actor, action, ...over }));
    };
    await mk('tenancy.property.created', '2026-06-01T00:00:00Z', { propertyId: prop, entityType: 'property' });
    await mk('tenancy.property.updated', '2026-06-02T00:00:00Z', { propertyId: prop, entityType: 'property' });
    await mk('receivables.invoice.posted', '2026-06-03T00:00:00Z', { entityType: 'invoice' });
    await mk('receivables.payment.recorded', '2026-06-04T00:00:00Z', { entityType: 'payment' });
    await mk('identity.login.succeeded', '2026-06-05T00:00:00Z');
    clock.set(new Date('2026-05-01T10:00:00Z'));
    const actions = async (f: AuditSearchFilters) => (await read(t, f)).items.map((i) => i.action);
    expect((await actions({})).length).toBe(5);
    expect(await actions({ action: 'tenancy.property.' })).toEqual([
      'tenancy.property.updated',
      'tenancy.property.created',
    ]);
    expect(await actions({ action: 'tenancy.property.updated' })).toEqual(['tenancy.property.updated']);
    expect(await actions({ actionPrefixes: ['receivables.'] })).toEqual([
      'receivables.payment.recorded',
      'receivables.invoice.posted',
    ]);
    expect(await actions({ actionPrefixes: ['receivables.invoice.', 'identity.'] })).toEqual([
      'identity.login.succeeded',
      'receivables.invoice.posted',
    ]);
    expect(await actions({ entityType: 'invoice' })).toEqual(['receivables.invoice.posted']);
    expect(await actions({ propertyId: prop })).toHaveLength(2);
    expect(await actions({ actorUserId: actor })).toHaveLength(5);
    expect(await actions({ from: new Date('2026-06-03T00:00:00Z'), to: new Date('2026-06-05T00:00:00Z') })).toEqual([
      'receivables.payment.recorded',
      'receivables.invoice.posted',
    ]);
    expect(await actions({ action: '%.' })).toEqual([]);
    const p1 = await read(t, {}, { limit: 2 });
    expect(p1.items.map((i) => i.action)).toEqual(['identity.login.succeeded', 'receivables.payment.recorded']);
    expect(p1.nextCursor).toBeTruthy();
    const p2 = await read(t, {}, { limit: 2, cursor: p1.nextCursor as string });
    expect(p2.items.map((i) => i.action)).toEqual(['receivables.invoice.posted', 'tenancy.property.updated']);
    const p3 = await read(t, {}, { limit: 2, cursor: p2.nextCursor as string });
    expect(p3.items.map((i) => i.action)).toEqual(['tenancy.property.created']);
    expect(p3.nextCursor).toBeNull();
  });
});
