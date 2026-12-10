import { DEFAULT_BILLING_SETTINGS, invoiceTotals, MAX_MONEY_PAISE } from '@propsquare/domain-receivables';
import type { LocalDate } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { BookingChargeQuery, type BookingChargeRequest } from './public';
import type { ChargeHeadRow, CollectingEntityRow, ReceivablesDeps, ReceivablesTx } from './ports';
import { FakeReceivables, OTHER_PROPERTY, OTHER_TENANT, PROPERTY, TENANT } from './testing';

/**
 * I6 slice 1 application (AMN-04, BKG-02, BR-MNY-02, OQ-208, OQ-70, OQ-11): Receivables' published BookingChargeQuery.
 * Bookings asks it for the tax, round-off and total of a booking's fee and deposit; the answer comes from the receivables
 * domain (bookingCharge over invoiceTotals), so a quote equals the booking invoice. It is read-only and may be stale
 * (CLAUDE.md section 5). A charge the property could not post is a typed refusal BOOKING_CHARGE_NOT_POSTABLE, never a
 * throw: an unusable head (missing, deleted, of another property or tenant), no collecting entity in force on the day,
 * or a taxed fee under an entity without a tax registration (OQ-70).
 */
const HEAD = '0195f3a0-0000-7000-8000-0000000000c1';
const UNTAXED_HEAD = '0195f3a0-0000-7000-8000-0000000000c2';
const DELETED_HEAD = '0195f3a0-0000-7000-8000-0000000000c3';
const FOREIGN_HEAD = '0195f3a0-0000-7000-8000-0000000000c4';
const OTHER_TENANT_HEAD = '0195f3a0-0000-7000-8000-0000000000c5';
const MISSING_HEAD = '0195f3a0-0000-7000-8000-0000000000c6';
const ENTITY = '0195f3a0-0000-7000-8000-0000000000e1';
const NEXT_ENTITY = '0195f3a0-0000-7000-8000-0000000000e2';
const ON = '2026-12-07' as LocalDate;

const head = (id: string, over: Partial<ChargeHeadRow> = {}): ChargeHeadRow => ({
  id,
  tenantId: TENANT,
  propertyId: PROPERTY,
  name: `Amenity booking ${id.slice(-2)}`,
  taxRateBp: 1800,
  hsnSac: '999652',
  ledgerCode: 'GL-4400',
  allocationPriority: Number.parseInt(id.slice(-2), 16),
  version: 1,
  deletedAt: null,
  ...over,
});

const entity = (over: Partial<CollectingEntityRow> = {}): CollectingEntityRow => ({
  id: ENTITY,
  tenantId: TENANT,
  propertyId: PROPERTY,
  legalName: 'Synthetic Estates LLP',
  taxRegistration: '29ABCDE1234F1Z5',
  effectiveFrom: '2026-04-01' as LocalDate,
  effectiveTo: null,
  cancelledAt: null,
  accountLast4: '0001',
  sealed: { kekVersion: 1, wrappedDek: Uint8Array.of(1), sealed: Uint8Array.of(1) },
  version: 1,
  ...over,
});

function setup(opts: { roundOff?: boolean; entities?: CollectingEntityRow[] } = {}) {
  const fake = new FakeReceivables();
  fake.state.chargeHeads.push(
    head(HEAD),
    head(UNTAXED_HEAD, { taxRateBp: 0 }),
    head(DELETED_HEAD, { deletedAt: new Date('2026-11-01T00:00:00Z') }),
    head(FOREIGN_HEAD, { propertyId: OTHER_PROPERTY }),
    head(OTHER_TENANT_HEAD, { tenantId: OTHER_TENANT }),
  );
  fake.state.entities.push(...(opts.entities ?? [entity()]));
  if (opts.roundOff !== undefined)
    fake.state.settings.push({
      propertyId: PROPERTY,
      settings: { ...DEFAULT_BILLING_SETTINGS, roundOffEnabled: opts.roundOff },
      version: 2,
      signedLinkSeconds: 300,
      statementExportsPerMemberHour: 10,
      unitInvoiceListLimit: 50,
      configuredAt: new Date('2026-04-01T00:00:00Z'),
    });
  return { fake, query: new BookingChargeQuery(fake.deps()) };
}

const req = (over: Partial<BookingChargeRequest> = {}): BookingChargeRequest => ({
  tenantId: TENANT,
  propertyId: PROPERTY,
  chargeHeadId: HEAD,
  feeMinor: 150_000n,
  depositMinor: 500_000n,
  onDate: ON,
  ...over,
});

describe('OQ-208 BookingChargeQuery.price: tax, round-off and total from the receivables domain', () => {
  it('AMN-04: a fee under an 18% head and a deposit: the fee is taxed, the deposit is not, the total adds them', async () => {
    const { fake, query } = setup();
    const r = await query.price(req());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toEqual({
      chargeHeadId: HEAD,
      taxRateBp: 1800,
      collectingEntityId: ENTITY,
      fee: {
        amountMinor: 150_000n,
        taxMinor: 27_000n,
        cgstMinor: 13_500n,
        sgstMinor: 13_500n,
        hsnSac: '999652',
        description: 'Amenity booking c1',
      },
      depositMinor: 500_000n,
      subtotalMinor: 650_000n,
      taxMinor: 27_000n,
      roundOffEnabled: false,
      roundOffMinor: 0n,
      totalMinor: 677_000n,
      currency: 'INR',
    });
    // Read-only (CLAUDE.md section 5): nothing is written, no denial is recorded.
    expect(fake.state.writes).toBe(0);
    expect(fake.denials).toEqual([]);
  });

  it("BR-MNY-02: the property's round-off setting applies: a separate line, positive or negative", async () => {
    const on = setup({ roundOff: true });
    // 1,000.00 + 180.00 tax + 0.40 deposit = 1,180.40 -> 1,180: round-off -40 paise.
    const down = await on.query.price(req({ feeMinor: 100_000n, depositMinor: 40n }));
    expect(down.ok && down.value.roundOffMinor).toBe(-40n);
    expect(down.ok && down.value.totalMinor).toBe(118_000n);
    // An untaxed fee of 0.25 and a deposit of 0.25: payable 0.50 -> 1.00 (half-up), round-off +50 paise.
    const up = await on.query.price(req({ feeMinor: 25n, depositMinor: 25n, chargeHeadId: UNTAXED_HEAD }));
    expect(up.ok && up.value.taxMinor).toBe(0n);
    expect(up.ok && up.value.roundOffMinor).toBe(50n);
    expect(up.ok && up.value.roundOffEnabled).toBe(true);
  });

  it('OQ-11: a deposit-only charge needs no head and no tax registration; its total is the deposit', async () => {
    const { query } = setup({ entities: [entity({ taxRegistration: null })] });
    const r = await query.price(req({ chargeHeadId: null, feeMinor: 0n, depositMinor: 250_000n }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.fee).toBeNull();
    expect(r.value.taxRateBp).toBe(0);
    expect(r.value.totalMinor).toBe(250_000n);
  });

  it('AMN-04: a free booking (no fee, no deposit) is a zero charge, whatever the property has set up', async () => {
    const { query } = setup({ entities: [] });
    const r = await query.price(req({ chargeHeadId: null, feeMinor: 0n, depositMinor: 0n }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.totalMinor).toBe(0n);
  });

  it('OQ-70: an untaxed head needs no tax registration', async () => {
    const { query } = setup({ entities: [entity({ taxRegistration: null })] });
    const r = await query.price(req({ chargeHeadId: UNTAXED_HEAD }));
    expect(r.ok && r.value.totalMinor).toBe(650_000n);
  });

  it('OQ-67: the entity is the one in force on onDate (the day before a change, the old one; on its date, the new one)', async () => {
    const old = entity({ effectiveTo: '2026-12-07' as LocalDate, taxRegistration: null });
    const next = entity({ id: NEXT_ENTITY, effectiveFrom: '2026-12-07' as LocalDate });
    const { query } = setup({ entities: [old, next] });
    const before = await query.price(req({ onDate: '2026-12-06' as LocalDate }));
    expect(before.ok).toBe(false);
    if (!before.ok)
      expect(before.error.details).toEqual([
        { field: 'reason', code: 'tax_registration_required', message: expect.any(String) },
      ]);
    const on = await query.price(req({ onDate: '2026-12-07' as LocalDate }));
    expect(on.ok && on.value.collectingEntityId).toBe(NEXT_ENTITY);
  });
});

describe('OQ-208 BookingChargeQuery.price refuses what the property could not post (typed, never a throw)', () => {
  const refused = async (q: BookingChargeQuery, r: BookingChargeRequest, reason: string) => {
    const out = await q.price(r);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.error.code).toBe('BOOKING_CHARGE_NOT_POSTABLE');
    // F6: the reason travels in the stable `code` of the detail, never only in the translatable message.
    expect(out.error.details).toEqual([{ field: 'reason', code: reason, message: expect.any(String) }]);
  };

  it('OQ-208 / OQ-70: a taxed fee under an entity without a tax registration is BOOKING_CHARGE_NOT_POSTABLE', async () => {
    const { query } = setup({ entities: [entity({ taxRegistration: null })] });
    await refused(query, req(), 'tax_registration_required');
  });

  it.each([
    ['missing', MISSING_HEAD],
    ['deleted', DELETED_HEAD],
    ['of another property', FOREIGN_HEAD],
    ['of another tenant', OTHER_TENANT_HEAD],
  ])('OQ-208: a head that is %s is the same refusal, charge_head_unusable', async (_label, id) => {
    const { query } = setup();
    await refused(query, req({ chargeHeadId: id }), 'charge_head_unusable');
    // F5: the head is looked up only for a fee; a zero-fee slot with a deposit is priced without a taxed line.
    const depositOnly = await query.price(req({ chargeHeadId: id, feeMinor: 0n }));
    expect(depositOnly.ok && depositOnly.value.totalMinor).toBe(500_000n);
  });

  it('OQ-208: a fee with no head is charge_head_unusable', async () => {
    const { query } = setup();
    await refused(query, req({ chargeHeadId: null }), 'charge_head_unusable');
  });

  it('BR-MNY-05: no collecting entity in force on the day (none, ended, cancelled, not yet in force) is no_collecting_entity', async () => {
    for (const entities of [
      [],
      [entity({ effectiveTo: '2026-12-01' as LocalDate })],
      [entity({ cancelledAt: new Date('2026-05-01T00:00:00Z') })],
      [entity({ effectiveFrom: '2026-12-08' as LocalDate })],
    ]) {
      const { query } = setup({ entities });
      await refused(query, req(), 'no_collecting_entity');
      await refused(query, req({ chargeHeadId: null, feeMinor: 0n }), 'no_collecting_entity');
    }
  });

  it('BR-MNY-01: an amount the invoice could not state (beyond 2^53-1, or rounded to zero) is amount_not_postable', async () => {
    const { query } = setup();
    await refused(query, req({ feeMinor: 9_007_199_254_740_991n, depositMinor: 0n }), 'amount_not_postable');
    const on = setup({ roundOff: true });
    await refused(
      on.query,
      req({ feeMinor: 10n, depositMinor: 0n, chargeHeadId: UNTAXED_HEAD }),
      'amount_not_postable',
    );
  });

  it('NFR-08: a property of another tenant, or an unknown property, answers nothing of this one', async () => {
    const { query } = setup();
    await refused(query, req({ tenantId: OTHER_TENANT }), 'charge_head_unusable');
    await refused(query, req({ propertyId: OTHER_PROPERTY }), 'charge_head_unusable');
  });
});

describe('OQ-208 the query tax equals the invoice tax tables for the same inputs (slice 1 done-when)', () => {
  // The BR-MNY-02 rounding table of invoice-amounts.test.ts (amount, rate, expected tax), as booking fees.
  const table: [bigint, number, bigint][] = [
    [1n, 1800, 0n],
    [3n, 1800, 1n],
    [25n, 1000, 3n],
    [5n, 1000, 1n],
    [4n, 1000, 0n],
    [10_000n, 1800, 1_800n],
    [100n, 1234, 12n],
    [1_000n, 1250, 125n],
  ];
  it.each(table)(
    'BR-MNY-02: a fee of %s paise under a %s bp head is taxed %s paise, as an invoice line is',
    async (fee, rate, tax) => {
      const { fake, query } = setup();
      fake.state.chargeHeads[0] = head(HEAD, { taxRateBp: rate });
      const r = await query.price(req({ feeMinor: fee, depositMinor: 7n }));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.value.fee?.taxMinor).toBe(tax);
      const inv = invoiceTotals(
        [
          { amountMinor: fee, taxRateBp: BigInt(rate) },
          { amountMinor: 7n, taxRateBp: 0n },
        ],
        false,
      );
      expect(inv.ok && inv.value.taxMinor).toBe(r.value.taxMinor);
      expect(inv.ok && inv.value.totalMinor).toBe(r.value.totalMinor);
    },
  );
});

describe('OQ-208 BookingChargeQuery.usableChargeHeads: the live heads of the property among the ids (batched)', () => {
  it('AMN-04: only live heads of this tenant and property are usable; one read answers many ids', async () => {
    const { fake, query } = setup();
    const usable = await query.usableChargeHeads(TENANT, PROPERTY, [
      HEAD,
      UNTAXED_HEAD,
      DELETED_HEAD,
      FOREIGN_HEAD,
      OTHER_TENANT_HEAD,
      MISSING_HEAD,
    ]);
    expect([...usable].sort()).toEqual([HEAD, UNTAXED_HEAD].sort());
    expect(await query.usableChargeHeads(TENANT, PROPERTY, [])).toEqual(new Set());
    expect(await query.usableChargeHeads(OTHER_TENANT, PROPERTY, [HEAD])).toEqual(new Set());
    expect(fake.state.writes).toBe(0);
  });
});

/** A transaction whose charge-head repository ignores the scope it was opened with (a leaky adapter or a lost RLS context). */
function leaky(deps: ReceivablesDeps, rows: () => ChargeHeadRow[], seen: { getMany: string[][]; listLive: number }) {
  const uow = {
    ...deps.uow,
    run: <T>(scope: Parameters<ReceivablesDeps['uow']['run']>[0], fn: (tx: ReceivablesTx) => Promise<T>) =>
      deps.uow.run(scope, (tx) =>
        fn({
          ...tx,
          chargeHeads: {
            ...tx.chargeHeads,
            get: async (id: string) => rows().find((r) => r.id === id) ?? null,
            getMany: async (ids: readonly string[]) => {
              seen.getMany.push([...ids]);
              return rows().filter((r) => ids.includes(r.id));
            },
            listLive: async () => {
              seen.listLive += 1;
              return rows();
            },
          },
        } as ReceivablesTx),
      ),
  };
  return { ...deps, uow } as ReceivablesDeps;
}

describe('OQ-208 / F7 usableChargeHeads reads only the named heads and filters them itself', () => {
  it('AMN-04 / F7: one batched read of the named ids; listLive is never read', async () => {
    const { fake } = setup();
    const seen = { getMany: [] as string[][], listLive: 0 };
    const query = new BookingChargeQuery(leaky(fake.deps(), () => fake.state.chargeHeads, seen));
    await query.usableChargeHeads(TENANT, PROPERTY, [HEAD, UNTAXED_HEAD, HEAD]);
    expect(seen.listLive).toBe(0);
    expect(seen.getMany).toHaveLength(1);
    expect([...seen.getMany[0]!].sort()).toEqual([HEAD, UNTAXED_HEAD].sort());
  });

  it('NFR-08 / F7: a repository that ignores the scope still yields only live heads of this tenant and property', async () => {
    const { fake } = setup();
    const seen = { getMany: [] as string[][], listLive: 0 };
    const query = new BookingChargeQuery(leaky(fake.deps(), () => fake.state.chargeHeads, seen));
    const usable = await query.usableChargeHeads(TENANT, PROPERTY, [
      HEAD,
      DELETED_HEAD,
      FOREIGN_HEAD,
      OTHER_TENANT_HEAD,
    ]);
    expect([...usable]).toEqual([HEAD]);
  });

  it('NFR-08 / F7: price refuses a head of another tenant or property even when the repository returns it', async () => {
    const { fake } = setup();
    const seen = { getMany: [] as string[][], listLive: 0 };
    const query = new BookingChargeQuery(leaky(fake.deps(), () => fake.state.chargeHeads, seen));
    for (const id of [FOREIGN_HEAD, OTHER_TENANT_HEAD, DELETED_HEAD]) {
      const r = await query.price(req({ chargeHeadId: id }));
      expect(r.ok, id).toBe(false);
      if (!r.ok) expect(r.error.details).toEqual([expect.objectContaining({ code: 'charge_head_unusable' })]);
    }
  });
});

describe('OQ-208 / F10 a malformed head id is a typed refusal, never a throw', () => {
  it.each(['not-a-uuid', '0195F3A0-0000-7000-8000-0000000000C1', '00000000-0000-0000-0000-000000000000', ''])(
    'F10: price with chargeHeadId %j is charge_head_unusable and nothing is read',
    async (id) => {
      const { fake } = setup();
      const seen = { getMany: [] as string[][], listLive: 0 };
      const throwing = leaky(
        fake.deps(),
        () => {
          throw new Error('the repository is not read for a malformed id');
        },
        seen,
      );
      const r = await new BookingChargeQuery(throwing).price(req({ chargeHeadId: id }));
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error.code).toBe('BOOKING_CHARGE_NOT_POSTABLE');
        expect(r.error.details).toEqual([expect.objectContaining({ field: 'reason', code: 'charge_head_unusable' })]);
      }
      expect(await new BookingChargeQuery(throwing).usableChargeHeads(TENANT, PROPERTY, [id])).toEqual(new Set());
    },
  );
});

describe('OQ-208 / F5 the head is looked up only for a fee', () => {
  it('F5: a zero fee with a deposit never reads the head and has no taxed line', async () => {
    const { fake } = setup();
    const seen = { getMany: [] as string[][], listLive: 0 };
    const query = new BookingChargeQuery(
      leaky(
        fake.deps(),
        () => {
          throw new Error('the head is not read for a zero fee');
        },
        seen,
      ),
    );
    const r = await query.price(req({ chargeHeadId: DELETED_HEAD, feeMinor: 0n, depositMinor: 250_000n }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.fee).toBeNull();
    expect(r.value.taxMinor).toBe(0n);
    expect(r.value.chargeHeadId).toBeNull();
    expect(r.value.totalMinor).toBe(250_000n);
  });
});

describe('OQ-208 / F4 the priced result carries what the booking invoice snapshots', () => {
  it("F4: the fee line carries the head's HSN/SAC and its line description; the result the entity and the round-off setting", async () => {
    const { query } = setup({ roundOff: true });
    const r = await query.price(req({ chargeHeadId: UNTAXED_HEAD }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.fee).toMatchObject({ hsnSac: '999652', description: 'Amenity booking c2' });
    expect(r.value.collectingEntityId).toBe(ENTITY);
    expect(r.value.roundOffEnabled).toBe(true);
    expect(r.value.taxRateBp).toBe(0);
  });
});

describe('OQ-208 / F11 the amount bound of price() is the booking invoice bound (MAX_MONEY_PAISE)', () => {
  it('F11: MAX_MONEY_PAISE is 2^53-1 paise; a total at the bound is priced, one paisa beyond is amount_not_postable', async () => {
    expect(MAX_MONEY_PAISE).toBe(2n ** 53n - 1n);
    const { query } = setup();
    const at = await query.price(
      req({ chargeHeadId: UNTAXED_HEAD, feeMinor: MAX_MONEY_PAISE - 1_000n, depositMinor: 1_000n }),
    );
    expect(at.ok && at.value.totalMinor).toBe(MAX_MONEY_PAISE);
    const beyond = await query.price(
      req({ chargeHeadId: UNTAXED_HEAD, feeMinor: MAX_MONEY_PAISE - 1_000n, depositMinor: 1_001n }),
    );
    expect(beyond.ok).toBe(false);
    if (!beyond.ok) expect(beyond.error.details).toEqual([expect.objectContaining({ code: 'amount_not_postable' })]);
    const fee = await query.price(
      req({ chargeHeadId: UNTAXED_HEAD, feeMinor: MAX_MONEY_PAISE + 1n, depositMinor: 0n }),
    );
    expect(fee.ok).toBe(false);
  });
});
