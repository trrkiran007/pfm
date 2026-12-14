import type { AccessDenialLog, Page, PageRequest } from '@propsquare/application-kernel';
import type {
  ChannelKind,
  MessageStatus,
  NoticeData,
  NotificationType,
  QUIET_HOURS_HELD_FOR,
  SendFailureClass,
} from '@propsquare/domain-communications';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import type {
  CommunicationsModuleGate,
  CommunicationsScope,
  EmailChannel,
  NotificationTemplateRepository,
  PropertyMessagingFactsQuery,
  UserContactQuery,
  WhatsAppChannel,
  WhatsAppConsentQuery,
  WhatsAppMappingRepository,
} from './ports';
import type { CommunicationsOpsSettings, ProviderCallbackRepository } from './callback-ports';
import type { InvoiceReminderStatusQuery, NotificationRuleRepository } from './reminder-ports';
import type {
  CommunicationsMonitor,
  CommunicationsSettingsTx,
  MemberPreferenceSourceQuery,
  PlanFactsQuery,
  QuietHoursFlagQuery,
} from './settings-ports';

/**
 * I7 slice 3 (COM-01, COM-07, BR-COM-02, BR-COM-04, ADR-0018): the ports of intake, dispatch, the in-app centre and the delivery
 * log. One unit of work is one PostgreSQL transaction in the `communications` schema with the RLS context of its scope; it never
 * writes another context's schema. Contacts and names are read through published queries at send time and never stored.
 */

/** A person a notice is for: `member:<id>` or `user:<id>` (the BR-COM-02 recipient key). */
export interface PersonRef {
  readonly kind: 'member' | 'user';
  readonly id: string;
}

export const personKey = (p: PersonRef): string => `${p.kind}:${p.id}`;

/** The decision of one channel, stored on the notification (skips included). */
export interface ChannelDecisionRecord {
  readonly channel: string;
  readonly outcome: 'allowed' | 'held' | 'skipped';
  readonly reason: string | null;
  readonly heldUntil: string | null;
}

/** One notice to one person (or, for a request that reached nobody, to the requested audience). */
export interface NotificationRecord {
  readonly id: string;
  readonly propertyId: string | null;
  /** BR-COM-02: the producer's source key (the causing event id, or that id with a suffix). */
  readonly sourceEventId: string;
  /** The request's outbox event type (`bookings.notification.requested.v1`) or the internal source. */
  readonly sourceType: string;
  readonly templateKey: string;
  readonly notificationType: NotificationType | null;
  /** `member:<id>`, `user:<id>`, or `staff:<permission>` for an audience that expanded to nobody. */
  readonly recipientKey: string;
  readonly unitId: string | null;
  readonly data: NoticeData;
  readonly decisions: readonly ChannelDecisionRecord[];
}

export interface NotificationRepository {
  /** False when (tenant, source, recipient) exists already (a redelivered or reordered request). */
  insert(row: NotificationRecord): Promise<boolean>;
}

/** A stored message (one external channel of one notification). */
export interface MessageRow {
  readonly id: string;
  readonly notificationId: string;
  readonly propertyId: string | null;
  readonly sourceEventId: string;
  readonly recipientKind: 'member' | 'user';
  readonly recipientId: string;
  readonly channel: Exclude<ChannelKind, 'in_app'>;
  readonly templateKey: string;
  readonly notificationType: NotificationType | null;
  readonly unitId: string | null;
  readonly data: NoticeData;
  readonly status: MessageStatus;
  readonly attempts: number;
  readonly notBefore: Date | null;
  readonly claimedUntil: Date | null;
  readonly providerMessageId: string | null;
  readonly maskedDestination: string | null;
  readonly failureCode: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly version: number;
}

export type NewMessage = Pick<
  MessageRow,
  | 'id'
  | 'notificationId'
  | 'propertyId'
  | 'sourceEventId'
  | 'recipientKind'
  | 'recipientId'
  | 'channel'
  | 'templateKey'
  | 'notificationType'
  | 'unitId'
  | 'data'
  | 'notBefore'
> & {
  /** I7 slice 8 (COM-09): `quiet_hours` when `notBefore` is a quiet-hours hold (released when the flag or the window go). */
  readonly heldFor?: typeof QUIET_HOURS_HELD_FOR | null;
};

/** One append-only status change (`message_event`). */
export interface MessageEventRow {
  readonly id: string;
  readonly messageId: string;
  readonly fromStatus: MessageStatus | null;
  readonly toStatus: MessageStatus;
  /** A provider or reason code (never an address, number or text). */
  readonly code: string | null;
  readonly at: Date;
}

export interface MessageFilter {
  /** R25 m2: the property the log is read for (the repository filters on it, RLS aside). */
  readonly propertyId?: string | undefined;
  readonly status?: MessageStatus | undefined;
  readonly channel?: ChannelKind | undefined;
  readonly notificationType?: NotificationType | undefined;
  readonly memberId?: string | undefined;
  readonly unitId?: string | undefined;
  readonly from?: Date | undefined;
  readonly to?: Date | undefined;
}

export interface MessageRepository {
  /** BR-COM-02: false when (tenant, source, recipient, channel) exists already. */
  insert(row: NewMessage): Promise<boolean>;
  get(id: string): Promise<MessageRow | null>;
  /**
   * ADR-0018 transaction 1: the message `FOR UPDATE SKIP LOCKED` when it is claimable at `now` (queued, its hold passed and its
   * lease expired); null when another dispatcher holds it, it is leased, held, or no longer queued.
   */
  claim(id: string, now: Date): Promise<MessageRow | null>;
  /** The row under its lock (transaction 2), whatever its state. */
  lock(id: string): Promise<MessageRow | null>;
  /** Transaction 1: one more attempt and the lease. */
  recordAttempt(id: string, attempts: number, claimedUntil: Date): Promise<void>;
  /**
   * Moves the state along the message machine (clearing the lease); `fields` set what the transition carries. R25 m4: the row
   * moves only from `move.from` (`AND status = $from`); false when no row did (another dispatcher moved it: superseded).
   */
  setStatus(
    id: string,
    move: { readonly from: MessageStatus; readonly to: MessageStatus },
    fields: {
      readonly providerMessageId?: string | null;
      readonly failureCode?: string | null;
      readonly maskedDestination?: string | null;
    },
  ): Promise<boolean>;
  /** BR-COM-04: a transient failure keeps the message queued until `notBefore`, lease cleared. */
  scheduleRetry(id: string, notBefore: Date, failureCode: string): Promise<void>;
  /** ADR-0018 sweep: claimable messages (queued, hold passed, lease expired) created before `createdBefore` or retried. */
  claimableIds(
    now: Date,
    createdBefore: Date,
    limit: number,
  ): Promise<{ readonly id: string; readonly propertyId: string | null }[]>;
  /** COM-07 log: one keyset page, newest first. */
  page(filter: MessageFilter, request: PageRequest): Promise<Page<MessageRow>>;
  events(messageIds: readonly string[]): Promise<Map<string, MessageEventRow[]>>;
  appendEvent(row: MessageEventRow): Promise<void>;
}

/** An in-app item (rendered on read from its template revision and data). */
export interface InAppItemRow {
  readonly id: string;
  readonly notificationId: string;
  readonly propertyId: string | null;
  readonly recipientKind: 'member' | 'user';
  readonly recipientId: string;
  readonly templateKey: string;
  readonly notificationType: NotificationType | null;
  readonly templateRevisionId: string | null;
  readonly unitId: string | null;
  readonly data: NoticeData;
  readonly readAt: Date | null;
  readonly createdAt: Date;
}

export type NewInAppItem = Omit<InAppItemRow, 'readAt' | 'createdAt'> & { readonly sourceEventId: string };

export interface InAppItemRepository {
  /** BR-COM-02: false when the item of (tenant, source, recipient) exists already. */
  insert(row: NewInAppItem): Promise<boolean>;
  page(recipients: readonly PersonRef[], request: PageRequest): Promise<Page<InAppItemRow>>;
  unreadCount(recipients: readonly PersonRef[]): Promise<number>;
  get(id: string, recipients: readonly PersonRef[]): Promise<InAppItemRow | null>;
  markRead(id: string, recipients: readonly PersonRef[], at: Date): Promise<boolean>;
  markAllRead(recipients: readonly PersonRef[], at: Date): Promise<number>;
}

/** OQ-349: a stored template revision's text (an in-app item renders from the revision it was written with). */
export interface RevisionText {
  readonly id: string;
  readonly templateKey: string;
  readonly channel: ChannelKind;
  readonly subject: string | null;
  readonly body: string | null;
}

export interface TemplateRevisionReader {
  /** The revision of each template at its current version (one read). */
  currentOf(templates: readonly { readonly id: string; readonly version: number }[]): Promise<Map<string, string>>;
  getMany(ids: readonly string[]): Promise<RevisionText[]>;
}

export interface CommunicationsDeliveryTx extends CommunicationsSettingsTx {
  readonly notifications: NotificationRepository;
  readonly messages: MessageRepository;
  readonly inApp: InAppItemRepository;
  readonly templates: NotificationTemplateRepository;
  readonly revisionTexts: TemplateRevisionReader;
  readonly whatsapp: WhatsAppMappingRepository;
  /** I7 slice 4 (ADR-0018 "Webhooks"): the provider callbacks of the tenant in scope. */
  readonly callbacks: ProviderCallbackRepository;
  /** I7 slice 6 fix (R43 / OQ-407): the dues reminder rules the property in scope sees, re-checked at send time. */
  readonly reminderRules: Pick<NotificationRuleRepository, 'listVisible'>;
}

export interface CommunicationsDeliveryUnitOfWork {
  run<T>(scope: CommunicationsScope, fn: (tx: CommunicationsDeliveryTx) => Promise<T>): Promise<T>;
}

// ---------------- Published interfaces of other contexts, declared structurally (ADR-0018 m9) ----------------

/** Residency's `getMembers`: name, contacts and status of members (resolved at send time, never stored). */
export interface MemberDirectoryQuery {
  getMembers(
    tenantId: string,
    propertyId: string,
    memberIds: readonly string[],
  ): Promise<
    readonly {
      readonly id: string;
      readonly name: string;
      readonly mobile: string | null;
      readonly email: string | null;
      readonly status: string;
      /** R22 / OQ-369: the member number (the account label of a member account). */
      readonly memberNo?: string | null;
    }[]
  >;
}

/** I7 slice 7 (COM-04): the titles of announcements of one property (a title is the property's text, never personal data). */
export interface AnnouncementTitleQuery {
  titles(
    tenantId: string,
    propertyId: string,
    announcementIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>>;
}

/** Identity's `StaffNameQueries.displayNames` (staff names for the greeting). */
export interface StaffNameQuery {
  displayNames(tenantId: string, userIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

/**
 * OQ-332: identity's `StaffRecipientQueries.withPermission`: the active users of the tenant holding `permission` in the property
 * (a tenant-wide role covers every property); with no property, the tenant-wide holders only.
 */
/** R25 M4: the R15 marker and the tenant's backfill job. */
export interface PreferenceBackfillGate {
  isDone(tenantId: string): Promise<boolean>;
  schedule(tenantId: string): Promise<void>;
}

export interface StaffRecipientQuery {
  /** OQ-393 (R35, additive): with `roles`, only grants of those roles count. */
  withPermission(
    tenantId: string,
    propertyId: string | null,
    permission: string,
    opts?: { readonly roles?: readonly string[] },
  ): Promise<readonly string[]>;
}

/**
 * OQ-384 (R35): a window shared by every worker (one database row per kind and tenant). `claim` is true for the one caller that
 * takes the window until `until`; false while another holds it.
 */
export interface SharedAlertWindows {
  claim(kind: string, tenantId: string, until: Date): Promise<boolean>;
}

/** The display facts of the records a notice names (Receivables, Bookings, Property-registry and Tenancy published queries). */
export interface NoticeDisplayQuery {
  invoices(
    tenantId: string,
    propertyId: string,
    ids: readonly string[],
  ): Promise<
    readonly {
      readonly id: string;
      readonly number: string | null;
      readonly totalMinor: string;
      readonly balanceMinor: string;
      readonly dueDate: string;
      readonly unitId: string | null;
      /** R22 / OQ-369: the billed account's member when the account has no unit. */
      readonly accountMemberId?: string | null;
    }[]
  >;
  receipts(
    tenantId: string,
    propertyId: string,
    ids: readonly string[],
  ): Promise<
    readonly {
      readonly id: string;
      readonly number: string;
      readonly amountMinor: string;
      readonly date: string;
      readonly unitId: string | null;
      readonly accountMemberId?: string | null;
    }[]
  >;
  payments(
    tenantId: string,
    propertyId: string,
    ids: readonly string[],
  ): Promise<
    readonly {
      readonly id: string;
      readonly amountMinor: string;
      readonly date: string;
      readonly unitId: string | null;
      readonly accountMemberId?: string | null;
    }[]
  >;
  bookings(
    tenantId: string,
    propertyId: string,
    ids: readonly string[],
  ): Promise<
    readonly {
      readonly id: string;
      readonly amenityName: string;
      readonly startsAt: string;
      readonly endsAt: string;
      readonly unitId: string | null;
    }[]
  >;
  unitCodes(tenantId: string, propertyId: string, unitIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
  tenantName(tenantId: string): Promise<string | null>;
}

/**
 * I7 slice 5 (OQ-322): Receivables' published read of a receipt's rendered PDF (by the receipt's UUID, or a duplicate copy's),
 * through its storage port by UUID key. Null when not rendered yet. Never a number in a key, a name or a link; the verification
 * token stays the renderer's (ADR-0017 point 7).
 */
export interface ReceiptAttachmentQuery {
  /**
   * OQ-394 (R35): with `receiptVersion`, the PDF of that version; `not_current` once the receipt moved on (link-only); null when
   * it is not rendered yet (retried; link-only on the last attempt).
   */
  receiptPdf(
    tenantId: string,
    propertyId: string,
    ref: { readonly receiptId: string; readonly reprintId: string | null },
    opts?: { readonly receiptVersion?: number | null },
  ): Promise<{ readonly fileName: string; readonly content: Uint8Array } | 'not_current' | null>;
}

/** The provider answer of one send attempt (`ChannelSendResult`), widened with the failure class names of the domain. */
export type SendAttemptResult =
  | { readonly ok: true; readonly providerMessageId: string | null }
  | { readonly ok: false; readonly failure: SendFailureClass; readonly code: string };

export interface DeliveryDeps {
  readonly uow: CommunicationsDeliveryUnitOfWork;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  /** BR-COM-04: the retry jitter in [0, 1) (Math.random in production, fixed in tests). */
  readonly jitter: () => number;
  readonly properties: PropertyMessagingFactsQuery;
  readonly plans: PlanFactsQuery;
  readonly members: MemberDirectoryQuery;
  readonly userContacts: UserContactQuery;
  readonly staffNames: StaffNameQuery;
  readonly staff: StaffRecipientQuery;
  /** OQ-330 / R14 m4: a staff user's WhatsApp consent, their member consent in the property included. */
  readonly consent: WhatsAppConsentQuery;
  readonly display: NoticeDisplayQuery;
  readonly email: EmailChannel;
  readonly whatsapp: WhatsAppChannel;
  /**
   * R15 (OQ-360), R25 M4: intake reads only the tenant's backfill marker (`isDone`, one indexed read); when it is absent it asks
   * for the tenant's backfill job (`schedule`, one job per tenant: the worker's job id dedupes) and defers the request.
   */
  readonly backfill: PreferenceBackfillGate;
  readonly monitor: CommunicationsMonitor;
  /** The web origin of deep links. */
  readonly webBaseUrl: string;
  /**
   * I7 slice 5 (OQ-322): the receipt PDF an email receipt notice attaches. Absent in compositions that bind none (the email then
   * goes without the file; production binds it).
   */
  readonly receiptAttachments?: ReceiptAttachmentQuery;
  /**
   * I7 slice 4 (R26 / OQ-371): the stored operational thresholds (the backfill-wait alert). Absent in compositions that bind none:
   * the defaults apply.
   */
  readonly opsSettings?: CommunicationsOpsSettings;
  /** OQ-384 (R35): the backfill-wait alert window shared across workers. Absent: per process only (R29 m4). */
  readonly alertWindows?: SharedAlertWindows;
  /**
   * I7 slice 6 (BR-COM-03): Receivables' `InvoiceReminderStatus.forInvoices`, read at intake (R41) and at send time for a dues
   * reminder. Required (R44 m3); a dues reminder without an answer fails closed (retried), never sent unchecked.
   */
  readonly invoiceStatus: InvoiceReminderStatusQuery;
  /** I7 slice 7 (COM-04): the announcement titles a notice renders (`announcement.title`). Absent: the title renders empty. */
  readonly announcementTitles?: AnnouncementTitleQuery;
  /**
   * I7 slice 8 (COM-09, Q-12): Tenancy's flag `com.quiet_hours`, read before a transaction opens. Absent: off, nothing is held
   * (compositions that bind none behave as before the slice).
   */
  readonly quietHoursFlag?: QuietHoursFlagQuery;
}

/** The API's view of the in-app centre and the delivery log. */
export interface DeliveryReadDeps {
  readonly uow: CommunicationsDeliveryUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly clock: Clock;
  readonly modules: CommunicationsModuleGate;
  readonly properties: PropertyMessagingFactsQuery;
  readonly members: MemberDirectoryQuery & {
    memberIdForUser(input: { tenantId: string; propertyId: string; userId: string }): Promise<string | null>;
  };
  readonly staffNames: StaffNameQuery;
  readonly display: NoticeDisplayQuery;
  readonly webBaseUrl: string;
  /** I7 slice 7 (COM-04): the announcement titles an in-app item renders. Absent: the title renders empty. */
  readonly announcementTitles?: AnnouncementTitleQuery;
}

export type { MemberPreferenceSourceQuery };
