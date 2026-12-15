import type {
  AccessDenialLog,
  AuditRecorder,
  DbScope,
  EventOutbox,
  Page,
  PageRequest,
} from '@propsquare/application-kernel';
import type {
  Identifier,
  Invitation,
  InvitationStatus,
  OtpChallenge,
  OtpPurpose,
  RefreshTokenRecord,
  RevokeReason,
  RoleAssignment,
  Session,
  User,
} from '@propsquare/domain-identity';
import type { Clock, IdGenerator, TenantRole } from '@propsquare/shared-kernel';

export interface UserRepository {
  get(id: string): Promise<User | null>;
  getMany(ids: readonly string[]): Promise<User[]>;
  findByIdentifier(id: Identifier): Promise<User | null>;
  /** Row lock (M5): lockout counters are read-modify-write under FOR UPDATE. */
  lockByIdentifier(id: Identifier): Promise<User | null>;
  insert(u: User): Promise<void>;
  update(u: User, expectedVersion: number): Promise<boolean>;
}

export interface PlatformAdminRepository {
  isPlatformAdmin(userId: string): Promise<boolean>;
  add(userId: string): Promise<void>;
}

export interface OtpRepository {
  countSince(identifierHash: string, since: Date): Promise<number>;
  insert(ch: OtpChallenge): Promise<void>;
  get(id: string): Promise<OtpChallenge | null>;
  /** Row lock: concurrent attempts on one challenge are serialised (BR-ACC-03 attempt counting). */
  lock(id: string): Promise<OtpChallenge | null>;
  update(ch: OtpChallenge): Promise<void>;
}

export interface Device {
  readonly id: string;
  readonly userId: string;
  readonly platform: string;
  readonly appVersion: string | null;
  readonly name: string | null;
  readonly createdAt: Date;
  readonly lastSeenAt: Date;
  readonly revokedAt: Date | null;
}

export interface SessionRepository {
  insert(s: Session): Promise<void>;
  get(id: string): Promise<Session | null>;
  lock(id: string): Promise<Session | null>;
  update(s: Session): Promise<void>;
  listActiveForUser(userId: string, now: Date): Promise<Session[]>;
  /** Revoke matching active sessions; returns how many. */
  revokeForUser(
    userId: string,
    reason: RevokeReason,
    opts?: { exceptSessionId?: string; tenantId?: string; deviceId?: string },
  ): Promise<number>;
  insertRefreshToken(r: RefreshTokenRecord): Promise<void>;
  /** Row lock on the token so two concurrent refreshes cannot both rotate it. */
  lockRefreshToken(hash: string): Promise<RefreshTokenRecord | null>;
  markRotated(hash: string, at: Date): Promise<void>;
}

export interface DeviceRepository {
  insert(d: Device): Promise<void>;
  get(id: string): Promise<Device | null>;
  listForUser(userId: string): Promise<Device[]>;
  revoke(id: string, at: Date): Promise<void>;
  touch(id: string, at: Date, appVersion: string | null): Promise<void>;
}

export interface StaffListItem {
  readonly userId: string;
  readonly displayName: string | null;
  readonly email: string | null;
  readonly mobile: string | null;
  readonly assignments: readonly RoleAssignment[];
}

export interface RoleAssignmentRepository {
  /** All of a user's active grants across tenants (policy user_id = app.user_id). */
  listActiveForUser(userId: string): Promise<RoleAssignment[]>;
  listActiveForUserInTenant(userId: string, tenantId: string): Promise<RoleAssignment[]>;
  insert(a: RoleAssignment): Promise<void>;
  revokeForUserInTenant(userId: string, tenantId: string, by: string): Promise<RoleAssignment[]>;
  /** Users with at least one active staff role in the tenant in context. */
  countActiveStaffUsers(): Promise<number>;
  listUsersInTenant(
    filter: { readonly staffOnly: boolean; readonly propertyIds: readonly string[] | null },
    page: PageRequest,
  ): Promise<Page<{ userId: string; assignments: RoleAssignment[] }>>;
  /**
   * I5 slice 6 fix (m1): of the given users, those holding a role assignment (active or not) in the tenant in context; one
   * query under that tenant's RLS.
   */
  userIdsAssignedInTenant(userIds: readonly string[]): Promise<Set<string>>;
  /** Serialise staff-limit checks per tenant (ORG-06 under concurrency). */
  lockTenantStaff(tenantId: string): Promise<void>;
}

export interface InvitationRepository {
  /** M6: `sourceEventId` is the residency request this invitation answers (unique when set). */
  insert(inv: Invitation, tokenHash: string, sourceEventId?: string, memberMobile?: string | null): Promise<void>;
  /** OQ-398 (R36): the member mobile kept with an email invitation (attached to the accepting user); null otherwise. */
  memberMobileOf(id: string): Promise<string | null>;
  /** R39 (data minimisation): forgets the kept member mobile once the invitation is accepted or revoked. */
  clearMemberMobile(id: string): Promise<void>;
  /** M6: the invitation created for a request event, with its send marker (null until delivered). */
  findBySourceEvent(eventId: string): Promise<{ invitation: Invitation; sentAt: Date | null } | null>;
  /** M6: records the delivery; a retry sends only invitations without this marker. */
  markSent(id: string, at: Date): Promise<void>;
  /** R34: nothing was sent; staff share it in person (never `sent`). */
  markAwaitingInPerson(id: string, at: Date): Promise<void>;
  /** R34: the delivery state of an invitation (null: sent, or not recorded). */
  deliveryOf(id: string): Promise<'awaiting_in_person' | 'shared_in_person' | null>;
  /** OQ-396 (I7 slice 9): the recorded delivery states of these invitations in one read (absent: sent, or not recorded). */
  deliveriesOf(ids: readonly string[]): Promise<ReadonlyMap<string, 'awaiting_in_person' | 'shared_in_person'>>;
  /** R34: a fresh token replaces the invitation's token (the previous one stops resolving); the delivery becomes shared. */
  replaceToken(invitationId: string, tokenHash: string, at: Date): Promise<boolean>;
  get(id: string): Promise<Invitation | null>;
  /** Global hash lookup → tenant (ADR-0004 narrow lookup for an unauthenticated entry point). */
  resolveToken(tokenHash: string): Promise<{ invitationId: string; tenantId: string } | null>;
  /** Optimistic: false when the stored version is not `expectedVersion` (M7). */
  update(inv: Invitation, expectedVersion: number): Promise<boolean>;
  list(filter: { readonly status?: InvitationStatus }, page: PageRequest): Promise<Page<Invitation>>;
  countPendingStaff(now: Date): Promise<number>;
  findPending(target: Identifier, role: TenantRole, now: Date): Promise<Invitation | null>;
}

export interface IdentityTx {
  readonly users: UserRepository;
  readonly platformAdmins: PlatformAdminRepository;
  readonly otps: OtpRepository;
  readonly sessions: SessionRepository;
  readonly devices: DeviceRepository;
  readonly assignments: RoleAssignmentRepository;
  readonly invitations: InvitationRepository;
  /** R68: invitation issuances counted against the hourly limits. */
  readonly issuances: InvitationIssuanceRepository;
  /** Inbox of identity's consumers (ADR-0006): one row per (consumer, event). */
  readonly inbox: IdentityInboxRepository;
  readonly audit: AuditRecorder;
  readonly outbox: EventOutbox;
}

export interface IdentityInboxRepository {
  seen(consumer: string, eventId: string): Promise<boolean>;
  record(consumer: string, eventId: string, tenantId: string): Promise<void>;
}

export interface IdentityUnitOfWork {
  run<T>(scope: DbScope, fn: (tx: IdentityTx) => Promise<T>): Promise<T>;
}

// ---- Security primitives (infrastructure adapters, ADR-0013) ----

export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(hash: string, password: string): Promise<boolean>;
}

export interface SecretHasher {
  /** Keyed HMAC-SHA-256 (server pepper), hex. Used for OTP codes and identifiers. */
  hmac(value: string): string;
  /** SHA-256 hex (refresh and invitation tokens: high-entropy, no pepper needed). */
  sha256(value: string): string;
  /** Constant-time equality of two hex digests. */
  equals(a: string, b: string): boolean;
}

export interface RandomSource {
  otpCode(digits: number): string;
  /** URL-safe random token with `bytes` of entropy. */
  token(bytes?: number): string;
}

export interface AccessTokenClaims {
  readonly sub: string;
  readonly sid: string;
  readonly tid: string | null;
  readonly pid: string | null;
  readonly scp: 'tenant' | 'platform';
}

export interface AccessTokenIssuer {
  issue(claims: AccessTokenClaims): Promise<{ token: string; expiresAt: Date }>;
  verify(token: string): Promise<AccessTokenClaims | null>;
}

export interface TotpService {
  newSecret(): string;
  otpauthUri(secret: string, label: string): string;
  verify(secret: string, code: string, now: Date): boolean;
  seal(secret: string): Uint8Array;
  open(sealed: Uint8Array): string;
}

/**
 * I7 slice 5 (OQ-331, OQ-343, additive): the issuance a secret belongs to. Its id is the source id of Communications'
 * SecretMessageCommand (unique per issuance: a resend is a new issuance).
 */
export interface OtpIssuance {
  readonly challengeId: string;
  readonly expiresAt: Date;
}

export interface OtpSender {
  send(to: Identifier, code: string, purpose: OtpPurpose, issuance?: OtpIssuance): Promise<void>;
}

export interface InvitationSender {
  send(input: {
    to: Identifier;
    token: string;
    tenantName: string;
    role: TenantRole;
    expiresAt: Date;
    /** I7 slice 5 (OQ-343, additive): the invitation's id (the issuance), its tenant and its one property, if one. */
    invitationId?: string;
    tenantId?: string;
    propertyId?: string | null;
  }): Promise<void | InvitationDelivery>;
}

/**
 * R34 (M5): how an invitation reached its invitee. `awaiting_in_person`: nothing was sent (a mobile without any channel before
 * Q-08 / LG-03); staff share it in person through the share action, which issues a fresh token. No answer means delivered.
 */
export interface InvitationDelivery {
  readonly delivery: 'awaiting_in_person';
}

/**
 * I7 slice 5 (OQ-331, OQ-343, ADR-0005 addendum A, ADR-0018 m9): identity's structural port of Communications' published
 * SecretMessageCommand, bound in the composition roots (no application imports another). Called after identity's commit, one hop.
 */
export interface SecretMessageSenderRequest {
  readonly tenantId: string | null;
  readonly propertyId: string | null;
  readonly sourceId: string;
  readonly purpose: 'otp' | 'invitation';
  readonly channel: 'email';
  readonly to: string;
  readonly secret: string;
  readonly expiresAt: string;
  readonly role?: string | null;
  /** R32 nit (additive): the tenant's name identity already read; Communications reads tenancy only without it. */
  readonly tenantName?: string | null;
}

export interface SecretMessageSender {
  send(
    request: SecretMessageSenderRequest,
  ): Promise<{ readonly status: 'sent' | 'duplicate'; readonly messageId: string | null }>;
}

// ---- Port to the tenancy context (bound to its public.ts in the composition root) ----

/** The tenant settings identity reads through Tenancy's published query (each with its stored value or its default). */
export interface TenantSettingsView {
  readonly invitationExpiryDays: number;
  readonly mfaRequiredForStaff: boolean;
  /** R68 (S-M1): invitation links one staff user may issue in an hour (default 20). */
  readonly invitationIssuesPerUserPerHour: number;
  /** R68 (S-M1): invitation links the tenant may issue in an hour (default 100). */
  readonly invitationIssuesPerTenantPerHour: number;
}

/**
 * R68 (I7 exit, S-M1): the record of invitation issuances, counted against the hourly limits under the tenant's RLS. Append-only.
 */
export interface InvitationIssuanceRepository {
  /** A transaction-scoped lock on the tenant's issuances: parallel issuing requests are admitted one after another. */
  lockTenant(): Promise<void>;
  /** Issuances (created or shared) since `since` by this user and in the tenant, and refusals in the tenant since then. */
  countSince(userId: string, since: Date): Promise<{ byUser: number; byTenant: number; refused: number }>;
  record(row: {
    readonly id: string;
    readonly invitationId: string | null;
    readonly issuedBy: string | null;
    readonly kind: 'created' | 'shared' | 'refused';
    readonly at: Date;
  }): Promise<void>;
}

export interface TenancyLookup {
  staffUserLimit(tenantId: string): Promise<number | null>;
  tenantSettings(tenantId: string): Promise<TenantSettingsView | null>;
  tenantName(tenantId: string): Promise<string | null>;
  /** Existing property ids of the tenant (filters requested ids). */
  existingPropertyIds(tenantId: string, ids: readonly string[]): Promise<string[]>;
  properties(
    tenantId: string,
    ids: readonly string[] | null,
  ): Promise<Array<{ id: string; name: string; status: string }>>;
  flagEnabled(tenantId: string, key: string): Promise<boolean>;
}

export interface IdentityDeps {
  readonly uow: IdentityUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly passwords: PasswordHasher;
  readonly hasher: SecretHasher;
  readonly random: RandomSource;
  readonly tokens: AccessTokenIssuer;
  readonly totp: TotpService;
  readonly otpSender: OtpSender;
  readonly invitationSender: InvitationSender;
  readonly tenancy: TenancyLookup;
  /**
   * Optional caller-owned hook (ADR-0005): links the member created from a consumer invitation once it
   * is accepted (IAM-04). Bound in the composition root; identity never imports residency. Failures are
   * tolerated: the acceptance stands and the link is retried by the consumer side.
   */
  readonly consumerLinker?: ConsumerLinker;
  /**
   * R32 M2: where the email OTP is sent after the commit, without the response waiting on the provider. Absent: a bounded
   * executor of 8 concurrent sends and 500 waiting, its errors counted on `monitor` when bound.
   */
  readonly background?: { submit(task: () => Promise<void>): void };
  /** R68 (NFR-13): the issuance metric and the limit alert (ids and codes only). Absent: neither is emitted. */
  readonly monitor?: {
    count(metric: string, attrs: Readonly<Record<string, string>>): void;
    alert(name: string, attrs: Readonly<Record<string, string>>): void;
  };
}

export interface ConsumerLinker {
  linkInvitedMember(input: {
    tenantId: string;
    invitationId: string;
    userId: string;
    requestId: string;
  }): Promise<unknown>;
}
