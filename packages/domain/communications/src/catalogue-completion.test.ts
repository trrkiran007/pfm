import { describe, expect, it } from 'vitest';
import {
  MERGE_FIELDS,
  SAMPLE_MERGE_VALUES,
  allowedMergeFields,
  catalogueEntry,
  invitationLink,
  isStaffNoticeKey,
  noticeLinks,
  noticeMergeValues,
  renderTemplate,
  runPeriodLabel,
  secretMessageValues,
  secretTemplate,
  type NoticeFacts,
} from './index';

/**
 * I7 slice 5 (COM-02, OQ-91, OQ-261, OQ-296, OQ-322, OQ-331, OQ-332, OQ-370): the merge values the completed catalogue needs:
 * the staff notices (member and payer names, the invoice run's period and count, links to the staff pages), the deposit
 * released wording (how much went against the invoice) and the secret messages (OTP and invitation link, never stored).
 */
const BASE = 'https://app.propsquare.test';
const ID = (n: number) => `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const CTX = { timeZone: 'Asia/Kolkata' };

const facts = (over: Partial<NoticeFacts> = {}): NoticeFacts => ({
  webBaseUrl: BASE,
  recipientName: 'Asha Example',
  property: { name: 'Sample Residency', terminology: {} },
  tenantName: null,
  unitCode: 'A-101',
  invoice: null,
  receipt: null,
  payment: null,
  booking: null,
  ...over,
});

describe('OQ-91 / OQ-332 staff notice values', () => {
  it('OQ-91: run.period is the month when the run covers one calendar month, else both dates; out-of-shape dates give none', () => {
    expect(runPeriodLabel('2026-12-01', '2026-12-31')).toBe('December 2026');
    expect(runPeriodLabel('2027-02-01', '2027-02-28')).toBe('February 2027');
    expect(runPeriodLabel('2026-12-05', '2027-01-04')).toBe('05-12-2026 to 04-01-2027');
    expect(runPeriodLabel('2026-12-01', '2026-12-30')).toBe('01-12-2026 to 30-12-2026');
    expect(runPeriodLabel('2026-12-01', null)).toBe('01-12-2026');
    expect(runPeriodLabel(null, null)).toBeNull();
    expect(runPeriodLabel('2026-13-01', '2026-13-31')).toBeNull();
  });

  it('OQ-91: an invoice run notice renders its period, count and a link to the staff run page (ids only)', () => {
    const data = { runId: ID(5), periodStartDate: '2026-12-01', periodEndDate: '2026-12-31', invoiceCount: 120 };
    const v = noticeMergeValues(data, facts(), 'staff.invoice_run.posted');
    expect(v['run.period']).toBe('December 2026');
    expect(v['run.invoiceCount']).toBe(120);
    expect(v['run.link']).toBe(`${BASE}/staff/invoice-runs/${ID(5)}`);
    const entry = catalogueEntry('staff.invoice_run.posted')!;
    const r = renderTemplate(
      entry,
      {
        templateKey: 'staff.invoice_run.posted',
        channel: 'in_app',
        subject: 'Run {{run.period}}',
        body: '{{run.invoiceCount}} posted: {{run.link}}',
      },
      v,
      CTX,
    );
    expect(r.ok && r.value.channel === 'in_app' && r.value.body).toBe(
      `120 posted: ${BASE}/staff/invoice-runs/${ID(5)}`,
    );
  });

  it('OQ-332: a staff notice links to the staff pages, a member notice to /me (ADR-0008: ids only, never a number)', () => {
    const data = { bookingId: ID(4), paymentId: ID(3), invoiceId: ID(1), receiptId: ID(2) };
    expect(isStaffNoticeKey('staff.booking.approval_needed')).toBe(true);
    expect(isStaffNoticeKey('booking.confirmed')).toBe(false);
    expect(noticeLinks(BASE, data, 'staff')).toEqual({
      'invoice.link': `${BASE}/staff/invoices/${ID(1)}`,
      'receipt.link': `${BASE}/staff/receipts/${ID(2)}`,
      'payment.link': `${BASE}/staff/payments/${ID(3)}`,
      'booking.link': `${BASE}/staff/bookings/${ID(4)}`,
    });
    expect(noticeMergeValues(data, facts(), 'staff.booking.payment_reversed')['booking.link']).toBe(
      `${BASE}/staff/bookings/${ID(4)}`,
    );
    expect(noticeMergeValues(data, facts(), 'booking.confirmed')['booking.link']).toBe(`${BASE}/me/bookings/${ID(4)}`);
    // Without a key (the earlier callers) the member paths stay.
    expect(noticeMergeValues(data, facts())['booking.link']).toBe(`${BASE}/me/bookings/${ID(4)}`);
  });

  it('OQ-332: member.name and payer.name come from the facts read at send time (never from the request data)', () => {
    const v = noticeMergeValues(
      { memberId: ID(7), payerMemberId: ID(8) },
      facts({ memberName: 'Ravi Sample', payerName: 'Meera Sample' }),
      'staff.payment.confirmation_needed',
    );
    expect(v['member.name']).toBe('Ravi Sample');
    expect(v['payer.name']).toBe('Meera Sample');
    expect(noticeMergeValues({}, facts())['member.name']).toBeUndefined();
  });

  it('COM-02: the payment date of a notice whose record is not readable yet comes from its data (YYYY-MM-DD only)', () => {
    expect(noticeMergeValues({ paymentDate: '2026-12-05' }, facts())['payment.date']).toBe('2026-12-05');
    expect(noticeMergeValues({ paymentDate: 'yesterday' }, facts())['payment.date']).toBeUndefined();
    // A payment read at send time wins over the data (the facts are the current truth).
    expect(
      noticeMergeValues({ paymentDate: '2026-12-05' }, facts({ payment: { amountMinor: '100', date: '2026-12-06' } }))[
        'payment.date'
      ],
    ).toBe('2026-12-06');
  });
});

describe('OQ-296 / OQ-370 deposit released wording', () => {
  it('OQ-296: deposit.applied is a money field of both deposit notices (the allowlist only grows)', () => {
    expect(MERGE_FIELDS['deposit.applied']).toBe('money');
    expect(SAMPLE_MERGE_VALUES['deposit.applied']).toMatch(/^\d+$/);
    for (const key of ['booking.deposit_released', 'booking.deposit_forfeited'])
      expect(allowedMergeFields(catalogueEntry(key)!)).toEqual(
        expect.arrayContaining(['deposit.held', 'deposit.released', 'deposit.deducted', 'deposit.applied']),
      );
  });

  it('OQ-296: the released notice shows how much went against the invoice (appliedMinor) and how much was kept', () => {
    const v = noticeMergeValues(
      { heldMinor: '500000', deductedMinor: '150000', creditedMinor: '350000', appliedMinor: '200000' },
      facts(),
      'booking.deposit_released',
    );
    expect(v).toMatchObject({
      'deposit.held': '500000',
      'deposit.deducted': '150000',
      'deposit.released': '350000',
      'deposit.applied': '200000',
    });
  });
});

describe('OQ-331 / OQ-343 secret messages', () => {
  it('OQ-331 / m9: the invitation link carries the token in the fragment of the invite page; nothing else', () => {
    expect(invitationLink(`${BASE}/`, 'abc_DEF-123')).toBe(`${BASE}/invite#token=abc_DEF-123`);
    expect(invitationLink(BASE, 'a b&c')).toBe(`${BASE}/invite#token=a%20b%26c`);
  });

  it('OQ-331: an OTP email renders from the secret constant with the code and expiry only', () => {
    const t = secretTemplate('identity.otp', 'email')!;
    const values = secretMessageValues('otp', {
      secret: '481516',
      expiresAt: '2026-12-13T04:35:00.000Z',
      webBaseUrl: BASE,
      tenantName: null,
      role: null,
    });
    expect(values).toEqual({ 'otp.code': '481516', 'otp.expiresAt': '2026-12-13T04:35:00.000Z' });
    const r = renderTemplate(catalogueEntry('identity.otp')!, t, values, CTX);
    expect(r.ok && r.value.channel === 'email' && r.value.text).toContain('481516');
  });

  it('OQ-331: an invitation email renders without a recipient name (the invitee is not known by name), with tenant, role and link', () => {
    const t = secretTemplate('identity.invitation', 'email')!;
    expect(t.version).toBeGreaterThanOrEqual(2);
    expect(`${t.subject} ${t.body}`).not.toContain('{{recipient.name}}');
    const values = secretMessageValues('invitation', {
      secret: 'tok3n',
      expiresAt: '2026-12-17T04:30:00.000Z',
      webBaseUrl: BASE,
      tenantName: 'Sample Estates',
      role: 'property_manager',
    });
    const r = renderTemplate(catalogueEntry('identity.invitation')!, t, values, CTX);
    expect(r.ok).toBe(true);
    if (r.ok && r.value.channel === 'email') {
      expect(r.value.subject).toContain('Sample Estates');
      expect(r.value.text).toContain(`${BASE}/invite#token=tok3n`);
      expect(r.value.text).toContain('property_manager');
    }
  });

  it('OQ-331: an invitation without a tenant name or role is refused, never rendered blank', () => {
    const t = secretTemplate('identity.invitation', 'email')!;
    const values = secretMessageValues('invitation', {
      secret: 'tok3n',
      expiresAt: '2026-12-17T04:30:00.000Z',
      webBaseUrl: BASE,
      tenantName: null,
      role: null,
    });
    expect(renderTemplate(catalogueEntry('identity.invitation')!, t, values, CTX).ok).toBe(false);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-91 run period and count (mutation review)', () => {
  it('OQ-91: a run that ends on the last day but starts after the first is shown by its dates, never as the month (D02)', () => {
    expect(runPeriodLabel('2026-12-02', '2026-12-31')).toBe('02-12-2026 to 31-12-2026');
    expect(runPeriodLabel('2027-02-15', '2027-02-28')).toBe('15-02-2027 to 28-02-2027');
  });

  it('OQ-91: run.invoiceCount is a count only; anything else in the data is not merged (D08)', () => {
    for (const bad of ['0120', -1, 1.5, 'many', true] as never[])
      expect(
        noticeMergeValues({ invoiceCount: bad }, facts(), 'staff.invoice_run.posted')['run.invoiceCount'],
      ).toBeUndefined();
    expect(noticeMergeValues({ invoiceCount: 0 }, facts(), 'staff.invoice_run.posted')['run.invoiceCount']).toBe(0);
  });
});

describe('OQ-331 invitation values (mutation review)', () => {
  it('OQ-331: an invitation with its tenant name but no role is refused (no default role is invented) (D16)', () => {
    const t = secretTemplate('identity.invitation', 'email')!;
    const values = secretMessageValues('invitation', {
      secret: 'tok3n',
      expiresAt: '2026-12-17T04:30:00.000Z',
      webBaseUrl: BASE,
      tenantName: 'Sample Estates',
      role: null,
    });
    expect(values['invitation.role']).toBeUndefined();
    expect(renderTemplate(catalogueEntry('identity.invitation')!, t, values, CTX).ok).toBe(false);
  });

  it('OQ-331: an invitation with its role but no tenant name is refused (never a blank tenant) (D15)', () => {
    const t = secretTemplate('identity.invitation', 'email')!;
    const values = secretMessageValues('invitation', {
      secret: 'tok3n',
      expiresAt: '2026-12-17T04:30:00.000Z',
      webBaseUrl: BASE,
      tenantName: null,
      role: 'property_manager',
    });
    expect(values['tenant.name']).toBeUndefined();
    expect(renderTemplate(catalogueEntry('identity.invitation')!, t, values, CTX).ok).toBe(false);
  });

  it('OQ-331: the invitation tells a recipient who did not expect it to ignore it (D21)', () => {
    expect(secretTemplate('identity.invitation', 'email')!.body).toContain(
      'If you did not expect this invitation, ignore this email.',
    );
  });
});
