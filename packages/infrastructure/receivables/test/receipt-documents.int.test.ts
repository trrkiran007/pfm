import {
  DocumentTemplateService,
  PaymentService,
  ReceiptDocumentService,
  ReceiptVerificationService,
  templateImageKeyOf,
  type DocumentTemplateContent,
  type RecordOfflinePaymentInput,
} from '@propsquare/application-receivables';
import { composeVerificationToken, parseVerificationToken, type ReceiptDocument } from '@propsquare/domain-receivables';
import { createHash } from 'node:crypto';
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

/** F2: a renderer of the same fixture on its own clock and render step (two renders racing over the real schema). */
function rendererOf(
  f: Pick<Fixture, 'w' | 'objects' | 'rendered'>,
  over: { clock?: { now(): Date }; before?: () => Promise<void> } = {},
): ReceiptDocumentService {
  return new ReceiptDocumentService({
    uow: f.w.deps.uow,
    objects: f.objects,
    renderer: {
      renderReceipt: async (document, template) => {
        await over.before?.();
        f.rendered.push({ document, template });
        return new Uint8Array([...PDF, f.rendered.length]);
      },
    },
    clock: over.clock ?? f.w.deps.clock,
    ids,
    tokens: new PgReceiptTokenRenderReader(db.appPool, vault),
    sources: {
      property: async () => ({ name: 'Green Meadows', timezone: 'Asia/Kolkata', addressLines: ['1 Synthetic Road'] }),
      units: (t, p, u) => f.w.parties.units(t, p, u),
      members: (t, p, m) => f.w.parties.members(t, p, m),
      primaryOccupants: (t, p, u) => f.w.parties.primaryOccupants(t, p, u),
      collectorNames: async (_t, users) => new Map(users.map((u) => [u, 'Synthetic Collector'])),
    },
    webBaseUrl: 'https://app.example.test',
  });
}

/** OQ-160: the token is the fragment of the printed link. */
const tokenOf = (d: ReceiptDocument) => d.verification!.link.split('#')[1]!;
const KEY_RE = (tenant: string, property: string, receipt: string) =>
  new RegExp(`^receivables/${tenant}/${property}/receipts/${receipt}/[0-9a-f-]{36}\\.pdf$`);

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
  const renderer = rendererOf({ w, objects, rendered });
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
    const [doc] = await rows<{
      pdf_key: string;
      rendered_receipt_version: number;
      template_version: number | null;
      facts: Record<string, unknown>;
    }>(
      `SELECT pdf_key, rendered_receipt_version, template_version, facts FROM receivables.receipt_document WHERE receipt_id = $1`,
      [receiptId],
    );
    // F2: the key of this render (UUIDs only), under the receipt's own prefix; the object stored is the one recorded.
    const key = doc!.pdf_key;
    expect(key).toMatch(KEY_RE(f.w.tenant, f.property, receiptId));
    expect(f.objects.objects.get(key)?.body).toEqual(new Uint8Array([...PDF, 1]));
    expect(doc).toMatchObject({ rendered_receipt_version: 1, template_version: null });
    expect(doc!.facts).toMatchObject({ propertyName: 'Green Meadows', unitLabel: 'D-101' });
    // OQ-161 / OQ-78: the payer's name is stored only sealed under the member's subject key (never in clear).
    expect(doc!.facts.payerNameSealed).toEqual(expect.any(String));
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
    const token = tokenOf(f.rendered[0]!.document);
    expect(token).toHaveLength(44);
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
    // m2: the fixture's store fingerprints the named images.
    return new DocumentTemplateService(
      f.w.deps,
      {
        presignUpload: async (i) => ({ url: 'https://uploads.invalid/', fields: { key: i.key }, expiresAt: 'x' }),
        inspectObject: async (key) => stored.get(key) ?? null,
      },
      f.objects,
    );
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

  it('F2 (migration 0074): the PDF key changes only together with a newer rendered version, only to a render key of the receipt itself', async () => {
    const f = await fixture();
    const { receiptId } = await paidCash(f);
    const other = await paidCash(f);
    expect(await render(f, receiptId)).toBe('rendered');
    const own = `receivables/${f.w.tenant}/${f.property}/receipts/${receiptId}/${ids.next()}.pdf`;
    const alien = `receivables/${f.w.tenant}/${f.property}/receipts/${other.receiptId}/${ids.next()}.pdf`;
    const legacy = `receivables/${f.w.tenant}/${f.property}/receipts/${receiptId}.pdf`;
    const set = (key: string, version: number) =>
      sqlError(
        db.superPool.query(
          `UPDATE receivables.receipt_document SET pdf_key = $2, rendered_receipt_version = $3 WHERE receipt_id = $1`,
          [receiptId, key, version],
        ),
      );
    expect((await set(own, 1)).code, 'same version').toBe('23514');
    expect((await set(alien, 2)).code, 'another receipt').toBe('23514');
    expect((await set(legacy, 2)).code, 'the single-key form').toBe('23514');
    expect((await set(own, 2)).code, 'a newer version').toBeUndefined();
  });

  it('F2: a stalled older render finishing after a newer one never replaces the recorded PDF (over PostgreSQL)', async () => {
    const f = await fixture();
    const { receiptId, paymentId } = await paidCash(f);
    let resume!: () => void;
    const stalled = new Promise<void>((r) => (resume = r));
    let entered!: () => void;
    const inRender = new Promise<void>((r) => (entered = r));
    const old = rendererOf(f, {
      before: async () => {
        entered();
        await stalled;
      },
    }).renderIssued({ tenantId: f.w.tenant, propertyId: f.property, receiptId, eventId: ids.next() });
    await inRender;
    // Meanwhile the payment is reversed and, after the older render's lease has lapsed, a newer render records the cancelled copy.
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
    const later = { now: () => new Date(f.w.deps.clock.now().getTime() + 10 * 60_000) };
    expect(
      await rendererOf(f, { clock: later }).renderCancelled({
        tenantId: f.w.tenant,
        propertyId: f.property,
        receiptId,
        eventId: ids.next(),
      }),
    ).toBe('rendered');
    const recorded = async () =>
      (
        await rows<{ pdf_key: string; v: number }>(
          `SELECT pdf_key, rendered_receipt_version AS v FROM receivables.receipt_document WHERE receipt_id = $1`,
          [receiptId],
        )
      )[0]!;
    const newer = await recorded();
    expect(newer.v).toBe(2);
    const newerBytes = f.objects.objects.get(newer.pdf_key)!.body;
    resume();
    expect(await old).toBe('in_progress');
    expect(await recorded()).toEqual(newer);
    expect(f.objects.objects.get(newer.pdf_key)!.body).toEqual(newerBytes);
    const keys = [...f.objects.objects.keys()].filter((k) => k.includes(`/receipts/${receiptId}/`));
    expect(new Set(keys).size).toBe(2);
    expect((await outbox(receiptId, 'receivables.receipt.rendered.v1')).map((e) => e.payload.receiptVersion)).toEqual([
      2,
    ]);
  });

  it('OQ-161 / ADM-08: the names printed at issue are sealed under the subject keys; after the payer is erased a copy prints a dash', async () => {
    const f = await fixture();
    const { receiptId, paymentId } = await paidCash(f);
    expect(await render(f, receiptId)).toBe('rendered');
    expect(f.rendered[0]!.document).toMatchObject({
      payerName: 'Synthetic Payer',
      collectorName: 'Synthetic Collector',
    });
    const member = f.w.parties.memberRows.find((m) => m.propertyId === f.property)!;
    member.name = 'Renamed Payer';
    // ADM-08 (R1) erases by shredding the member's subject key (ADR-0014); the audit rows are untouched.
    await db.superPool.query(
      `UPDATE audit.pii_subject_key SET wrapped_dek = NULL, shredded_at = now() WHERE subject_id = $1`,
      [member.id],
    );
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
    expect(
      await f.renderer.renderCancelled({
        tenantId: f.w.tenant,
        propertyId: f.property,
        receiptId,
        eventId: ids.next(),
      }),
    ).toBe('rendered');
    expect(f.rendered[1]!.document).toMatchObject({ payerName: '—', collectorName: 'Synthetic Collector' });
    expect(f.rendered[1]!.document.settledTitle).toBe('Invoices settled when issued');
    expect(f.rendered[1]!.document.settled).toEqual(f.rendered[0]!.document.settled);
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

describe('RCT-08 / OQ-159 the verification lookup under the tenant the token carries (ADR-0008 Addendum B)', () => {
  const service = () =>
    new ReceiptVerificationService({
      lookup: new PgReceiptVerificationLookup(db.appPool),
      codec: vault,
      limiter: { hit: async () => ({ allowed: true }) },
    });
  const meta = { requestId: 'v1', ip: '198.51.100.1', userAgent: null };

  it('RCT-08: the production lookup (ps_app, the token’s tenant in context, no policy exception) answers exactly the five fields of the printed token', async () => {
    const f = await fixture();
    const { receiptId } = await paidCash(f);
    expect(await render(f, receiptId)).toBe('rendered');
    const answer = await service().verify(() => tokenOf(f.rendered[0]!.document), meta);
    expect(answer.ok && answer.value).toEqual({
      number: f.rendered[0]!.document.number,
      date: TODAY,
      amount: { minor: 118_000n, currency: 'INR' },
      propertyName: 'Green Meadows',
      status: 'VALID',
    });
    // OQ-159: the prefix opens to the receipt's own tenant.
    expect(vault.open(tokenOf(f.rendered[0]!.document)).tenantId).toBe(f.w.tenant);
  });

  it('@isolation NFR-08 / OQ-159: a token whose prefix names another tenant, a forged prefix, a token of an unknown key version and a malformed one all answer NOT_FOUND', async () => {
    const f = await fixture();
    const other = await fixture();
    const theirs = await paidCash(other);
    expect(await render(other, theirs.receiptId)).toBe('rendered');
    const real = tokenOf(other.rendered[0]!.document);
    const parts = parseVerificationToken(real)!;
    // The same random part under this tenant's prefix: looked up under this tenant, it finds nothing.
    const mine = parseVerificationToken((await vault.issueToken(f.w.tenant)).token)!;
    const swapped = composeVerificationToken(1, mine.tenantBlock, parts.random);
    const forged = composeVerificationToken(1, new Uint8Array(16).fill(3), parts.random);
    const unknownVersion = composeVerificationToken(9, parts.tenantBlock, parts.random);
    for (const token of [swapped, forged, unknownVersion, real.slice(0, 43), `${real}A`]) {
      const r = await service().verify(() => token, meta);
      expect(!r.ok && r.error.code, token).toBe('NOT_FOUND');
    }
    // The receipt's own lookup under another tenant finds nothing; under its tenant it finds the row.
    const [row] = await rows<{ hmac: Buffer }>(`SELECT token_hmac AS hmac FROM receivables.receipt WHERE id = $1`, [
      theirs.receiptId,
    ]);
    const lookup = new PgReceiptVerificationLookup(db.appPool);
    expect(await lookup.find(f.w.tenant, new Uint8Array(row!.hmac))).toBeNull();
    expect((await lookup.find(other.w.tenant, new Uint8Array(row!.hmac)))?.propertyName).toBe('Green Meadows');
    // No ps_app session reads a receipt without a tenant in context.
    const client = await db.appPool.connect();
    try {
      await client.query('BEGIN');
      expect((await client.query(`SELECT id FROM receivables.receipt`)).rows).toEqual([]);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('OQ-159 / OQ-120: a token made under key version 1 still opens and verifies once version 2 is current; a new token carries version 2', async () => {
    const tenant = ids.next();
    const k2 = Buffer.alloc(32, 21);
    const rotated = new ReceiptTokenVault(k2, 2, new Map([[1, RECEIVABLES_KEY]]));
    const v1 = await vault.issueToken(tenant);
    const opened = rotated.open(v1.token);
    expect(opened).toMatchObject({ tenantId: tenant, keyVersion: 1 });
    expect(rotated.verify(v1.token, opened.hmac, 1)).toBe(true);
    expect(rotated.verify(v1.token, opened.hmac, 2)).toBe(false);
    const v2 = await rotated.issueToken(tenant);
    expect(parseVerificationToken(v2.token)!.keyVersion).toBe(2);
    expect(rotated.open(v2.token).tenantId).toBe(tenant);
    // The tenant subkey is its own: neither the HMAC nor the seal key (purpose-labelled derivation).
    expect(v1.token).toHaveLength(44);
  });

  it('m8 (migration 0076): ps_app cannot read the sealed token column; the renderer reads it only through receivables.receipt_token_for_render under the RLS context', async () => {
    const f = await fixture();
    const { receiptId } = await paidCash(f);
    const asApp = await sqlError(
      withRequestTransaction(db.appPool, { tenantId: f.w.tenant, propertyId: f.property, userId: null }, ({ client }) =>
        client.query(`SELECT verification_sealed FROM receivables.receipt WHERE id = $1`, [receiptId]),
      ),
    );
    expect(asApp.code).toBe('42501');
    // Every other column stays readable.
    const ok = await withRequestTransaction(
      db.appPool,
      { tenantId: f.w.tenant, propertyId: f.property, userId: null },
      async ({ client }) =>
        (await client.query(`SELECT id, number, token_hmac FROM receivables.receipt WHERE id = $1`, [receiptId])).rows,
    );
    expect(ok).toHaveLength(1);
    // The renderer's function answers nothing for another tenant's context.
    const other = await withRequestTransaction(
      db.appPool,
      { tenantId: ids.next(), propertyId: f.property, userId: null },
      async ({ client }) =>
        (await client.query(`SELECT * FROM receivables.receipt_token_for_render($1)`, [receiptId])).rows,
    );
    expect(other).toEqual([]);
    expect(
      await new PgReceiptTokenRenderReader(db.appPool, vault).tokenForRender(
        { tenantId: f.w.tenant, propertyId: f.property },
        receiptId,
      ),
    ).toHaveLength(44);
  });
});

describe('m2 template images are frozen once named (migration 0075)', () => {
  it('m2: the version records each image’s SHA-256 and size; a render reads the image only as recorded', async () => {
    const f = await fixture();
    const svc = new DocumentTemplateService(
      f.w.deps,
      {
        presignUpload: async (i) => ({ url: 'https://uploads.invalid/', fields: { key: i.key }, expiresAt: 'x' }),
        inspectObject: async () => ({ contentType: 'image/png', sizeBytes: 4 }),
      },
      f.objects,
    );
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
    const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47);
    await f.objects.putObject(key, bytes, 'image/png' as 'application/pdf');
    value(
      await svc.put(
        f.w.admin,
        f.property,
        { version: 0, footerText: null, logoImageId: up.imageId, signatureImageId: null },
        f.w.meta,
      ),
    );
    const [t] = await rows<{ logo_sha256: string; logo_size_bytes: number; signature_sha256: string | null }>(
      `SELECT logo_sha256, logo_size_bytes, signature_sha256 FROM receivables.document_template WHERE property_id = $1`,
      [f.property],
    );
    expect(t).toEqual({
      logo_sha256: createHash('sha256').update(bytes).digest('hex'),
      logo_size_bytes: 4,
      signature_sha256: null,
    });
    // The upload is overwritten afterwards: the render prints no logo rather than the new bytes.
    await f.objects.putObject(key, Uint8Array.of(0xff, 0xd8, 0xff, 0x00), 'image/png' as 'application/pdf');
    const { receiptId } = await paidCash(f);
    expect(await render(f, receiptId)).toBe('rendered');
    expect(f.rendered[0]!.template).toMatchObject({ version: 1, logo: null });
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

  it('m2: the store fingerprints an object and answers it only when its bytes still match', async () => {
    const store = new FakeReceivablesObjectStore({ now: () => new Date() });
    await store.putObject('k', Uint8Array.of(1, 2), 'application/pdf');
    const fp = await store.fingerprintOf('k');
    expect(fp).toEqual({ sha256: createHash('sha256').update(Uint8Array.of(1, 2)).digest('hex'), sizeBytes: 2 });
    expect(await store.getObject('k', fp)).toEqual(Uint8Array.of(1, 2));
    expect(await store.getObject('k', { ...fp!, sizeBytes: 3 })).toBeNull();
    expect(await store.getObject('k', { sha256: '0'.repeat(64), sizeBytes: 2 })).toBeNull();
    expect(await store.fingerprintOf('missing')).toBeNull();
  });
});
