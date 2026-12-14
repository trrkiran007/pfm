import type {
  AccessDenialLog,
  AuditRecorder,
  EventOutbox,
  IdempotencyLedger,
  Page,
  PageRequest,
} from '@propsquare/application-kernel';
import type {
  AnnouncementAttachmentType,
  AnnouncementStatus,
  AudienceOccupancyType,
  AudienceSpec,
  ChannelKind,
} from '@propsquare/domain-communications';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import type {
  InAppItemRepository,
  MemberDirectoryQuery,
  MessageRepository,
  NotificationRepository,
  PreferenceBackfillGate,
  TemplateRevisionReader,
} from './delivery-ports';
import type {
  CommunicationsModuleGate,
  CommunicationsScope,
  NotificationTemplateRepository,
  PropertyMessagingFactsQuery,
} from './ports';
import type { NotificationQuotaQuery } from './public';
import type { TenantPropertiesQuery } from './reminder-ports';
import type {
  ChannelConsentRepository,
  CommunicationsInbox,
  CommunicationsMonitor,
  NotificationPreferenceRepository,
  PlanFactsQuery,
  PropertyChannelSettingRepository,
} from './settings-ports';

/**
 * I7 slice 7 (COM-04, BR-COM-02, BR-COM-05, OQ-326, OQ-327, OQ-335, OQ-336; I7.md "Announcements (COM-04)"): the ports of
 * announcements. One unit of work is one PostgreSQL transaction in the `communications` schema with the RLS context of its scope
 * (ADR-0004); it never writes another context's schema. Property-registry, Residency and Receivables are read through their
 * published queries, declared here structurally (ADR-0018 m9), always between our transactions.
 */

/** A stored announcement (the migration is authoritative). Title and body are the property's own text, never a person's data. */
export interface StoredAnnouncement {
  readonly id: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly title: string;
  readonly body: string;
  readonly audience: AudienceSpec;
  readonly channels: readonly ChannelKind[];
  readonly status: AnnouncementStatus;
  readonly scheduledAt: Date | null;
  /** When sending started (send now, or the scheduler fired it). */
  readonly sendStartedAt: Date | null;
  readonly sentAt: Date | null;
  readonly cancelledAt: Date | null;
  /** The fan-out's first stage is done: every recipient row is written (the resume point of the second stage). */
  readonly recipientsResolvedAt: Date | null;
  readonly recipientCount: number | null;
  readonly createdBy: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly version: number;
}

export interface NewAnnouncement {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly audience: AudienceSpec;
  readonly channels: readonly ChannelKind[];
}

export type AnnouncementContent = Omit<NewAnnouncement, 'id'>;

export interface AnnouncementFilter {
  readonly status?: AnnouncementStatus | undefined;
}

export interface AnnouncementRepository {
  /** A draft at version 1 in the property in scope. */
  insert(row: NewAnnouncement): Promise<StoredAnnouncement>;
  /** One announcement of the property in scope (`forUpdate` locks it); null for another tenant's or property's. */
  get(id: string, opts?: { readonly forUpdate?: boolean }): Promise<StoredAnnouncement | null>;
  getMany(ids: readonly string[]): Promise<StoredAnnouncement[]>;
  /** Newest first (created_at, id), keyset by the cursor. */
  page(filter: AnnouncementFilter, request: PageRequest): Promise<Page<StoredAnnouncement>>;
  /** A draft's content at `expectedVersion` + 1; null on a stale version or when it is no longer a draft. */
  updateContent(id: string, content: AnnouncementContent, expectedVersion: number): Promise<StoredAnnouncement | null>;
  /**
   * Moves the state along the machine (`AND status = from`, and `AND version = expectedVersion` when given), version + 1, with the
   * instants the move carries. Null when no row moved (another request moved it first, or a stale version).
   */
  transition(
    id: string,
    move: { readonly from: AnnouncementStatus; readonly to: AnnouncementStatus },
    fields: {
      readonly scheduledAt?: Date | null;
      readonly sendStartedAt?: Date;
      readonly sentAt?: Date;
      readonly cancelledAt?: Date;
    },
    expectedVersion?: number | null,
  ): Promise<StoredAnnouncement | null>;
  /** The fan-out's first stage is done: the recipient count (once; a later call changes nothing). */
  markRecipientsResolved(id: string, count: number, at: Date): Promise<void>;
  /** A sending announcement's progress mark (`updated_at`), so the scheduler resumes only a fan-out that stopped. */
  touch(id: string): Promise<void>;
  /** The property's scheduled announcements due at `now` (`scheduled_at <= now`), oldest first. */
  dueScheduled(now: Date, limit: number): Promise<StoredAnnouncement[]>;
  /** The property's announcements still sending whose last progress is older than `before` (a fan-out that stopped). */
  staleSending(before: Date, limit: number): Promise<StoredAnnouncement[]>;
  /** The titles of announcements of the tenant in scope (the dispatcher and the in-app centre render with them). */
  titles(ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

export interface StoredAttachment {
  readonly id: string;
  readonly announcementId: string;
  /** `announcements/<tenant>/<property>/<announcement>/<attachment>`: UUIDs only (CLAUDE.md section 7). */
  readonly storageKey: string;
  readonly fileName: string;
  readonly contentType: AnnouncementAttachmentType;
  readonly sizeBytes: number;
  readonly confirmedAt: Date | null;
  readonly createdAt: Date;
}

export interface AnnouncementAttachmentRepository {
  insert(row: Omit<StoredAttachment, 'confirmedAt' | 'createdAt'>): Promise<void>;
  get(id: string, announcementId: string): Promise<StoredAttachment | null>;
  /** The confirmed attachments of each announcement, oldest first. */
  confirmedOf(announcementIds: readonly string[]): Promise<ReadonlyMap<string, StoredAttachment[]>>;
  /** Confirms an unconfirmed attachment; false when it was confirmed already. */
  confirm(id: string, at: Date): Promise<boolean>;
}

export interface AnnouncementRecipientRepository {
  /** `INSERT ... ON CONFLICT (tenant, announcement, member) DO NOTHING`: how many were new. */
  insertMany(announcementId: string, memberIds: readonly string[]): Promise<number>;
  count(announcementId: string): Promise<number>;
  /** Recipients not yet notified, ascending by member id, no lock (read before a chunk's facts are fetched). */
  pendingPeek(announcementId: string, limit: number): Promise<string[]>;
  /** Of these members, the ones still pending, locked `FOR UPDATE SKIP LOCKED` (another worker's chunk is skipped). */
  lockPending(announcementId: string, memberIds: readonly string[]): Promise<string[]>;
  markNotified(announcementId: string, memberIds: readonly string[], at: Date): Promise<void>;
  pendingCount(announcementId: string): Promise<number>;
  /** COM-04 /me: the announcements (sending or sent) the members are recipients of, newest first. */
  pageForMembers(memberIds: readonly string[], request: PageRequest): Promise<Page<string>>;
  isRecipient(announcementId: string, memberIds: readonly string[]): Promise<boolean>;
}

/**
 * What one announcement transaction may touch: its own tables, and of the delivery tables only what the fan-out writes (the
 * notification, message, message event and in-app item of each recipient) and reads (preferences, consent, the property's
 * channels, the in-app template revision).
 */
export interface CommunicationsAnnouncementTx {
  readonly announcements: AnnouncementRepository;
  readonly announcementAttachments: AnnouncementAttachmentRepository;
  readonly announcementRecipients: AnnouncementRecipientRepository;
  readonly notifications: Pick<NotificationRepository, 'insert'>;
  readonly messages: Pick<MessageRepository, 'insert' | 'appendEvent'>;
  readonly inApp: Pick<InAppItemRepository, 'insert'>;
  readonly templates: Pick<NotificationTemplateRepository, 'listVisible'>;
  readonly revisionTexts: Pick<TemplateRevisionReader, 'currentOf'>;
  readonly preferences: Pick<NotificationPreferenceRepository, 'entriesOf'>;
  readonly consent: Pick<ChannelConsentRepository, 'consented'>;
  readonly channelSettings: Pick<PropertyChannelSettingRepository, 'get'>;
  readonly inbox: CommunicationsInbox;
  readonly outbox: EventOutbox;
  readonly audit: AuditRecorder;
  readonly idempotency: IdempotencyLedger;
}

export interface CommunicationsAnnouncementUnitOfWork {
  run<T>(scope: CommunicationsScope, fn: (tx: CommunicationsAnnouncementTx) => Promise<T>): Promise<T>;
}

/** `communications.announcement.send-requested.v1`: the fan-out trigger. Ids only. */
export interface AnnouncementSendRequestedPayload extends Record<string, unknown> {
  readonly announcementId: string;
}

// ---------------- Published interfaces of other contexts, declared structurally (ADR-0018 m9) ----------------

/** Property-registry's `getUnitFacts(tenant, property, null)`: every unit of the property with its type and ancestry. */
export interface AudienceUnitQuery {
  getUnitFacts(
    tenantId: string,
    propertyId: string,
    unitIds: null,
  ): Promise<readonly { readonly id: string; readonly unitTypeId: string; readonly ancestry: readonly string[] }[]>;
}

export type ResidencyAudienceFilter =
  | { readonly kind: 'property' }
  | { readonly kind: 'units'; readonly unitIds: readonly string[] }
  | { readonly kind: 'occupancy_types'; readonly occupancyTypes: readonly AudienceOccupancyType[] };

export interface AudiencePage {
  readonly items: readonly string[];
  readonly next: string | null;
}

/** Residency's `ResidencyAudienceQueries`: member ids only, keyset-paged; archived members never. */
export interface AudienceMemberQuery {
  audienceMemberIds(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly asOf: Date;
    readonly filter: ResidencyAudienceFilter;
    readonly after: string | null;
    readonly limit: number;
  }): Promise<AudiencePage>;
  /** Of these ids, the members of this property that are not archived (another property's member is absent). */
  activeMemberIds(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly memberIds: readonly string[];
  }): Promise<readonly string[]>;
}

/** Receivables' `DefaulterAudienceQuery`: the bill-to members of invoices at least N days overdue on `today` (ids only). */
export interface AudienceDefaulterQuery {
  defaulterMemberIds(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly today: string;
    readonly minDaysOverdue: number;
    readonly after: string | null;
    readonly limit: number;
  }): Promise<AudiencePage>;
}

export interface AudienceDirectory {
  readonly units: AudienceUnitQuery;
  readonly members: AudienceMemberQuery;
  readonly defaulters: AudienceDefaulterQuery;
}

/**
 * API-07: the signed links of the attachments (presigned POST upload, short-lived download), the stored object's type and size,
 * and its leading bytes (the magic-byte check at confirm). Keys are UUIDs only.
 */
export interface AnnouncementAttachmentStorage {
  presignUpload(input: {
    readonly key: string;
    readonly contentType: string;
    readonly maxBytes: number;
    readonly expiresInSeconds: number;
  }): Promise<{ readonly url: string; readonly fields: Record<string, string>; readonly expiresAt: string }>;
  inspectObject(key: string): Promise<{ readonly contentType: string; readonly sizeBytes: number } | null>;
  readPrefix(key: string, bytes: number): Promise<Uint8Array | null>;
  presignDownload(key: string, expiresInSeconds: number): Promise<string>;
}

/** What audience resolution and the policy preview need. */
export interface AudienceDeps {
  readonly audience: AudienceDirectory;
}

export interface AnnouncementServiceDeps extends AudienceDeps {
  readonly uow: CommunicationsAnnouncementUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: PropertyMessagingFactsQuery;
  readonly modules: CommunicationsModuleGate;
  readonly plans: PlanFactsQuery;
  /** Residency's `getMembers` (contacts for the preview; never stored or answered). */
  readonly directory: MemberDirectoryQuery;
  /** OQ-336: the tenant's month at or above 100% of its plan. */
  readonly quota: NotificationQuotaQuery;
  readonly storage: AnnouncementAttachmentStorage;
  /** COM-04 /me: the caller's member in the active property. */
  readonly memberOfUser: {
    memberIdForUser(input: { tenantId: string; propertyId: string; userId: string }): Promise<string | null>;
  };
}

export interface AnnouncementFanOutDeps extends AudienceDeps {
  readonly uow: CommunicationsAnnouncementUnitOfWork;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: PropertyMessagingFactsQuery;
  readonly plans: PlanFactsQuery;
  readonly directory: MemberDirectoryQuery;
  readonly backfill: PreferenceBackfillGate;
  readonly monitor: CommunicationsMonitor;
  /** Recipients written, and notified, per transaction (default ANNOUNCEMENT_CHUNK_SIZE). */
  readonly chunkSize?: number;
}

export interface AnnouncementSchedulerDeps {
  readonly uow: CommunicationsAnnouncementUnitOfWork;
  readonly clock: Clock;
  readonly properties: TenantPropertiesQuery;
  readonly modules: CommunicationsModuleGate;
  readonly monitor: CommunicationsMonitor;
}
