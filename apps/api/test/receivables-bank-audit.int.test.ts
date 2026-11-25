import { decryptValue, readDataKey } from '@propsquare/infrastructure-audit';
import { withRequestTransaction } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { buildWorld, createProperty, type TenantWorld } from './support/world';

/**
 * D1 / ADR-0014 / RWA-01: bank details in the audit trail are protected fields. The raw rows hold nothing in clear, the
 * protected values open under the audit key (never the receivables key), and they carry the masked view (OQ-85),
 * because audit readers are shown them.
 */
let h: Harness;
let a: TenantWorld;
let p: string;
let entity: string;

/** The development fallbacks of the composition root. */
const AUDIT_KEY = Buffer.alloc(32, 7);
const RECEIVABLES_KEY = Buffer.alloc(32, 11);

const OLD = {
  accountHolderName: 'Audit Old Holder',
  accountNumber: '619283746501',
  ifsc: 'OLDD0AUDIT1',
  bankName: 'Audit Old Synthetic Bank',
};
const NEW = {
  accountHolderName: 'Audit New Holder',
  accountNumber: '728394650112',
  ifsc: 'NEWW0AUDIT2',
  bankName: 'Audit New Synthetic Bank',
};
const masked = (b: typeof OLD) => ({
  accountHolderName: b.accountHolderName,
  accountNumberMasked: `XXXXXXXX${b.accountNumber.slice(-4)}`,
  ifsc: b.ifsc,
  bankName: b.bankName,
});

beforeAll(async () => {
  h = await startHarness();
  a = (await buildWorld(h)).alpha;
  p = await createProperty(h, a.admin.accessToken, 'Bank Audit Property');
  const created = await h.req('post', `/properties/${p}/collecting-entities`, {
    token: a.admin.accessToken,
    body: { legalName: 'Bank Audit Trust', bank: OLD },
    headers: { 'Idempotency-Key': 'bank-audit-create-key-0001' },
  });
  expect(created.status).toBe(201);
  entity = created.body.id as string;
  const edit = await h.patch(`/properties/${p}/collecting-entities/${entity}`, a.admin.accessToken, {
    version: 1,
    bank: NEW,
  });
  expect(edit.status).toBe(200);
  const rename = await h.patch(`/properties/${p}/collecting-entities/${entity}`, a.admin.accessToken, {
    version: 2,
    legalName: 'Bank Audit Trust Renamed',
  });
  expect(rename.status).toBe(200);
}, 300_000);
afterAll(async () => {
  await h?.close();
});

interface Row {
  id: string;
  action: string;
  pii_subject_id: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
}
const rows = async (): Promise<Row[]> =>
  (
    await h.db.superPool.query<Row>(
      `SELECT id, action, pii_subject_id, before, after FROM audit.audit_log WHERE entity_id = $1 ORDER BY occurred_at, id`,
      [entity],
    )
  ).rows;

/** The protected values of one audit row, opened with a key. */
async function opened(row: Row, kek: Buffer): Promise<{ before: unknown; after: unknown }> {
  const { rows: cipher } = await h.db.superPool.query<{ idx: number; ciphertext: Buffer }>(
    `SELECT idx, ciphertext FROM audit.audit_pii WHERE audit_id = $1`,
    [row.id],
  );
  const dek = await withRequestTransaction(h.db.appPool, { tenantId: a.tenantId }, ({ client }) =>
    readDataKey(client, kek, a.tenantId, row.pii_subject_id!),
  );
  const value = (side: Record<string, unknown> | null) => {
    const ref = side?.bankDetails as { $pii: number } | undefined;
    if (!ref) return undefined;
    return decryptValue(dek!, cipher.find((c) => c.idx === ref.$pii)!.ciphertext, row.id, ref.$pii);
  };
  return { before: value(row.before), after: value(row.after) };
}

describe('ADR-0014 / RWA-01 bank details in the audit trail', () => {
  it('ADM-01: a bank edit stores before and after as references to protected fields', async () => {
    const [, edit] = await rows();
    expect(edit!.action).toBe('receivables.collecting_entity.updated');
    expect(edit!.pii_subject_id).toBe(entity);
    expect(edit!.before!.bankDetails).toEqual({ $pii: 0 });
    expect(edit!.after.bankDetails).toEqual({ $pii: 1 });
    expect(edit!.after.bankDetailsChanged).toBe(true);
  });

  it('ADM-01: the create stores the details it set as a protected field', async () => {
    const [created] = await rows();
    expect(created!.action).toBe('receivables.collecting_entity.created');
    expect(created!.after.bankDetails).toEqual({ $pii: 0 });
    expect(await opened(created!, AUDIT_KEY)).toEqual({ before: undefined, after: masked(OLD) });
  });

  it('ADR-0014: the raw audit rows and the side-car hold no bank value in clear', async () => {
    const { rows: log } = await h.db.superPool.query<{ t: string }>(
      `SELECT row_to_json(l)::text AS t FROM audit.audit_log l`,
    );
    const { rows: side } = await h.db.superPool.query<{ ciphertext: Buffer }>(`SELECT ciphertext FROM audit.audit_pii`);
    expect(side.length).toBeGreaterThanOrEqual(3);
    const raw = [...log.map((r) => r.t), ...side.map((r) => r.ciphertext.toString('latin1'))].join('\n');
    for (const secret of [...Object.values(OLD), ...Object.values(NEW)]) expect(raw, secret).not.toContain(secret);
  });

  it('ADM-01 / OQ-85: the protected values open to the masked before and after', async () => {
    const [, edit] = await rows();
    expect(await opened(edit!, AUDIT_KEY)).toEqual({ before: masked(OLD), after: masked(NEW) });
  });

  it('ADR-0014 / PI-16: they are under the audit key: the receivables key does not open them', async () => {
    const [, edit] = await rows();
    await expect(opened(edit!, RECEIVABLES_KEY)).rejects.toThrow();
  });

  it('ADM-02 / RWA-01: an audit reader sees the masked values and never a full account number', async () => {
    const res = await h.get('/audit-logs', a.admin.accessToken, { entityId: entity });
    expect(res.status).toBe(200);
    const edit = (res.body.items as Row[]).find(
      (r) => r.action === 'receivables.collecting_entity.updated' && r.after.bankDetailsChanged === true,
    );
    expect(edit?.before?.bankDetails).toEqual(masked(OLD));
    expect(edit?.after.bankDetails).toEqual(masked(NEW));
    for (const full of [OLD.accountNumber, NEW.accountNumber]) expect(res.text).not.toContain(full);
  });

  it('ADM-01: an edit that leaves the bank details alone records none', async () => {
    const [, , rename] = await rows();
    expect(rename!.after.bankDetailsChanged).toBe(false);
    expect(rename!.before).not.toHaveProperty('bankDetails');
    expect(rename!.after).not.toHaveProperty('bankDetails');
  });
});
