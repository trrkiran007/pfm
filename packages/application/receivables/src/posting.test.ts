import type { Actor, Grant } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { CollectingEntityService } from './collecting-entity-service';
import { postInvoices, type PostingContext, type PostingDraft } from './posting';
import { BANK, FakeReceivables, META, PROPERTY, TENANT } from './testing';

/** R1 (OQ-70) at the application level: the refusal is decided before any account lock, number or write. */
const actor = (role: Grant['role']): Actor => ({
  userId: '0195f3a0-0000-7000-8000-0000000000a1',
  sessionId: '0195f3a0-0000-7000-8000-0000000000a2',
  isPlatformAdmin: false,
  activeTenantId: TENANT,
  activePropertyId: PROPERTY,
  grants: [{ role, tenantId: TENANT, propertyId: null }],
});
const ADMIN = actor('TENANT_ADMIN');

const entityInput = (taxRegistration: string | null) => ({
  legalName: 'Green Meadows Maintenance Trust',
  taxRegistration,
  bank: { ...BANK },
  idempotency: { key: `k-entity-${taxRegistration ?? 'none'}`, requestHash: 'h1' },
});

describe('OQ-70 (R1) application: an entity without a tax registration cannot post a taxed line', () => {
  it('R1: postInvoices aborts TAX_REGISTRATION_REQUIRED before any lock or number; the series is unchanged', async () => {
    const fake = new FakeReceivables();
    const created = await new CollectingEntityService(fake.deps()).create(
      ADMIN,
      PROPERTY,
      entityInput(null),
      META,
    );
    expect(created.ok).toBe(true);
    const seriesBefore = JSON.stringify(fake.state.series);
    const deps = fake.deps();
    const ctx: PostingContext = {
      tenantId: TENANT,
      propertyId: PROPERTY,
      timezone: 'Asia/Kolkata',
      actor: ADMIN,
      meta: META,
      ids: deps.ids,
      clock: deps.clock,
    };
    const taxed: PostingDraft = {
      party: { kind: 'unit', id: '0195f3a0-0000-7000-8000-0000000000b1' },
      lines: [{ description: 'Maintenance', hsnSac: null, taxRateBp: 1800n, amountMinor: 100_000n }],
      billTo: null,
    };
    await expect(
      deps.uow.run({ tenantId: TENANT, propertyId: PROPERTY, userId: ADMIN.userId }, (tx) =>
        postInvoices(tx, ctx, [taxed]),
      ),
    ).rejects.toMatchObject({ error: { code: 'TAX_REGISTRATION_REQUIRED' } });
    expect(JSON.stringify(fake.state.series)).toBe(seriesBefore);
  });

  it('R1: the same entity with a registration passes the check (the refusal is not over-broad)', async () => {
    const fake = new FakeReceivables();
    const created = await new CollectingEntityService(fake.deps()).create(
      ADMIN,
      PROPERTY,
      entityInput('29ABCDE1234F1Z5'),
      META,
    );
    expect(created.ok).toBe(true);
    const deps = fake.deps();
    const ctx: PostingContext = {
      tenantId: TENANT,
      propertyId: PROPERTY,
      timezone: 'Asia/Kolkata',
      actor: ADMIN,
      meta: META,
      ids: deps.ids,
      clock: deps.clock,
    };
    const taxed: PostingDraft = {
      party: { kind: 'unit', id: '0195f3a0-0000-7000-8000-0000000000b1' },
      lines: [{ description: 'Maintenance', hsnSac: null, taxRateBp: 1800n, amountMinor: 100_000n }],
      billTo: null,
    };
    // The check passes; the fake does not model accounts, so the posting stops at the first unsupported port.
    const outcome = await deps.uow
      .run({ tenantId: TENANT, propertyId: PROPERTY, userId: ADMIN.userId }, (tx) => postInvoices(tx, ctx, [taxed]))
      .then(
        () => 'posted',
        (e: unknown) => (e as { error?: { code?: string } }).error?.code ?? String(e),
      );
    expect(outcome).not.toBe('TAX_REGISTRATION_REQUIRED');
  });
});
