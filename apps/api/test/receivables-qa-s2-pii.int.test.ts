import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLoggedHarness, type LoggedHarness } from './support/logged-harness';
import {
  BANK,
  cancelInvoice,
  LINE,
  makeProperty,
  newKey,
  postInvoice,
  sql,
  unitBody,
  type PropertyFixture,
} from './support/receivables-s2';
import { expectStatus } from './support/registry';
import { buildWorld, type TenantWorld } from './support/world';

/**
 * Independent contract-tester suite, I4 slice 2 personal data (OQ-78, ADR-0014, ADR-0015, CLAUDE.md sections 10 and 11):
 * the bill-to name of an invoice is never in clear in any receivables table, event, idempotency record, audit row or log
 * line. The sentinel strings below appear nowhere else in the test inputs except the member the invoices are billed to.
 */
let h: LoggedHarness;
let a: TenantWorld;
let token: string;
let P: PropertyFixture;
let member: string;
const NAME = 'Zanzibar Quillfeather';
const MOBILE = '+919811122233';
const MEMBER_ONLY = 'Marmaduke Pennywhistle';
let memberOnly: string;
const posted: Array<{ id: string; number: string }> = [];

beforeAll(async () => {
  h = await startLoggedHarness();
  a = (await buildWorld(h)).alpha;
  token = a.admin.accessToken;
  P = await makeProperty(h, token, 'Pii One', { unitCodes: ['V-001!', 'V-002'] });
  member = (await expectStatus(await h.post(`/properties/${P.id}/members`, token, { name: NAME, mobile: MOBILE }), 201))
    .id as string;
  memberOnly = (
    await expectStatus(
      await h.post(`/properties/${P.id}/members`, token, { name: MEMBER_ONLY, mobile: '+919811122244' }),
      201,
    )
  ).id as string;
  await expectStatus(
    await h.post(`/properties/${P.id}/units/${P.units['V-001']}/occupancies`, token, {
      memberId: member,
      type: 'owner',
      startDate: '2026-01-01',
      isPrimary: true,
    }),
    201,
  );
}, 400_000);
afterAll(async () => {
  await h?.close();
});

const rows = <T extends Record<string, unknown>>(text: string, params: unknown[] = []) => sql<T>(h, text, params);

describe('OQ-78 / ADR-0014 the bill-to name is sealed everywhere it is stored', () => {
  it('OQ-78: reads show the name of the occupant while the key lives (unit and member targets)', async () => {
    const k = newKey(h);
    const viaUnit = await postInvoice(h, token, P.id, unitBody(P.units['V-001']!), k);
    expect(viaUnit.status, JSON.stringify(viaUnit.body)).toBe(201);
    expect(viaUnit.body.billTo).toEqual({ memberId: member, name: NAME });
    const replay = await postInvoice(h, token, P.id, unitBody(P.units['V-001']!), k);
    expect(replay.body.billTo).toEqual({ memberId: member, name: NAME });
    const viaMember = await postInvoice(h, token, P.id, { target: { memberId: memberOnly }, lines: [LINE] });
    expect(viaMember.body.billTo.name).toBe(MEMBER_ONLY);
    const cancelK = newKey(h);
    const cancelled = await cancelInvoice(
      h,
      token,
      P.id,
      viaUnit.body.id,
      { reason: 'Name check', version: 1 },
      cancelK,
    );
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.billTo.name).toBe(NAME);
    const again = await cancelInvoice(h, token, P.id, viaUnit.body.id, { reason: 'Name check', version: 1 }, cancelK);
    expect(again.body.billTo.name).toBe(NAME);
    for (const x of [viaUnit, viaMember]) posted.push(x.body);
    // Some refused calls too, so the logs and denial rows are exercised.
    await postInvoice(h, token, P.id, { target: {}, lines: [] });
    await postInvoice(h, token, P.id, unitBody('0196f4f0-9999-7aaa-8bbb-0000000000cc'));
    await h.get(`/properties/${P.id}/invoices`, token, { limit: 200, fields: 'billTo' });
    await h.get(`/properties/${P.id}/invoices/${viaUnit.body.id}`, token, { include: 'lines' });
    await h.get(`/properties/${P.id}/accounts`, token);
  });

  it('OQ-78: no receivables table holds either name or the mobile number in clear (text, json or raw bytes)', async () => {
    const tables = await rows<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'receivables' AND table_type = 'BASE TABLE'`,
    );
    expect(tables.length).toBeGreaterThan(8);
    for (const t of tables) {
      for (const needle of [NAME, MEMBER_ONLY, MOBILE, 'Quillfeather', 'Pennywhistle']) {
        const hex = Buffer.from(needle, 'utf8').toString('hex');
        const hit = await rows(
          `SELECT 1 FROM receivables.${t.table_name} x
            WHERE lower(x::text) LIKE '%' || lower($1) || '%' OR x::text LIKE '%' || $2 || '%'
               OR strpos(lower(to_json(x)::text), lower($1)) > 0 LIMIT 1`,
          [needle, hex],
        );
        expect(hit, `receivables.${t.table_name} must not contain "${needle}"`).toEqual([]);
      }
    }
  });

  it('OQ-78: the sealed value exists beside the member id, is not the name, and the stored idempotent response has name null', async () => {
    const inv = await rows<{ bill_to_member_id: string; len: number; hex: string }>(
      `SELECT bill_to_member_id, length(bill_to_sealed) AS len, encode(bill_to_sealed, 'hex') AS hex FROM receivables.invoice WHERE property_id = $1 AND bill_to_member_id IS NOT NULL`,
      [P.id],
    );
    expect(inv.length).toBeGreaterThanOrEqual(2);
    expect(inv.every((r) => r.len > NAME.length)).toBe(true);
    expect(new Set(inv.map((r) => r.hex)).size).toBe(inv.length); // a fresh nonce per seal
    const stored = await rows<{ response: unknown }>(
      `SELECT response FROM receivables.idempotency_key WHERE tenant_id = $1 AND response IS NOT NULL`,
      [a.tenantId],
    );
    expect(stored.length).toBeGreaterThanOrEqual(3);
    const withBillTo = stored
      .map((r) => r.response as { billTo?: { name: string | null } | null })
      .filter((r) => r.billTo);
    expect(withBillTo.length).toBeGreaterThanOrEqual(3);
    for (const r of withBillTo) expect(r.billTo!.name).toBeNull();
  });

  it('OQ-78: no audit row about an invoice or an access denial carries the names', async () => {
    const audit = await rows<{ t: string }>(
      `SELECT (coalesce(before::text,'') || coalesce(after::text,'') || coalesce(action,'') || coalesce(entity_type,'')) AS t FROM audit.audit_log
        WHERE tenant_id = $1 AND (entity_type IN ('invoice', 'billable_account') OR action LIKE 'receivables.%' OR action = 'access.denied')`,
      [a.tenantId],
    );
    expect(audit.length).toBeGreaterThan(3);
    for (const r of audit) {
      expect(r.t).not.toMatch(/Zanzibar|Quillfeather|Marmaduke|Pennywhistle|98111222/i);
    }
  });

  it('OQ-78: events (outbox payloads) carry ids, dates, paise and states only', async () => {
    const ev = await rows<{ type: string; payload: Record<string, unknown> }>(
      `SELECT type, payload FROM receivables.outbox_event WHERE property_id = $1 AND type LIKE 'receivables.invoice.%'`,
      [P.id],
    );
    expect(ev.length).toBeGreaterThanOrEqual(3);
    for (const e of ev) {
      const text = JSON.stringify(e.payload);
      expect(text).not.toMatch(
        /Zanzibar|Quillfeather|Marmaduke|Pennywhistle|INV\d?\/\d{4}\/|QA Slice Two Trust|510020030040/,
      );
      for (const v of Object.values(e.payload)) expect(['string', 'number', 'boolean']).toContain(typeof v);
    }
  });

  it('CLAUDE.md section 10: no log line carries a name, a mobile number, bank details or a document number', async () => {
    const logs = h.logs();
    expect(logs.length).toBeGreaterThan(1000);
    for (const needle of [
      NAME,
      MEMBER_ONLY,
      'Zanzibar',
      'Quillfeather',
      'Pennywhistle',
      MOBILE,
      '9811122233',
      BANK.accountNumber,
      BANK.ifsc,
      'QA Slice Two Trust',
    ])
      expect(logs.includes(needle), `logs must not contain ${needle}`).toBe(false);
    for (const p of posted) expect(logs.includes(p.number), 'no document number in logs').toBe(false);
  });

  it('OQ-78: after the subject key is shredded the name reads as null (also on replay) and nothing fails; the invoice row stays', async () => {
    const k = newKey(h);
    const inv = await postInvoice(h, token, P.id, unitBody(P.units['V-001']!), k);
    expect(inv.status).toBe(201);
    expect(inv.body.billTo.name).toBe(NAME);
    const shredded = await h.db.superPool.query(
      `UPDATE audit.pii_subject_key SET wrapped_dek = NULL, shredded_at = now() WHERE subject_id = $1 AND wrapped_dek IS NOT NULL`,
      [member],
    );
    expect(shredded.rowCount).toBeGreaterThan(0);
    const read = await h.get(`/properties/${P.id}/invoices/${inv.body.id}`, token);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.billTo).toEqual({ memberId: member, name: null });
    const list = await h.get(`/properties/${P.id}/invoices`, token, { limit: 200 });
    expect(list.status).toBe(200);
    const replay = await postInvoice(h, token, P.id, unitBody(P.units['V-001']!), k);
    expect(replay.status, JSON.stringify(replay.body)).toBe(201);
    expect(replay.body.billTo.name).toBeNull();
    expect((await rows(`SELECT 1 FROM receivables.invoice WHERE id = $1`, [inv.body.id])).length).toBe(1);
    const cancel = await cancelInvoice(h, token, P.id, inv.body.id, { reason: 'After erasure', version: 1 });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect(cancel.body.billTo.name).toBeNull();
  });

  it('OQ-78: a new posting to a unit whose occupant has been erased does not crash and does not write a name', async () => {
    const r = await postInvoice(h, token, P.id, unitBody(P.units['V-001']!));
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(500);
    const logs = h.logs();
    expect(logs.includes(NAME)).toBe(false);
    for (const row of await rows(`SELECT 1 FROM receivables.invoice x WHERE lower(to_json(x)::text) LIKE '%zanzibar%'`))
      expect(row).toBeUndefined();
  });
});
