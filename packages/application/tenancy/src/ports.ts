import type {
  AccessDenialLog,
  AuditRecorder,
  DbScope,
  EventOutbox,
  Page,
  PageRequest,
} from '@propsquare/application-kernel';
import type {
  FeatureFlagKey,
  Plan,
  Property,
  PropertyStatus,
  PropertyTemplate,
  Tenant,
  TemplateCode,
} from '@propsquare/domain-tenancy';
import type { Clock, DomainError, IdGenerator, Result } from '@propsquare/shared-kernel';

export interface TenantSummary {
  readonly id: string;
  readonly legalName: string;
  readonly planId: string;
  readonly status: string;
  readonly country: string;
  readonly createdAt: string;
}

export interface TenantRepository {
  get(id: string): Promise<Tenant | null>;
  /** Row lock for serialising plan-limit checks (ORG-06 under concurrency). */
  lock(id: string): Promise<Tenant | null>;
  insert(t: Tenant): Promise<void>;
  /** Optimistic update; false when `expectedVersion` is stale. */
  update(t: Tenant, expectedVersion: number): Promise<boolean>;
  /** Platform scope only (ADR-0012). */
  list(page: PageRequest): Promise<Page<TenantSummary>>;
  summary(id: string): Promise<TenantSummary | null>;
}

export interface PropertyFilter {
  /** null = all properties of the tenant (tenant-wide grant). */
  readonly ids: readonly string[] | null;
  readonly status?: PropertyStatus;
}

export interface PropertyRepository {
  get(id: string): Promise<Property | null>;
  list(filter: PropertyFilter, page: PageRequest): Promise<Page<Property>>;
  insert(p: Property): Promise<void>;
  update(p: Property, expectedVersion: number): Promise<boolean>;
  /** Active (non-archived) properties of the tenant in context. */
  countActive(): Promise<number>;
  /** Platform scope: counts per tenant for usage. */
  countActiveForTenant(tenantId: string): Promise<number>;
}

export interface CatalogRepository {
  plans(): Promise<Plan[]>;
  plan(id: string): Promise<Plan | null>;
  planByCode(code: string): Promise<Plan | null>;
  /** Latest version of each template. */
  templates(): Promise<PropertyTemplate[]>;
  latestTemplate(code: TemplateCode): Promise<PropertyTemplate | null>;
}

export interface FeatureFlagRepository {
  platformDefaults(): Promise<Partial<Record<FeatureFlagKey, boolean>>>;
  tenantOverrides(tenantId: string): Promise<Partial<Record<FeatureFlagKey, boolean>>>;
  /** tenantId null = platform default. enabled null = remove the override. */
  set(key: FeatureFlagKey, tenantId: string | null, enabled: boolean | null): Promise<void>;
}

/** Everything one tenancy transaction can touch. */
export interface TenancyTx {
  readonly tenants: TenantRepository;
  readonly properties: PropertyRepository;
  readonly catalog: CatalogRepository;
  readonly flags: FeatureFlagRepository;
  readonly audit: AuditRecorder;
  readonly outbox: EventOutbox;
}

export interface TenancyUnitOfWork {
  run<T>(scope: DbScope, fn: (tx: TenancyTx) => Promise<T>): Promise<T>;
}

// ---- Ports to other contexts (bound in the composition root, ADR-0012) ----

/** Identity: active staff users of a tenant (ORG-06 staffUsers usage). */
export interface StaffUserCounter {
  countActiveStaff(tenantId: string): Promise<number>;
}

/** Property registry / residency (I2): units and members for usage. Zero until those contexts exist. */
export interface PeopleAndUnitsCounter {
  countUnits(tenantId: string): Promise<number>;
  countMembers(tenantId: string): Promise<number>;
}

/** Identity: invite the first tenant admin during provisioning (ORG-01). */
export interface TenantAdminInviter {
  inviteFirstTenantAdmin(input: {
    tenantId: string;
    email: string | null;
    mobile: string | null;
    invitedByUserId: string;
    requestId: string;
  }): Promise<Result<{ invitationId: string }, DomainError>>;
}

/** Object storage: signed upload for branding (API-07). */
export interface UploadSigner {
  presignUpload(input: { key: string; contentType: string; maxBytes: number; expiresInSeconds: number }): Promise<{
    url: string;
    fields: Record<string, string>;
    expiresAt: string;
  }>;
  /** Short-lived signed download URL (API-07). */
  presignDownload(key: string, expiresInSeconds: number): Promise<string>;
}

export interface TenancyDeps {
  readonly uow: TenancyUnitOfWork;
  readonly denials: AccessDenialLog;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly staffCounter: StaffUserCounter;
  readonly peopleCounter: PeopleAndUnitsCounter;
  readonly inviter: TenantAdminInviter;
  readonly uploads: UploadSigner;
}
