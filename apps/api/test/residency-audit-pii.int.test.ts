import { PgAuditReader } from '@propsquare/infrastructure-audit';
import { SystemClock, UuidV7Generator } from '@propsquare/platform';
import { shredSubject } from '@propsquare/infrastructure-audit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { expectStatus } from './support/registry';
import { buildWorld, createProperty, createStaff, type World } from './support/world';

/**
 * M5 / ADR-0014 addendum A: personal data in audit rows is keyed to the person's subject, the linked user id when
 * there is one, otherwise the keyed identifier subject that identity uses for invitees. Erasing the subject makes
 * the personal data read back as `[erased]`.
 */
let h: Harness;
let w: World;

beforeAll(async () => {
  h = await startHarness();
  w = await buildWorld(h);
  // The API's audit KEK in development and test (composition/build.ts DEV_KEK).
  reader = new PgAuditReader(h.built.pool, Buffer.alloc(32, 7), { ids: new UuidV7Generator(), clock: new SystemClock() });
}, 240_000);
afterAll(async () => {
  h?.clock.reset();
  await h?.close();
});

const admin = () => w.alpha.admin.accessToken;
let counter = 0;
const mobile = () => `+919755${String(++counter + 400000).padStart(6, '0')}`;

let reader: PgAuditReader;

async function auditRow(action: string, entityId: string): Promise<{ pii_subject_id: string | null }> {
  const r = await h.db.superPool.query(
    `SELECT pii_subject_id FROM audit.audit_log WHERE action = $1 AND entity_id = $2 ORDER BY occurred_at DESC LIMIT 1`,
    [action, entityId],
  );
  return r.rows[0] as { pii_subject_id: string | null };
}

async function readBack(action: string, entityId: string): Promise<Record<string, unknown> | undefined> {
  const page = await reader.search(w.alpha.tenantId, w.alpha.admin.userId, { action, entityId } as never, { limit: 50 });
  const row = (page as unknown as { items: Array<{ entityId?: string; after?: Record<string, unknown> }> }).items?.find(
    (i) => i.entityId === entityId,
  );
  return row?.after;
}

async function erase(subjectId: string): Promise<void> {
  const client = await h.db.superPool.connect();
  try {
    await shredSubject(client, subjectId);
  } finally {
    client.release();
  }
}

describe('M5 / ADR-0014 addendum A: residency audit PII is keyed to the person, and erasure hides it', () => {
  it('M5 / ADR-0014: an unlinked member is keyed to a person subject (not the member id); erasing it reads the PII back as [erased]', async () => {
    const pid = await createProperty(h, admin(), 'PII Member');
    const name = `Subject Probe ${counter}`;
    const m = await expectStatus(
      await h.post(`/properties/${pid}/members`, admin(), { name, mobile: mobile() }),
      201,
    );
    const row = await auditRow('residency.member.created', m.id);
    expect(row.pii_subject_id).toBeTruthy();
    expect(row.pii_subject_id).not.toBe(m.id);
    expect(await readBack('residency.member.created', m.id)).toMatchObject({ name });
    await erase(row.pii_subject_id as string);
    expect(await readBack('residency.member.created', m.id)).toMatchObject({ name: '[erased]' });
  });

  it('M5 / ADR-0014: a join request is keyed to the requesting user, its PII is in the side-car and erasure hides it', async () => {
    const pid = await createProperty(h, admin(), 'PII Join');
    const code = (await expectStatus(await h.post(`/properties/${pid}/join-code`, admin(), {}), 200)).code as string;
    const joiner = await createStaff(h, w.beta.admin.accessToken, 'CONSUMER', [w.beta.p1], 'piijoin');
    const name = `Joiner Probe ${counter}`;
    const req = await expectStatus(
      await h.post('/join-requests', joiner.accessToken, { code, name, mobile: mobile() }),
      201,
    );
    const row = await auditRow('residency.join-request.submitted', req.id);
    expect(row.pii_subject_id).toBe(joiner.userId);
    expect(await readBack('residency.join-request.submitted', req.id)).toMatchObject({ name });
    await erase(joiner.userId);
    expect(await readBack('residency.join-request.submitted', req.id)).toMatchObject({ name: '[erased]' });
  });
});
