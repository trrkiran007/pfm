import {
  DocumentTemplateService,
  PaymentService,
  ReceiptDocumentService,
  ReceiptVerificationService,
  receiptPdfKey,
  templateImageKeyOf,
  type DocumentTemplateContent,
  type RecordOfflinePaymentInput,
} from '@propsquare/application-receivables';
import type { ReceiptDocument } from '@propsquare/domain-receivables';
import { UuidV7Generator, withRequestTransaction } from '@propsquare/platform';
import type { Actor, LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeReceivablesObjectStore } from '../src/fake-object-store';
import { PgReceiptTokenRenderReader, PgReceiptVerificationLookup, ReceiptTokenVault } from '../src/receipt-tokens';
import { startDb, type TestDb } from './support/db';
import { makeWorld, RECEIVABLES_KEY, value, type TestWorld } from './support/world';

/**
 * I5 slice 6 over PostgreSQL as ps_app with RLS (RCT-01, RCT-03 to RCT-06, RCT-08, OQ-98, OQ-100, OQ-108, OQ-120, OQ-128,
 * NFR-08; ADR-0004, ADR-0006, ADR-0008 A2; migrations 0072 and 0073): the template versions and image keys, the receipt
 * document row (facts and template fixed, the PDF key the receipt's own), the receipt renderer over the real schema, the
 * verification lookup's narrow RLS path, and the 60-second receipt target. Isolation tests are named @isolation.
 */
let db: TestDb;
const ids = new UuidV7Generator();
const IST_DAY = '2026-11-23T10:00:00';
const TODAY = '2026-11-23' as LocalDate;
const LINE = { description: 'Maintenance charge', hsnSac: '998713', taxRateBp: 1800, amountMinor: 100_000 };
const PDF = new Uint8Array(Buffer.from('%PDF-1.4\n% receipt\n%%EOF\n', 'latin1'));

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const vault = new ReceiptTokenVault(RECEIVABLES_KEY);
const noFacts = { consumerFacts: async () => ({ memberId: null, activeUnitIds: new Set<string>() }) };
let keySeq = 0;
const idem = () => {
  const k = `rcd-${ids.next()}-${++keySeq}`;
  return { key: k, requestHash: `h-${k}` };
};

async function rows<T extends Record<string, unknown>>(text: string, params: unknown[] = []) {
  return (await db.superPool.query(text, params)).rows as T[];
}
const sqlError = async (p: Promise<unknown>): Promise<{ code?: string; message?: string }> => {
  try {
    await p;
    return {};
  } catch (e) {
    return e as { code?: string; message?: string };
  }
};

interface Fixture {
  readonly w: TestWorld;
  readonly property: string;
  readonly unit: string;
  readonly payments: PaymentService;
  readonly accountant: Actor;
  readonly pm: Actor;
  readonly objects: FakeReceivablesObjectStore;
  readonly rendered: { document: ReceiptDocument; template: DocumentTemplateContent | null }[];
  readonly renderer: ReceiptDocumentService;
}

async function fixture(w: TestWorld = makeWorld(db, IST_DAY)): Promise<Fixture> {
  const property = w.property();
  value(await w.create(property));
  const unit = ids.next();
  const member = ids.next();
  w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id: unit, status: 'occupied', code: 'D-101' });
  w.parties.memberRows.push({
    tenantId: w.tenant,
    propertyId: property,
    id: member,
    name: 'Synthetic Payer',
    status: 'active',
  });
  w.parties.occupants.push({ tenantId: w.tenant, propertyId: property, unitId: unit, memberId: member });
  const objects = new FakeReceivablesObjectStore(w.deps.clock);
  const rendered: Fixture['rendered'] = [];
  const renderer = new ReceiptDocumentService({
    uow: w.deps.uow,
    objects,
    renderer: {
      renderReceipt: async (document, template) => {
        rendered.push({ document, template });
        return PDF;
      },
    },
    clock: w.deps.clock,
    ids,
    tokens: new PgReceiptTokenRenderReader(db.appPool, vault),
    sources: {
      property: async () => ({ name: 'Green Meadows', timezone: 'Asia/Kolkata', addressLines: ['1 Synthetic Road'] }),
      units: (t, p, u) => w.parties.units(t, p, u),
      members: (t, p, m) => w.parties.members(t, p, m),
      primaryOccupants: (t, p, u) => w.parties.primaryOccupants(t, p, u),
      collectorNames: async () => new Map(),
    },
    webBaseUrl: 'https://app.example.test',
  });
  return {
    w,
    property,
    unit,
    payments: new PaymentService(w.deps, vault, noFacts),
    accountant: w.actor('ACCOUNTANT', property),
    pm: w.actor('PROPERTY_MANAGER', property),
    objects,
    rendered,
    renderer,
  };
}

async function paidCash(f: Fixture, amountMinor = 118_000n) {
  const k = idem();
  value(
    await f.w.svc.invoices.create(
      f.w.admin,
      f.property,
      { target: { unitId: f.unit }, lines: [{ ...LINE }] },
      k,
      f.w.meta,
    ),
  );
  const account = (
    await rows<{ id: string }>(`SELECT id FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`, [
      f.property,
      f.unit,
    ])
  )[0]!.id;
  const input: RecordOfflinePaymentInput = {
    accountId: account,
    mode: 'cash',
    amountMinor,
    paymentDate: TODAY,
    reference: null,
    bankName: null,
    allocations: null,
  };
  const paid = value(await f.payments.recordOffline(f.accountant, f.property, input, idem(), f.w.meta)).body;
  return { paymentId: paid.id, receiptId: paid.receipt!.id, account };
}

const outbox = (aggregate: string, type: string) =>
  rows<{ id: string; payload: Record<string, unknown> }>(
    `SELECT id, payload FROM receivables.outbox_event WHERE aggregate_id = $1 AND type = $2 ORDER BY occurred_at, id`,
    [aggregate, type],
  );

const render = (f: Fixture, receiptId: string, eventId = ids.next()) =>
  f.renderer.renderIssued({ tenantId: f.w.tenant, propertyId: f.property, receiptId, eventId });

describe('RCT-01 / RCT-03 / RCT-06 the receipt renderer over PostgreSQL', () => {
  it('RCT-01: a cash receipt renders once, its PDF stored under its UUID key, its row and receipt.rendered.v1 written; a replay is a duplicate', async () => {
    const f = await fixture();
    const { receiptId, paymentId } = await paidCash(f);
    const eventId = ids.next();
    expect(await render(f, receiptId, eventId)).toBe('rendered');
    expect(await render(f, receiptId, eventId)).toBe('duplicate');
    const key = receiptPdfKey(f.w.tenant, f.property, receiptId);
    expect(f.objects.objects.get(key)?.body).toEqual(PDF);
    const [doc] = await rows<{
      pdf_key: string;
      rendered_receipt_version: number;
      template_version: number | null;
      facts: Record<string, unknown>;
    }>(
      `SELECT pdf_key, rendered_receipt_version, template_version, facts FROM receivables.receipt_document WHERE receipt_id = $1`,
      [receiptId],
    );
    expect(doc).toMatchObject({ pdf_key: key, rendered_receipt_version: 1, template_version: null });
    expect(doc!.facts).toMatchObject({ propertyName: 'Green Meadows', unitLabel: 'D-101' });
    // CLAUDE.md section 10 / OQ-78: no name is stored with the document (ids only).
    expect(JSON.stringify(doc)).not.toContain('Synthetic Payer');
    const events = await outbox(receiptId, 'receivables.receipt.rendered.v1');
    expect(events.map((e) => e.payload)).toEqual([
      {
        receiptId,
        paymentId,
        accountId: expect.any(String),
        state: 'issued',
        receiptVersion: 1,
        templateVersion: null,
      },
    ]);
    expect(f.rendered[0]!.document).toMatchObject({
      payerName: 'Synthetic Payer',
      unitLabel: 'D-101',
      modeLabel: 'Cash',
    });
    // OQ-120: the link carries the receipt's own token, which verifies against its stored HMAC.
    const token = f.rendered[0]!.document.verification!.link.split('/').pop()!;
    const [stored] = await rows<{ token_hmac: Buffer; v: number }>(
      `SELECT token_hmac, verification_hmac_key_version AS v FROM receivables.receipt WHERE id = $1`,
      [receiptId],
    );
    expect(vault.verify(token, new Uint8Array(stored!.token_hmac), stored!.v)).toBe(true);
  });

  it('OQ-128 / RCT-06: after a reversal, a late issued job renders the cancelled receipt; the cancellation job then renders nothing', async () => {
    const f = await fixture();
    const { receiptId, paymentId } = await paidCash(f);
    const asked = value(
      await f.payments.requestReversal(
        f.accountant,
        f.property,
        paymentId,
        { reason: 'Entered twice' },
        idem(),
        f.w.meta,
      ),
    );
    const q = asked.body.reversalRequests.find((r) => r.state === 'pending')!;
    value(
      await f.payments.approveReversal(f.pm, f.property, paymentId, q.id, { version: q.version }, idem(), f.w.meta),
    );
    expect(await render(f, receiptId)).toBe('rendered');
    expect(f.rendered[0]!.document).toMatchObject({
      watermark: 'Cancelled',
      cancelNote: `Cancelled on ${TODAY}: the payment was reversed`,
    });
    expect(
      await f.renderer.renderCancelled({
        tenantId: f.w.tenant,
        propertyId: f.property,
        receiptId,
        eventId: ids.next(),
      }),
    ).toBe('current');
    expect(f.rendered).toHaveLength(1);
    const [doc] = await rows<{ v: number }>(
      `SELECT rendered_receipt_version AS v FROM receivables.receipt_document WHERE receipt_id = $1`,
      [receiptId],
    );
    expect(doc!.v).toBe(2);
  });

  it('RCT-01: from posting to the stored PDF the receipt path stays far inside 60 seconds (fake renderer; the Chromium render is timed in the worker suite), and the render instant is the injected clock', async () => {
    const f = await fixture();
    const started = performance.now();
    const { receiptId } = await paidCash(f);
    expect(await render(f, receiptId)).toBe('rendered');
    expect(performance.now() - started).toBeLessThan(60_000);
    const [doc] = await rows<{ rendered_at: Date; issued_at: Date }>(
      `SELECT d.rendered_at, r.issued_at FROM receivables.receipt_document d JOIN receivables.receipt r ON r.id = d.receipt_id
        WHERE d.receipt_id = $1`,
      [receiptId],
    );
    expect(doc!.rendered_at.getTime() - doc!.issued_at.getTime()).toBeLessThanOrEqual(60_000);
  });

  it('OQ-120: a receipt without a sealed token copy (issued before 0052) still renders, without a link or code, and nothing fails', async () => {
    const f = await fixture();
    const { receiptId } = await paidCash(f);
    // Forge the pre-0052 shape as the superuser (the guard and token triggers are bypassed for this test row only).
    const c = await db.superPool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`);
      await c.query(
        `UPDATE receivables.receipt SET verification_sealed = NULL, verification_seal_key_version = NULL WHERE id = $1`,
        [receiptId],
      );
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    expect(await render(f, receiptId)).toBe('rendered');
    expect(f.rendered[0]!.document.verification).toBeNull();
  });

  it('@isolation NFR-08: a render job naming a receipt of another tenant renders nothing (not_found) and writes nothing', async () => {
    const f = await fixture();
    const other = await fixture();
    const { receiptId } = await paidCash(other);
    expect(await render(f, receiptId)).toBe('not_found');
    expect(f.rendered).toHaveLength(0);
    expect(await rows(`SELECT 1 FROM receivables.receipt_document WHERE receipt_id = $1`, [receiptId])).toEqual([]);
  });
});

describe('RCT-04 / OQ-100 the template over PostgreSQL', () => {
  function templates(f: Fixture, stored: Map<string, { contentType: string; sizeBytes: number }>) {
    return new DocumentTemplateService(f.w.deps, {
      presignUpload: async (i) => ({ url: 'https://uploads.invalid/', fields: { key: i.key }, expiresAt: 'x' }),
      inspectObject: async (key) => stored.get(key) ?? null,
    });
  }

  it('RCT-04: versions are appended; a stale write is VERSION_CONFLICT; the receipt prints the version in force at issue and records it', async () => {
    const f = await fixture();
    const stored = new Map<string, { contentType: string; sizeBytes: number }>();
    const svc = templates(f, stored);
    const up = value(
      await svc.requestImageUpload(
        f.w.admin,
        f.property,
        { purpose: 'logo', contentType: 'image/png' },
        f.w.meta,
        idem(),
      ),
    );
    const key = templateImageKeyOf(f.w.tenant, f.property, up.imageId);
    stored.set(key, { contentType: 'image/png', sizeBytes: 4 });
    await f.objects.putObject(key, Uint8Array.of(0x89, 0x50, 0x4e, 0x47), 'image/png' as 'application/pdf');
    const v1 = value(
      await svc.put(
        f.w.admin,
        f.property,
        { version: 0, footerText: 'Thank you', logoImageId: up.imageId, signatureImageId: null },
        f.w.meta,
      ),
    );
    expect(v1.version).toBe(1);
    const stale = await svc.put(
      f.w.admin,
      f.property,
      { version: 0, footerText: null, logoImageId: null, signatureImageId: null },
      f.w.meta,
    );
    expect(!stale.ok && stale.error.code).toBe('VERSION_CONFLICT');
    const { receiptId } = await paidCash(f);
    expect(await render(f, receiptId)).toBe('rendered');
    expect(f.rendered[0]!.template).toMatchObject({
      version: 1,
      footerText: 'Thank you',
      logo: { contentType: 'image/png' },
    });
    expect(
      (
        await rows<{ v: number }>(
          `SELECT template_version AS v FROM receivables.receipt_document WHERE receipt_id = $1`,
          [receiptId],
        )
      )[0]!.v,
    ).toBe(1);
    // Two concurrent writers at the same version: exactly one wins.
    const [a, b] = await Promise.all([
      svc.put(
        f.w.admin,
        f.property,
        { version: 1, footerText: 'A', logoImageId: null, signatureImageId: null },
        f.w.meta,
      ),
      svc.put(
        f.w.admin,
        f.property,
        { version: 1, footerText: 'B', logoImageId: null, signatureImageId: null },
        f.w.meta,
      ),
    ]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect([a, b].find((r) => !r.ok)).toMatchObject({ ok: false, error: { code: 'VERSION_CONFLICT' } });
  });

  it('RCT-04: template rows are append-only; an image key names its own tenant, property and id; nothing is deleted', async () => {
    const f = await fixture();
    const svc = templates(f, new Map());
    value(
      await svc.put(
        f.w.admin,
        f.property,
        { version: 0, footerText: 'x', logoImageId: null, signatureImageId: null },
        f.w.meta,
      ),
    );
    expect(
      (
        await sqlError(
          db.superPool.query(`UPDATE receivables.document_template SET footer_text = 'y' WHERE property_id = $1`, [
            f.property,
          ]),
        )
      ).code,
    ).toBe('23514');
    expect(
      (
        await sqlError(
          db.superPool.query(`DELETE FROM receivables.document_template WHERE property_id = $1`, [f.property]),
        )
      ).code,
    ).toBe('23514');
    const id = ids.next();
    expect(
      (
        await sqlError(
          db.superPool.query(
            `INSERT INTO receivables.document_template_image (id, tenant_id, property_id, purpose, object_key, content_type, expires_at)
             VALUES ($1, $2, $3, 'logo', $4, 'image/png', now())`,
            [id, f.w.tenant, f.property, templateImageKeyOf(f.w.tenant, f.property, ids.next())],
          ),
        )
      ).code,
    ).toBe('23514');
  });
});

describe('RCT-01 / BR-MNY-03 the receipt document row (migration 0073)', () => {
  it('RCT-03: the stored facts and template version never change; the PDF key is the receipt’s own; the row is never deleted', async () => {
    const f = await fixture();
    const { receiptId } = await paidCash(f);
    expect(await render(f, receiptId)).toBe('rendered');
    for (const [sql, code] of [
      [`UPDATE receivables.receipt_document SET facts = '{}'::jsonb WHERE receipt_id = $1`, '23514'],
      [`UPDATE receivables.receipt_document SET template_version = 9 WHERE receipt_id = $1`, '23514'],
      [
        `UPDATE receivables.receipt_document SET pdf_key = 'receivables/x/y/receipts/z.pdf' WHERE receipt_id = $1`,
        '23514',
      ],
      [`DELETE FROM receivables.receipt_document WHERE receipt_id = $1`, '23514'],
    ] as const)
      expect((await sqlError(db.superPool.query(sql, [receiptId]))).code, sql).toBe(code);
  });

  it('ADR-0004: RLS is enabled and forced on the new tables; ps_system and ps_readonly hold nothing on them', async () => {
    const t = await rows<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'receivables' AND relname IN ('document_template', 'document_template_image', 'receipt_document')`,
    );
    expect(t.map((r) => r.relname).sort()).toEqual([
      'document_template',
      'document_template_image',
      'receipt_document',
    ]);
    for (const r of t) expect([r.relrowsecurity, r.relforcerowsecurity], r.relname).toEqual([true, true]);
    for (const table of ['document_template', 'document_template_image', 'receipt_document'])
      expect(
        (await sqlError(db.systemPool.query(`SELECT count(*) FROM receivables.${table}`))).message ?? '',
        table,
      ).toMatch(/permission denied/);
  });
});

describe('RCT-08 / OQ-120 the verification lookup (no tenant-less read until the owner rules; slice 6 OQ proposal)', () => {
  /**
   * A test-only lookup that knows the receipt's tenant: it proves the service answers the five stored fields from real rows.
   * Production binds PgReceiptVerificationLookup, which reads with no tenant in context and so finds nothing under the
   * ADR-0004 rules until the owner rules on the narrow path (a policy, a ps_system scope or a tenant-qualified link).
   */
  const tenantLookup = (tenantId: string) => ({
    find: async (hmacs: readonly Uint8Array[]) =>
      withRequestTransaction(db.appPool, { tenantId, propertyId: null, userId: null }, async ({ client }) => {
        const { rows: found } = await client.query<{
          property_id: string;
          number: string;
          issue_date: string;
          amount_minor: bigint;
          state: 'issued' | 'provisional' | 'cancelled';
          token_hmac: Buffer;
          v: number;
        }>(
          `SELECT property_id, number, issue_date::text AS issue_date, amount_minor, state, token_hmac,
                  verification_hmac_key_version AS v
             FROM receivables.receipt WHERE token_hmac = ANY($1::bytea[])`,
          [hmacs.map((h) => Buffer.from(h))],
        );
        const r = found[0];
        return r
          ? {
              tenantId,
              propertyId: r.property_id,
              number: r.number,
              issueDate: r.issue_date,
              amountMinor: BigInt(r.amount_minor),
              state: r.state,
              tokenHmac: new Uint8Array(r.token_hmac),
              tokenHmacKeyVersion: r.v,
            }
          : null;
      }),
  });

  it('RCT-08: from real rows the service answers exactly the five fields of the receipt the printed token names', async () => {
    const f = await fixture();
    const { receiptId } = await paidCash(f);
    expect(await render(f, receiptId)).toBe('rendered');
    const token = f.rendered[0]!.document.verification!.link.split('/').pop()!;
    const svc = new ReceiptVerificationService({
      lookup: tenantLookup(f.w.tenant),
      hasher: vault,
      limiter: { hit: async () => ({ allowed: true }) },
      properties: {
        find: async (t, p) =>
          t === f.w.tenant && p === f.property
            ? { timezone: 'Asia/Kolkata', archived: false, name: 'Green Meadows' }
            : null,
      },
    });
    const answer = await svc.verify(token, { requestId: 'v1', ip: '198.51.100.1', userAgent: null });
    expect(answer.ok && answer.value).toEqual({
      number: f.rendered[0]!.document.number,
      date: TODAY,
      amount: { minor: 118_000n, currency: 'INR' },
      propertyName: 'Green Meadows',
      status: 'VALID',
    });
  });

  it('@isolation NFR-08: no ps_app session reads a receipt without a tenant in context, whatever it sets; the production lookup answers nothing; another tenant sees nothing', async () => {
    const f = await fixture();
    const other = await fixture();
    const theirs = await paidCash(other);
    const [row] = await rows<{ hmac: Buffer }>(`SELECT token_hmac AS hmac FROM receivables.receipt WHERE id = $1`, [
      theirs.receiptId,
    ]);
    const hex = row!.hmac.toString('hex');
    const leaked = await withRequestTransaction(
      db.appPool,
      { tenantId: f.w.tenant, propertyId: null, userId: null },
      async ({ client }) => {
        await client.query(`SELECT set_config('app.receipt_verification', $1, true)`, [hex]);
        return (await client.query(`SELECT id FROM receivables.receipt WHERE id = $1`, [theirs.receiptId])).rows;
      },
    );
    expect(leaked).toEqual([]);
    const client = await db.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.receipt_verification', $1, true)`, [hex]);
      expect((await client.query(`SELECT id FROM receivables.receipt`)).rows).toEqual([]);
      expect(
        (await client.query(`UPDATE receivables.receipt SET version = version WHERE id = $1`, [theirs.receiptId]))
          .rowCount,
      ).toBe(0);
      expect((await client.query(`SELECT 1 FROM receivables.payment`)).rows).toEqual([]);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(await new PgReceiptVerificationLookup(db.appPool).find([new Uint8Array(row!.hmac)])).toBeNull();
    // The other tenant's own lookup does not find this tenant's receipt either.
    expect(await tenantLookup(f.w.tenant).find([new Uint8Array(row!.hmac)])).toBeNull();
  });

  it('OQ-120: every configured key version is a candidate; a receipt made under version 1 still verifies once version 2 is current', () => {
    const k2 = Buffer.alloc(32, 21);
    const rotated = new ReceiptTokenVault(k2, 2, new Map([[1, RECEIVABLES_KEY]]));
    const token = 'AbCdEfGhIjKlMnOpQrSt_-';
    const v1 = vault.hmacOf(token, 1);
    const candidates = rotated.candidates(token);
    expect(candidates.map((c) => c.version).sort()).toEqual([1, 2]);
    expect(Buffer.from(candidates.find((c) => c.version === 1)!.hmac).equals(Buffer.from(v1))).toBe(true);
    expect(rotated.verify(token, v1, 1)).toBe(true);
    expect(rotated.verify(token, v1, 2)).toBe(false);
  });
});

describe('RCT-04 / OQ-100 an invoice records the template version it printed (migration 0073)', () => {
  it('OQ-100: the version is set once; a second value is refused', async () => {
    const f = await fixture();
    const k = idem();
    const inv = value(
      await f.w.svc.invoices.create(
        f.w.admin,
        f.property,
        { target: { unitId: f.unit }, lines: [{ ...LINE }] },
        k,
        f.w.meta,
      ),
    ).body;
    await db.superPool.query(`UPDATE receivables.invoice SET document_template_version = 1 WHERE id = $1`, [inv.id]);
    expect(
      (
        await sqlError(
          db.superPool.query(`UPDATE receivables.invoice SET document_template_version = 2 WHERE id = $1`, [inv.id]),
        )
      ).code,
    ).toBe('23514');
  });
});

describe('RCT-04 the object store reads a stored object back', () => {
  it('RCT-04: the in-memory store answers the bytes put under a key, and null for none', async () => {
    const store = new FakeReceivablesObjectStore({ now: () => new Date() });
    await store.putObject('k', Uint8Array.of(1, 2), 'application/pdf');
    expect(await store.getObject('k')).toEqual(Uint8Array.of(1, 2));
    expect(await store.getObject('missing')).toBeNull();
  });
});
