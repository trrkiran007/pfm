import { isUuid } from '@propsquare/shared-kernel';
import type { NoticeData, NoticeFacts } from '@propsquare/domain-communications';
import type {
  AnnouncementTitleQuery,
  MemberDirectoryQuery,
  NoticeDisplayQuery,
  PersonRef,
  StaffNameQuery,
} from './delivery-ports';
import type { PropertyMessagingFacts, PropertyMessagingFactsQuery, UserContactQuery } from './ports';

/**
 * I7 slice 3 (COM-05, ADR-0018): the facts a notice renders with, read at send time (or on read for an in-app item) through the
 * published queries of other contexts, in one batched read per query and property (no N+1). Nothing read here is stored.
 */
export interface NoticeSubject {
  readonly propertyId: string | null;
  readonly recipient: PersonRef;
  readonly unitId: string | null;
  readonly data: NoticeData;
}

export interface ResolvedNotice {
  readonly facts: NoticeFacts;
  /** The property's IANA timezone (instants are shown in it); Asia/Kolkata for a tenant-wide notice. */
  readonly timeZone: string;
  readonly property: PropertyMessagingFacts | null;
  /** The recipient's contact points (never stored; only a masked form reaches the log). */
  readonly contact: { readonly email: string | null; readonly mobile: string | null };
}

export interface NoticeFactsDeps {
  readonly properties: PropertyMessagingFactsQuery;
  readonly members: MemberDirectoryQuery;
  readonly staffNames: StaffNameQuery;
  readonly display: NoticeDisplayQuery;
  readonly webBaseUrl: string;
  /** Only dispatch needs contacts; the in-app read passes none. */
  readonly userContacts?: UserContactQuery;
  /**
   * I7 slice 7 (COM-04): the titles of the property's announcements (`announcement.title`), read in our own schema in one read
   * per property. Absent in compositions that bind none: the title renders empty.
   */
  readonly announcementTitles?: AnnouncementTitleQuery;
}

const DEFAULT_TIME_ZONE = 'Asia/Kolkata';
const idsOf = (subjects: readonly NoticeSubject[], key: string): string[] => [
  ...new Set(subjects.map((s) => s.data[key]).filter((v): v is string => isUuid(v))),
];

const pickName = (members: ReadonlyMap<string, { readonly name: string }> | undefined, id: unknown): string | null =>
  members && typeof id === 'string' ? (members.get(id)?.name ?? null) : null;

/** Resolves every subject (in order) with one read per query and property. */
export async function resolveNotices(
  d: NoticeFactsDeps,
  tenantId: string,
  subjects: readonly NoticeSubject[],
): Promise<ResolvedNotice[]> {
  const propertyIds = [...new Set(subjects.map((s) => s.propertyId).filter((p): p is string => p !== null))];
  const properties = new Map(
    (propertyIds.length ? await d.properties.facts(tenantId, propertyIds) : []).map((p) => [p.id, p] as const),
  );
  const needsTenantName = subjects.some((s) => s.propertyId === null);
  const tenantName = needsTenantName ? await d.display.tenantName(tenantId) : null;

  const userIds = [...new Set(subjects.filter((s) => s.recipient.kind === 'user').map((s) => s.recipient.id))];
  const staffNames = userIds.length ? await d.staffNames.displayNames(tenantId, userIds) : new Map<string, string>();
  const userContacts =
    userIds.length && d.userContacts
      ? await d.userContacts.contacts(tenantId, userIds)
      : new Map<string, { email: string | null; mobile: string | null }>();

  const perProperty = new Map<
    string,
    {
      members: Map<string, { name: string; email: string | null; mobile: string | null; memberNo?: string | null }>;
      invoices: Map<string, Awaited<ReturnType<NoticeDisplayQuery['invoices']>>[number]>;
      receipts: Map<string, Awaited<ReturnType<NoticeDisplayQuery['receipts']>>[number]>;
      payments: Map<string, Awaited<ReturnType<NoticeDisplayQuery['payments']>>[number]>;
      bookings: Map<string, Awaited<ReturnType<NoticeDisplayQuery['bookings']>>[number]>;
      units: ReadonlyMap<string, string>;
      titles: ReadonlyMap<string, string>;
    }
  >();
  for (const propertyId of propertyIds) {
    const own = subjects.filter((s) => s.propertyId === propertyId);
    // I7 slice 5 (OQ-332): the member a staff notice is about and the payer are read with the recipients (one read).
    const memberIds = [
      ...new Set([
        ...own.filter((s) => s.recipient.kind === 'member').map((s) => s.recipient.id),
        ...idsOf(own, 'memberId'),
        ...idsOf(own, 'payerMemberId'),
      ]),
    ];
    const ask = async <T extends { id: string }>(
      ids: string[],
      q: (t: string, p: string, ids: readonly string[]) => Promise<readonly T[]>,
    ) => new Map((ids.length ? await q(tenantId, propertyId, ids) : []).map((r) => [r.id, r] as const));
    const members = await ask(memberIds, (t, p, i) => d.members.getMembers(t, p, i));
    const invoices = await ask(idsOf(own, 'invoiceId'), (t, p, i) => d.display.invoices(t, p, i));
    const receipts = await ask(idsOf(own, 'receiptId'), (t, p, i) => d.display.receipts(t, p, i));
    const payments = await ask(idsOf(own, 'paymentId'), (t, p, i) => d.display.payments(t, p, i));
    const bookings = await ask(idsOf(own, 'bookingId'), (t, p, i) => d.display.bookings(t, p, i));
    const unitIds = new Set<string>();
    for (const s of own) if (s.unitId) unitIds.add(s.unitId);
    for (const r of [...invoices.values(), ...receipts.values(), ...payments.values(), ...bookings.values()])
      if (r.unitId) unitIds.add(r.unitId);
    const units = unitIds.size ? await d.display.unitCodes(tenantId, propertyId, [...unitIds]) : new Map();
    // R22 / OQ-369: the members of member accounts (no unit) not already read as recipients, for their member numbers.
    const accountMembers = new Set<string>();
    for (const r of [...invoices.values(), ...receipts.values(), ...payments.values()])
      if (!r.unitId && r.accountMemberId && !members.has(r.accountMemberId)) accountMembers.add(r.accountMemberId);
    if (accountMembers.size)
      for (const m of await d.members.getMembers(tenantId, propertyId, [...accountMembers])) members.set(m.id, m);
    const announcementIds = idsOf(own, 'announcementId');
    const titles =
      announcementIds.length && d.announcementTitles
        ? await d.announcementTitles.titles(tenantId, propertyId, announcementIds)
        : new Map<string, string>();
    perProperty.set(propertyId, { members, invoices, receipts, payments, bookings, units, titles });
  }

  return subjects.map((s): ResolvedNotice => {
    const property = s.propertyId ? (properties.get(s.propertyId) ?? null) : null;
    const facts = s.propertyId ? perProperty.get(s.propertyId) : undefined;
    const member = s.recipient.kind === 'member' ? facts?.members.get(s.recipient.id) : undefined;
    const pick = <T>(m: Map<string, T> | undefined, key: string): T | null => {
      const id = s.data[key];
      return m && typeof id === 'string' ? (m.get(id) ?? null) : null;
    };
    const invoice = pick(facts?.invoices, 'invoiceId');
    const receipt = pick(facts?.receipts, 'receiptId');
    const payment = pick(facts?.payments, 'paymentId');
    const booking = pick(facts?.bookings, 'bookingId');
    const unitId = s.unitId ?? invoice?.unitId ?? receipt?.unitId ?? payment?.unitId ?? booking?.unitId ?? null;
    // OQ-387 (R32): a booking notice without a unit names its member's number (the member the notice is about).
    const bookingMemberId =
      isUuid(s.data.bookingId) && !unitId && isUuid(s.data.memberId) ? (s.data.memberId as string) : null;
    const accountMemberId =
      invoice?.accountMemberId ?? receipt?.accountMemberId ?? payment?.accountMemberId ?? bookingMemberId ?? null;
    const memberNumber = accountMemberId ? (facts?.members.get(accountMemberId)?.memberNo ?? null) : null;
    const recipientName = member ? member.name : (staffNames.get(s.recipient.id) ?? null);
    const contact =
      s.recipient.kind === 'member'
        ? { email: member?.email ?? null, mobile: member?.mobile ?? null }
        : {
            email: userContacts.get(s.recipient.id)?.email ?? null,
            mobile: userContacts.get(s.recipient.id)?.mobile ?? null,
          };
    return {
      property,
      timeZone: property?.timezone ?? DEFAULT_TIME_ZONE,
      contact,
      facts: {
        webBaseUrl: d.webBaseUrl,
        recipientName: s.recipient.kind === 'member' ? (member?.name ?? null) : recipientName,
        property: property ? { name: property.name, terminology: property.terminology ?? {} } : null,
        tenantName,
        unitCode: unitId ? (facts?.units.get(unitId) ?? null) : null,
        memberNumber,
        memberName: pickName(facts?.members, s.data.memberId),
        payerName: pickName(facts?.members, s.data.payerMemberId),
        invoice:
          invoice && invoice.number !== null
            ? {
                number: invoice.number,
                totalMinor: invoice.totalMinor,
                balanceMinor: invoice.balanceMinor,
                dueDate: invoice.dueDate,
              }
            : null,
        receipt: receipt ? { number: receipt.number, amountMinor: receipt.amountMinor, date: receipt.date } : null,
        payment: payment ? { amountMinor: payment.amountMinor, date: payment.date } : null,
        booking: booking
          ? { amenityName: booking.amenityName, startsAt: booking.startsAt, endsAt: booking.endsAt }
          : null,
        announcementTitle: isUuid(s.data.announcementId)
          ? (facts?.titles.get(s.data.announcementId as string) ?? null)
          : null,
      },
    };
  });
}
