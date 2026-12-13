import type {
  AccessDenialLog,
  AuditRecorder,
  IdempotencyClaim,
  IdempotencyLedger,
} from '@propsquare/application-kernel';
import type {
  ChannelKind,
  NotificationTemplate,
  WhatsAppApprovalStatus,
  WhatsAppMapping,
} from '@propsquare/domain-communications';
import type { Clock, DomainError, IdGenerator, Result } from '@propsquare/shared-kernel';

export type R<T> = Promise<Result<T, DomainError>>;

/** Database context of one communications unit of work (mirrors platform RequestDbContext, ADR-0004, ADR-0012). */
export interface CommunicationsScope {
  readonly tenantId: string | null;
  readonly propertyId?: string | null;
  readonly userId?: string | null;
  /** `platform`: a verified platform admin managing the platform rows (defaults, WhatsApp mappings). */
  readonly scope?: 'tenant' | 'platform';
}

/** A stored template row (migration 0115); `deletedAt` set means a reset override, never shown. */
export interface StoredTemplate extends NotificationTemplate {
  readonly updatedAt: Date;
  readonly deletedAt?: Date | null;
}

/** A stored WhatsApp mapping (migration 0115). `tenantId` is null for every platform mapping (a sender per tenant is R3). */
export interface StoredWhatsAppMapping extends WhatsAppMapping {
  readonly tenantId: string | null;
  readonly provider: 'touchbaze';
  readonly statusSyncedAt: Date | null;
  readonly updatedAt: Date;
}

export interface TemplateContentRow {
  readonly subject: string | null;
  readonly body: string | null;
  readonly whatsappTemplateId: string | null;
}

/**
 * Templates visible in the transaction's scope (RLS, ADR-0004): the platform defaults and the overrides of the tenant, narrowed to
 * the property when one is in context. Reset overrides (soft deleted) are never answered.
 */
export interface NotificationTemplateRepository {
  listVisible(filter?: { readonly templateKey?: string; readonly channel?: ChannelKind }): Promise<StoredTemplate[]>;
  get(id: string, opts?: { readonly forUpdate?: boolean }): Promise<StoredTemplate | null>;
  /** The live override of the property in context for a key, channel and language. */
  findOverride(
    templateKey: string,
    channel: ChannelKind,
    language: string,
    opts?: { readonly forUpdate?: boolean },
  ): Promise<StoredTemplate | null>;
  /** False when a live row of that scope, key, channel and language exists (the unique key of 0115). */
  insertOverride(row: NotificationTemplate): Promise<boolean>;
  /** The updated row, or null when the version no longer matches. */
  update(id: string, content: TemplateContentRow, expectedVersion: number): Promise<StoredTemplate | null>;
  /** Soft delete (BR-ACC-04); false when the version no longer matches. */
  softDelete(id: string, expectedVersion: number, at: Date): Promise<boolean>;
}

export interface WhatsAppMappingRepository {
  list(): Promise<StoredWhatsAppMapping[]>;
  getMany(ids: readonly string[]): Promise<StoredWhatsAppMapping[]>;
  /** Platform scope only; false when the version no longer matches. */
  setStatus(id: string, status: WhatsAppApprovalStatus, syncedAt: Date, expectedVersion: number): Promise<boolean>;
}

/**
 * OQ-349 (owner ruling R7): one append-only revision per template change, written in the same transaction as the change. A
 * message (slice 3) names the revision it was rendered from, so an in-app item renders on read from the text it was sent with.
 */
export type TemplateRevisionChange = 'loaded' | 'created' | 'edited' | 'reset';

export interface TemplateRevision {
  readonly id: string;
  readonly templateId: string;
  /** The template's version after the change. */
  readonly templateVersion: number;
  readonly tenantId: string | null;
  readonly propertyId: string | null;
  readonly templateKey: string;
  readonly channel: ChannelKind;
  readonly language: string;
  readonly subject: string | null;
  readonly body: string | null;
  readonly whatsappTemplateId: string | null;
  readonly change: TemplateRevisionChange;
}

export interface NotificationTemplateRevisionRepository {
  append(revision: TemplateRevision): Promise<void>;
}

/**
 * ADR-0007 ledger of the transaction, with `release` (OQ-352, owner ruling R10): a test send claims its key in a transaction of
 * its own that commits before the provider call; a racer then sees the claim and is 409 IDEMPOTENCY_IN_PROGRESS. A refusal or a
 * provider failure releases the claim (only a claim with no answer yet), so the key stays free for the retry; a claim left by a
 * crash is taken over after the adapter's lease.
 */
export interface CommunicationsClaimLedger extends IdempotencyLedger {
  release(claim: IdempotencyClaim): Promise<void>;
}

export interface CommunicationsTx {
  readonly templates: NotificationTemplateRepository;
  readonly revisions: NotificationTemplateRevisionRepository;
  readonly whatsapp: WhatsAppMappingRepository;
  readonly audit: AuditRecorder;
  readonly idempotency: CommunicationsClaimLedger;
}

export interface CommunicationsUnitOfWork {
  run<T>(scope: CommunicationsScope, fn: (tx: CommunicationsTx) => Promise<T>): Promise<T>;
}

// ---------------- Published interfaces of other contexts, declared structurally (ADR-0018, architect m9) ----------------

/** Tenancy's `getPropertyMessagingFacts` as Communications needs it (COM-08, ORG-07). */
export interface PropertyMessagingFacts {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly timezone: string;
  readonly notificationTypes: readonly string[];
  readonly terminology?: Readonly<Record<string, string>>;
}

export interface PropertyMessagingFactsQuery {
  facts(tenantId: string, propertyIds: readonly string[]): Promise<readonly PropertyMessagingFacts[]>;
}

/** ORG-04: whether the property's `communications` module is enabled (tenancy's published query). */
export interface CommunicationsModuleGate {
  isEnabled(tenantId: string, propertyId: string): Promise<boolean>;
}

/** Identity's `UserContactQueries`: verified contacts only, resolved at send time and never stored. */
export interface UserContactQuery {
  contacts(
    tenantId: string,
    userIds: readonly string[],
  ): Promise<ReadonlyMap<string, { readonly email: string | null; readonly mobile: string | null }>>;
}

/**
 * OQ-330: whether a user has a recorded WhatsApp consent. R14 m4: with a property, the consent the user gave as their member
 * there counts too (a staff user who is also a resident consents through the member matrix).
 */
export interface WhatsAppConsentQuery {
  hasConsent(tenantId: string, userId: string, propertyId?: string | null): Promise<boolean>;
  /** R25 m1: the users (of those given) with a recorded consent, in one consent read (intake decides an audience at once). */
  consentedUsers(tenantId: string, userIds: readonly string[], propertyId: string | null): Promise<ReadonlySet<string>>;
}

// ---------------- Channel ports (COM-01, ADR-0018): callers never name a provider ----------------

/**
 * The outcome of one provider call. `transient`: retryable (timeout, 5xx, rate limit); `permanent`: rejected for good (invalid
 * address, unapproved template); `not_configured`: no adapter is bound here (BR-COM-04 classes, OQ-335).
 */
export type ChannelSendResult =
  /**
   * R25 M3: a 2xx is an accepted send. `providerMessageId` is null when the answer carried no usable id (recorded sent, alerted
   * `provider_response_unparsed`, never retried).
   */
  | { readonly ok: true; readonly providerMessageId: string | null }
  | { readonly ok: false; readonly failure: 'transient' | 'permanent' | 'not_configured'; readonly code: string };

export interface EmailMessage {
  /** Our reference, echoed by the provider (ADR-0018 matching). */
  readonly clientReference: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  /**
   * R25 M2 (ADR-0018): the latest instant this call may still wait for the provider limiter (the lease minus the provider
   * timeout). Past it the limiter answers `transient('limiter_timeout')` without calling the provider.
   */
  readonly deadline?: Date | undefined;
  /**
   * I7 slice 5 (OQ-322, additive): files sent with the email (the receipt PDF). Named without any document number (ADR-0008);
   * the bytes are read at send time and never stored by Communications.
   */
  readonly attachments?: readonly EmailAttachment[] | undefined;
}

export interface EmailAttachment {
  readonly fileName: string;
  readonly contentType: 'application/pdf';
  readonly content: Uint8Array;
}

export interface WhatsAppMessage {
  readonly clientReference: string;
  readonly to: string;
  readonly providerTemplateName: string;
  readonly language: string;
  readonly variables: readonly string[];
  /** R25 M2: see EmailMessage.deadline. */
  readonly deadline?: Date | undefined;
}

/** Adapters (SES, SMTP) arrive in slice 3; the fake is used in every automated test and locally. */
export interface EmailChannel {
  send(message: EmailMessage): Promise<ChannelSendResult>;
}

/** COM-15: Touchbaze Engage in slice 3; the fake is used in every automated test and locally. */
export interface WhatsAppChannel {
  send(message: WhatsAppMessage): Promise<ChannelSendResult>;
}

/** COM-15: the provider's templates and their approval status (the sync source; the fake in tests and locally). */
export interface WhatsAppTemplateDirectory {
  list(): Promise<
    | {
        readonly ok: true;
        readonly templates: readonly {
          readonly name: string;
          readonly language: string;
          readonly status: WhatsAppApprovalStatus;
        }[];
      }
    | { readonly ok: false }
  >;
}

/** NFR-07: a fixed-window counter (the shared limiter of the composition root). */
export interface SendLimiter {
  hit(key: string, limit: number, windowSeconds: number): Promise<{ readonly allowed: boolean }>;
}

export interface CommunicationsDeps {
  readonly uow: CommunicationsUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly properties: PropertyMessagingFactsQuery;
  readonly modules: CommunicationsModuleGate;
  readonly contacts: UserContactQuery;
  readonly consent: WhatsAppConsentQuery;
  readonly email: EmailChannel;
  readonly whatsapp: WhatsAppChannel;
  readonly whatsappDirectory: WhatsAppTemplateDirectory;
  readonly limiter: SendLimiter;
}
