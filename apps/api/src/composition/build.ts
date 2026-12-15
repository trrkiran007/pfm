import { createHash } from 'node:crypto';
// Composition root: the ONLY place where ports are bound to adapters (CLAUDE.md §4).
import { AuditService } from '@propsquare/application-audit';
import {
  AnnouncementService,
  type AnnouncementAttachmentStorage,
  createAnnouncementTitleQuery,
  MyAnnouncementService,
  ChannelSettingsService,
  NotificationRuleService,
  DeliveryLogService,
  InAppCentreService,
  type NoticeDisplayQuery,
  PreferenceService,
  MessagingWebhookService,
  QUIET_HOURS_FLAG,
  RecordedWhatsAppConsent,
  TemplateService,
  UsageService,
  WhatsAppTemplateAdminService,
  type CommunicationsMonitor,
  type EmailChannel,
  SecretMessageService,
  type SnsSubscriptionConfirmer,
} from '@propsquare/application-communications';
import {
  CachingSnsCertificateSource,
  FakeEmailChannel,
  FakeWhatsAppChannel,
  FakeWhatsAppTemplateDirectory,
  HttpsSnsCertificateSource,
  messagingWebhookConfig,
  PgCallbackScopeResolver,
  PgCommunicationsOpsSettings,
  PinnedSnsSubscriptionConfirmer,
  ProviderWebhookReader,
  type SnsCertificateSource,
  NotConfiguredEmailChannel,
  NotConfiguredWhatsAppChannel,
  NotConfiguredWhatsAppTemplateDirectory,
  PgCommunicationsAnnouncementUnitOfWork,
  PgCommunicationsDeliveryUnitOfWork,
  PgCommunicationsReminderUnitOfWork,
  PgCommunicationsSettingsUnitOfWork,
  PgCommunicationsUnitOfWork,
  PLATFORM_WHATSAPP_MAPPINGS,
  HmacDestinationHasher,
  resolveDestinationHmacKey,
  messagingChannels,
  PgSecretMessageUnitOfWork,
} from '@propsquare/infrastructure-communications';
import {
  AccessService,
  AuthService,
  createIdentityQueries,
  createStaffNameQueries,
  createUserContactQueries,
  type IdentityDeps,
  type InvitationSender,
  type OtpSender,
  type RandomSource,
  SecretMessageInvitationSender,
  SecretMessageOtpSender,
  type TenancyLookup,
} from '@propsquare/application-identity';
import { createTenancyQueries, TenancyService, type UploadSigner } from '@propsquare/application-tenancy';
import { parseKek, PgAccessDenialLog, PgAuditReader } from '@propsquare/infrastructure-audit';
import {
  Argon2PasswordHasher,
  CryptoRandomSource,
  FakeInvitationSender,
  FakeOtpSender,
  HmacSecretHasher,
  JoseAccessTokenIssuer,
  PgIdentityUnitOfWork,
  RfcTotpService,
} from '@propsquare/infrastructure-identity';
import { PgTenancyUnitOfWork, S3UploadSigner } from '@propsquare/infrastructure-tenancy';
import {
  createPool,
  FakeUploadSigner,
  InMemoryRateLimiter,
  LoggingAlertSink,
  S3PostUploadSigner,
  SystemClock,
  UuidV7Generator,
  type Env,
  type Logger,
  type Pool,
  type PeekableRateLimiter,
} from '@propsquare/platform';
import type { Clock, LocalDate } from '@propsquare/shared-kernel';
import { createPublicKey, randomBytes, randomInt } from 'node:crypto';
import { createPropertyRegistryQueries, PropertyRegistryService } from '@propsquare/application-property-registry';
import {
  createResidencyAudienceQueries,
  createResidencyQueries,
  RegistrationService,
  ResidencyService,
  type PropertyDirectory,
  type ResidencyDeps,
} from '@propsquare/application-residency';
import { PgPropertyRegistryUnitOfWork } from '@propsquare/infrastructure-property-registry';
import { PgResidencyUnitOfWork } from '@propsquare/infrastructure-residency';
import {
  BlackoutImpactService,
  BookingLifecycleService,
  BookingDepositService,
  BookingPaymentService,
  BookingService,
  type BookingCheckout as BookingCheckoutPort,
  CatalogueService,
  SlotService,
  type AmenityPhotoStorage,
  type BookingCharges,
  type BookingCredit,
  type BookingStanding,
  type Deadline,
  type BookingsDeps,
  createBookingNoticeDisplayQueries,
} from '@propsquare/application-bookings';
import { PgBookingsUnitOfWork, Sha256TermsDigest } from '@propsquare/infrastructure-bookings';
// I6 slice 1 (OQ-208, ADR-0005): Bookings reaches Receivables' booking charge only through receivables' public.ts.
import {
  AccountStandingQuery,
  AdvanceCreditQuery,
  BookingChargeQuery,
  BookingCheckout,
  BookingStaffPayments,
} from '@propsquare/application-receivables/public';
import {
  areaHundredths,
  AccountService,
  CreditService,
  LotService,
  CatalogueService as ReceivablesCatalogueService,
  OpeningService,
  BillingSettingsService,
  GatewayCredentialService,
  ParkingBillingService,
  PaymentSettingsService,
  CollectingEntityService,
  InvoiceService,
  NumberSeriesService,
  InvoiceRunService,
  InvoiceDocumentLinks,
  DocumentTemplateService,
  ReceiptDocumentLinks,
  ReceiptVerificationService,
  DailyCollectionsService,
  ConsumerDocumentService,
  PaymentService as OfflinePaymentService,
  OnlinePaymentService,
  ConvenienceFeeService,
  SettlementImportService,
  SettlementLagService,
  ReceiptReprintService,
  type GatewayMonitor,
  type PaymentGateway,
  UnitInvoiceQuery,
  StatementExportService,
  StatementService,
  DEFAULT_SIGNED_LINK_SECONDS,
  type ReceivablesDeps,
  type ReceivablesObjectStore,
  createNoticeDisplayQueries,
  createAnnouncementAudienceQueries,
} from '@propsquare/application-receivables';
import {
  deriveFingerprintKey,
  keyedRequestFingerprint,
  PgReceivablesUnitOfWork,
  ReceivablesBankVault,
  ReceivablesGatewayVault,
  ReceiptTokenVault,
  PgReceiptVerificationLookup,
  FakeReceivablesObjectStore,
  S3ReceivablesObjectStore,
  parseReceivablesKek,
  createPaymentGateway,
  FakePaymentGateway,
  LoggingGatewayMonitor,
  paymentGatewayChoice,
  objectStoreSettlementFiles,
  RazorpaySettlementReportParser,
} from '@propsquare/infrastructure-receivables';
import type { FakeCheckoutPort } from '../http/fake-checkout';
import { bindsFakeCheckout } from './fake-checkout-binding';
import type { AppServices } from './tokens';

// Development/test-only fallbacks. Staging and production MUST provide real secrets from the vault.
const DEV_KEK = Buffer.alloc(32, 7).toString('base64');
const DEV_MFA_KEY = Buffer.alloc(32, 9).toString('base64');
const DEV_PEPPER = 'dev-only-pepper-not-a-secret';
const DEV_RECEIVABLES_KEK = Buffer.alloc(32, 11).toString('base64');

export interface BuildOptions {
  readonly env: Env;
  readonly logger?: Logger;
  readonly clock?: Clock;
  /** Tests inject fakes to read delivered codes and invitation tokens. */
  readonly otpSender?: OtpSender;
  readonly invitationSender?: InvitationSender;
  readonly uploads?: UploadSigner & AmenityPhotoStorage;
  /** I4 slice 7 (BIL-07, BIL-13): the object store of rendered documents; tests inject it, production binds S3 (API-07). */
  readonly receivablesObjects?: ReceivablesObjectStore;
  readonly pool?: Pool;
  /** Shared fixed-window limiter (Redis in production). Residency's join-miss limit uses it (m4). */
  readonly rateLimiter?: PeekableRateLimiter;
  /**
   * I5 slice 4 (OQ-101; fix m14): tests may inject the gateway; otherwise PAYMENT_GATEWAY chooses it (the fake by default in
   * development and test; razorpay elsewhere, fake refused there).
   */
  readonly paymentGateway?: PaymentGateway;
  /** I5 slice 4 (NFR-13): tests may inject a recording monitor. */
  readonly gatewayMonitor?: GatewayMonitor;
  /** I7 slice 4 (ADR-0018): tests inject a synthetic SNS certificate source; otherwise HTTPS on the pinned host, cached by URL. */
  readonly snsCertificates?: SnsCertificateSource;
  /** I7 slice 4 (ADR-0018): tests inject a recording confirmer; otherwise HTTPS on the pinned host only. */
  readonly snsSubscriptions?: SnsSubscriptionConfirmer;
  /** I7 slice 4 (NFR-13): tests may inject a recording communications monitor. */
  readonly communicationsMonitor?: CommunicationsMonitor;
  /** I7 slice 5 (OQ-331): tests may inject synthetic OTP codes and tokens (a CSPRNG otherwise). */
  readonly identityRandom?: RandomSource;
}

export interface Built {
  readonly services: AppServices;
  readonly pool: Pool;
  /** I5 slice 4 (OQ-101): the bound payment gateway (the fake in local and test runs). */
  readonly paymentGateway: PaymentGateway;
  /** I5 slice 9 (PAY-11, RCT-07): the receivables object store (the in-memory fake in local runs without an endpoint). */
  readonly receivablesObjects: ReceivablesObjectStore;
  /**
   * I5 slice 8 (OQ-101, E2E-03): the fake gateway's local checkout step; bound only when the fake gateway is bound in development
   * or test, absent otherwise (so it can never be served where real payments are taken).
   */
  readonly fakeCheckout?: FakeCheckoutPort;
  readonly otpSender: OtpSender;
  readonly invitationSender: InvitationSender;
  /**
   * I7 slice 1 (COM-05, COM-15, ADR-0018): the fake email and WhatsApp channels and the fake template directory, bound in
   * development and test only (tests read what would have been sent); absent elsewhere, where the not-configured adapters fail
   * closed until the provider adapters of slice 3.
   */
  readonly messaging?: {
    readonly email: FakeEmailChannel;
    readonly whatsapp: FakeWhatsAppChannel;
    readonly whatsappDirectory: FakeWhatsAppTemplateDirectory;
  };
}

const isLocal = (env: Env) => env.NODE_ENV === 'development' || env.NODE_ENV === 'test';

function secret(env: Env, name: string, value: string | undefined, devValue: string): string {
  if (value) return value;
  if (isLocal(env)) return devValue;
  throw new Error(`${name} must be configured outside development/test`);
}

export async function buildServices(opts: BuildOptions): Promise<Built> {
  const { env } = opts;
  const pool =
    opts.pool ??
    createPool({
      connectionString: env.DATABASE_URL,
      max: env.DATABASE_POOL_MAX,
      connectionTimeoutMs: env.DATABASE_POOL_CONNECTION_TIMEOUT_MS,
      applicationName: 'propsquare-api',
    });
  const ids = new UuidV7Generator();
  const clock = opts.clock ?? new SystemClock();
  const kek = parseKek(secret(env, 'AUDIT_KEK', env.AUDIT_KEK, DEV_KEK));
  const auditDeps = { kek, ids, clock };

  const tenancyUow = new PgTenancyUnitOfWork({ pool, ...auditDeps });
  const identityUow = new PgIdentityUnitOfWork({ pool, ...auditDeps });
  const denials = new PgAccessDenialLog(pool, auditDeps);
  const tenancyQueries = createTenancyQueries(tenancyUow);

  const tokens = env.AUTH_JWT_PRIVATE_KEY
    ? await JoseAccessTokenIssuer.fromPem(
        env.AUTH_JWT_PRIVATE_KEY,
        createPublicKey(env.AUTH_JWT_PRIVATE_KEY).export({ type: 'spki', format: 'pem' }).toString(),
        env.AUTH_JWT_KEY_ID,
        () => clock.now(),
      )
    : isLocal(env)
      ? await JoseAccessTokenIssuer.ephemeral(() => clock.now())
      : (() => {
          throw new Error('AUTH_JWT_PRIVATE_KEY must be configured outside development/test');
        })();

  // I7 slice 1 (COM-05, COM-08, COM-15, ADR-0018): templates. The channels are the fakes in development and test, and fail
  // closed elsewhere until the provider adapters (slice 3). WhatsApp consent (OQ-330) is the recorded consent (slice 2).
  const messaging = isLocal(env)
    ? {
        email: new FakeEmailChannel(),
        whatsapp: new FakeWhatsAppChannel(),
        whatsappDirectory: new FakeWhatsAppTemplateDirectory(
          PLATFORM_WHATSAPP_MAPPINGS.map((m) => ({
            name: m.providerTemplateName,
            language: m.language,
            status: m.approvalStatus,
          })),
        ),
      }
    : undefined;

  // I7 slice 5 (OQ-331, OQ-343, ADR-0005 addendum A, ADR-0018 "Secrets"): identity's email OTP and email invitation go through
  // Communications' SecretMessageCommand after identity's commit (one hop). Its email channel is the configured provider when
  // MESSAGING_EMAIL_PROVIDER names one (ses or smtp), the fake in development and test, and fails closed otherwise
  // (channel_not_configured: counted, never sent). The destination HMAC key is derived from the OTP pepper under its own label, so no
  // stored value can be compared with an OTP hash. A mobile OTP stays on the SMS fake until LG-03; a mobile invitation is never
  // sent by WhatsApp (Q-08): staff share it in person.
  const otpPepper = secret(env, 'AUTH_OTP_PEPPER', env.AUTH_OTP_PEPPER, DEV_PEPPER);
  // The provider adapter is built at the first send, so the API's start-up checks stay those of the webhook settings (R29 m5,
  // OQ-333); a provider named without its sending settings fails closed per send (channel_not_configured, counted; development and test only, OQ-389), never at random.
  let providerEmail: EmailChannel | null = null;
  const buildProviderEmail = (): EmailChannel =>
    messagingChannels({
      nodeEnv: env.NODE_ENV,
      emailProvider: env.MESSAGING_EMAIL_PROVIDER,
      whatsappProvider: 'none',
      concurrency: env.MESSAGING_PROVIDER_CONCURRENCY,
      ses: {
        region: env.SES_REGION,
        from: env.SES_FROM_ADDRESS,
        configurationSet: env.SES_CONFIGURATION_SET,
        accessKeyId: env.SES_ACCESS_KEY_ID,
        secretAccessKey: env.SES_SECRET_ACCESS_KEY,
      },
      smtp: {
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        username: env.SMTP_USERNAME,
        credential: env.SMTP_CREDENTIAL,
        from: env.SMTP_FROM_ADDRESS,
        heloName: env.SMTP_HELO_NAME,
      },
    }).email;
  // OQ-389 (R32): the lazy build (a provider without settings fails closed per send) is for development and test only; elsewhere
  // the provider is built at start-up below (after the webhook checks) and a missing setting refuses to start.
  const configuredEmail = (): EmailChannel => {
    if (providerEmail) return providerEmail;
    try {
      providerEmail = buildProviderEmail();
    } catch {
      providerEmail = new NotConfiguredEmailChannel();
    }
    return providerEmail;
  };
  // R32 m7: the dedicated destination HMAC key outside development and test (its version stored with each row); development and
  // test derive version 1 from the OTP pepper under the label infrastructure-communications defines.
  const destinationKey = resolveDestinationHmacKey({
    key: env.COMMUNICATIONS_DESTINATION_HMAC_KEY,
    keyVersion: env.COMMUNICATIONS_DESTINATION_HMAC_KEY_VERSION,
    pepper: otpPepper,
    nodeEnv: env.NODE_ENV,
  });
  const secretEmail: EmailChannel =
    env.MESSAGING_EMAIL_PROVIDER === 'ses' || env.MESSAGING_EMAIL_PROVIDER === 'smtp'
      ? { send: (m) => configuredEmail().send(m) }
      : (messaging?.email ?? new NotConfiguredEmailChannel());
  const secretMonitor: CommunicationsMonitor =
    opts.communicationsMonitor ??
    new LoggingGatewayMonitor(
      opts.logger ?? { info: () => undefined, error: () => undefined },
      opts.logger ? new LoggingAlertSink(opts.logger) : { alert: () => undefined },
    );
  const secretMessages = new SecretMessageService({
    uow: new PgSecretMessageUnitOfWork(pool, { hmacKeyVersion: destinationKey.version }),
    ids,
    clock,
    email: secretEmail,
    hasher: new HmacDestinationHasher(destinationKey.key),
    monitor: secretMonitor,
    webBaseUrl: env.WEB_BASE_URL,
    tenantNames: { tenantName: async (t) => (await tenancyQueries.getTenantBrief(t))?.legalName ?? null },
  });
  // OQ-19 / LG-03: the SMS adapter arrives before launch; until then a mobile code only reaches the developer console locally
  // and is dropped (with a warning) elsewhere.
  const smsOtp = new FakeOtpSender((m) => {
    if (isLocal(env)) opts.logger?.warn({ devOnly: true, purpose: m.purpose, code: m.code }, 'DEV OTP (not sent)');
    else opts.logger?.warn({ purpose: m.purpose }, 'OTP delivery adapter not configured');
  });
  const inPersonInvitation = new FakeInvitationSender((m) => {
    if (isLocal(env))
      opts.logger?.warn({ devOnly: true, role: m.role, token: m.token }, 'DEV invitation token (not sent)');
    else opts.logger?.warn({ role: m.role }, 'Invitation to be shared in person (no channel for a mobile number)');
  });
  const otpSender =
    opts.otpSender ?? new SecretMessageOtpSender({ secrets: secretMessages, sms: smsOtp, monitor: secretMonitor });
  const invitationSender =
    opts.invitationSender ??
    new SecretMessageInvitationSender({
      secrets: secretMessages,
      inPerson: inPersonInvitation,
      monitor: secretMonitor,
    });

  const tenancyLookup: TenancyLookup = {
    staffUserLimit: async (t) => (await tenancyQueries.getPlanLimits(t))?.staffUsers ?? null,
    tenantSettings: (t) => tenancyQueries.getTenantSettings(t),
    tenantName: async (t) => (await tenancyQueries.getTenantBrief(t))?.legalName ?? null,
    existingPropertyIds: async (t, ids2) =>
      ids2.length
        ? (await tenancyQueries.getProperties(t, ids2)).filter((p) => p.status === 'active').map((p) => p.id)
        : [],
    properties: (t, ids2) => tenancyQueries.getProperties(t, ids2),
    flagEnabled: async (t, key) => (await tenancyQueries.getFlags(t))[key as never] === true,
  };

  // Residency and the registry depend on each other through ports (ADR-0005). The closures below run only
  // after both services are built, so the cycle is resolved here and nowhere else.
  const identityDeps: IdentityDeps = {
    uow: identityUow,
    denials,
    ids,
    clock,
    passwords: new Argon2PasswordHasher(),
    hasher: new HmacSecretHasher(otpPepper),
    random: opts.identityRandom ?? new CryptoRandomSource(),
    tokens,
    totp: new RfcTotpService(Buffer.from(secret(env, 'MFA_SECRET_KEY', env.MFA_SECRET_KEY, DEV_MFA_KEY), 'base64')),
    otpSender,
    invitationSender,
    tenancy: tenancyLookup,
    consumerLinker: { linkInvitedMember: (i) => residency.linkInvitedMember(i) },
    // R68 (NFR-13): the invitation issuance metric and limit alert go to the same ops sink as the secret-message counter.
    monitor: secretMonitor,
  };
  const auth = new AuthService(identityDeps);
  const access = new AccessService(identityDeps, auth);
  const identityQueries = createIdentityQueries(identityDeps);

  // OQ-134: the signed-upload store's settings; the signer is the shared platform one (tenancy adds its download links).
  const uploadStore = {
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    serverSideEncryption: env.S3_SERVER_SIDE_ENCRYPTION,
  };
  const realUploads = Boolean(env.S3_ENDPOINT) || !isLocal(env);
  const fakeUploads = opts.uploads ?? (realUploads ? null : new FakeUploadSigner());
  const uploads = fakeUploads ?? new S3UploadSigner(uploadStore);
  // OQ-134: receivables' instrument photos are signed by the platform signer itself, never by tenancy's adapter (a test's or
  // the local fake is shared, so a stored upload is seen by both).
  const instrumentUploads = fakeUploads ?? new S3PostUploadSigner(uploadStore);

  const tenancy = new TenancyService({
    uow: tenancyUow,
    denials,
    ids,
    clock,
    staffCounter: { countActiveStaff: (t) => identityQueries.countActiveStaff(t) },
    peopleCounter: {
      countUnits: (t) => registryQueries.countUnits(t),
      countMembers: (t) => residencyQueries.countMembers(t),
    },
    inviter: { inviteFirstTenantAdmin: (i) => access.inviteFirstTenantAdmin(i) },
    uploads,
  });

  const registryUow = new PgPropertyRegistryUnitOfWork({ pool, ...auditDeps });
  const registryQueries = createPropertyRegistryQueries(registryUow);
  const registry = new PropertyRegistryService({
    uow: registryUow,
    denials,
    ids,
    clock,
    limits: { unitLimit: async (t) => (await tenancyQueries.getPlanLimits(t))?.units ?? null },
    flags: { isEnabled: async (t, key) => (await tenancyQueries.getFlags(t))[key] === true },
    properties: { exists: async (t, p) => (await tenancyQueries.getProperties(t, [p])).length > 0 },
    modules: { isEnabled: (t, p, m) => tenancyQueries.isModuleEnabled(t, p, m) },
    seeds: { next: () => randomInt(0, 4294967296) },
    occupants: {
      unitIdsByOccupantName: (t, p, q) => residencyQueries.unitIdsByOccupantName(t, p, q),
      occupantsOfUnit: async (t, p, u) => residencyQueries.occupantsOfUnit(t, p, u),
    },
    // I4 slice 7 (PRP-07): the unit detail's invoices, read through receivables' published query, batched by unit ids.
    invoices: {
      invoicesOfUnits: async (t, p, u) => {
        const page = await unitInvoiceQuery.pageOfUnits(t, p, u);
        return { invoices: page.invoices, unitsWithMore: page.unitsWithMore };
      },
    },
  });

  const residencyUow = new PgResidencyUnitOfWork({ pool, ...auditDeps });
  // D2 (BR-MNY-06): residency's "today" is the property-local date; the zones come from tenancy's published query.
  const residencyProperties: PropertyDirectory = {
    find: async (t, p) => {
      const brief = (await tenancyQueries.getProperties(t, [p]))[0];
      return brief ? { hasUnits: brief.hasUnits, timezone: brief.timezone } : null;
    },
    timezones: async (t, ids) =>
      ids.length === 0
        ? new Map()
        : new Map((await tenancyQueries.getProperties(t, ids)).map((b) => [b.id, b.timezone] as const)),
  };
  const residencyQueries = createResidencyQueries(residencyUow, clock, residencyProperties);
  const residencyDeps: ResidencyDeps = {
    uow: residencyUow,
    denials,
    ids,
    clock,
    limits: { memberLimit: async (t) => (await tenancyQueries.getPlanLimits(t))?.members ?? null },
    properties: residencyProperties,
    modules: { isEnabled: (t, p, m) => tenancyQueries.isModuleEnabled(t, p, m) },
    units: {
      unitIdsByCodes: (t, p, codes) => registryQueries.unitIdsByCodes(t, p, codes),
      existingUnitIds: (t, p, ids2) => registryQueries.unitsExist(t, p, ids2),
      unitRefs: async (t, p, ids2) =>
        (await registryQueries.getUnitFacts(t, p, ids2)).map((u) => ({ id: u.id, code: u.code })),
    },
    subjects: { forContact: (c) => identityQueries.personSubjectId(c) },
    joinMisses: opts.rateLimiter ?? new InMemoryRateLimiter(),
    policy: {
      joinMissesPerHour: env.RESIDENCY_JOIN_MISSES_PER_HOUR,
      familyInvitesPerUnitPerDay: env.RESIDENCY_FAMILY_INVITES_PER_UNIT_PER_DAY,
    },
    flags: { isEnabled: async (t, key) => (await tenancyQueries.getFlags(t))[key] === true },
    random: { bytes: (n) => new Uint8Array(randomBytes(n)) },
  };
  const residency = new ResidencyService(residencyDeps);
  const registration = new RegistrationService(residencyDeps);

  // I4 slice 1 (RWA-01): bank details are sealed with the receivables key; a development fallback only outside production.
  const receivablesKek = parseReceivablesKek(secret(env, 'RECEIVABLES_KEK', env.RECEIVABLES_KEK, DEV_RECEIVABLES_KEK));
  const receivablesDeps: ReceivablesDeps = {
    // The audit side-car is under AUDIT_KEK, as in every context: the receivables key only seals bank details (PI-16).
    uow: new PgReceivablesUnitOfWork({ pool, ...auditDeps }),
    denials,
    ids,
    clock,
    properties: {
      find: async (t, p) => {
        const brief = (await tenancyQueries.getProperties(t, [p]))[0];
        return brief ? { timezone: brief.timezone, archived: brief.status === 'archived', name: brief.name } : null;
      },
    },
    modules: { isEnabled: (t, p, m) => tenancyQueries.isModuleEnabled(t, p, m) },
    numberLookups: opts.rateLimiter ?? new InMemoryRateLimiter(),
    // I4 slice 5 (OQ-66): the SHA-256 of a run's planning content, bound here (the application has no crypto API).
    digest: (text) => createHash('sha256').update(text).digest('hex'),
    bank: new ReceivablesBankVault(receivablesKek),
    gatewaySecrets: new ReceivablesGatewayVault(receivablesKek),
    flags: { isEnabled: async (t, key) => (await tenancyQueries.getFlags(t))[key] === true },
    // I4 slice 2 (OQ-64): the unit facts, primary occupants and member names a posting reads before its transaction.
    parties: {
      // I4 slice 5 (BIL-05): every unit of the property with its facts, for a recurring run (one published query).
      allUnits: async (t, p) =>
        (await registryQueries.getUnitFacts(t, p, null)).map((u) => ({
          id: u.id,
          code: u.code,
          status: u.status,
          isParkingSpace: u.isParkingSpace,
          unitTypeId: u.unitTypeId,
          areaX100: areaHundredths(u.area),
          areaUom: u.areaUom,
          ancestry: u.ancestry,
        })),
      units: async (t, p, unitIds) =>
        (await registryQueries.getUnitFacts(t, p, [...unitIds])).map((u) => ({
          id: u.id,
          code: u.code,
          status: u.status,
          isParkingSpace: u.isParkingSpace,
          unitTypeId: u.unitTypeId,
          areaX100: areaHundredths(u.area),
          areaUom: u.areaUom,
          ancestry: u.ancestry,
        })),
      // I4 slice 4 (BIL-03): the structure nodes and unit types of the property that an assignment may name.
      // m2: the unit-existence query of property-registry (no facts are read to answer a target check).
      existingUnitIds: (t, p, unitIds) => registryQueries.unitsExist(t, p, [...unitIds]),
      structureNodeIds: async (t, p, nodeIds) =>
        Object.keys(await registryQueries.getStructureAncestry(t, p, [...nodeIds])),
      unitTypeIds: async (t, p, typeIds) => (await registryQueries.getUnitTypes(t, p, [...typeIds])).map((u) => u.id),
      // I4 slice 4 (BIL-01): the template's default charge heads, copied at the first billing setup.
      templateChargeHeads: async (t, p) =>
        ((await tenancyQueries.getBillingProfile(t, p))?.defaultChargeHeads ?? []).map((h) => ({
          name: h.name,
          taxRateBp: h.taxRateBp,
          taxCode: h.taxCode,
        })),
      primaryOccupants: (t, p, unitIds, asOf) => residencyQueries.getPrimaryOccupants(t, p, [...unitIds], asOf),
      // I4 slice 9 (BIL-14): the occupancies that start inside a window, for the move-ins of a pro-rated run (one published query).
      occupanciesOverlapping: async (t, p, from, to) =>
        (await residencyQueries.getOccupanciesOverlapping(t, p, from, to)).map((o) => ({
          unitId: o.unitId,
          memberId: o.memberId,
          isPrimary: o.isPrimary,
          startDate: o.startDate as LocalDate,
          endDate: o.endDate as LocalDate | null,
        })),
      // I4 slice 5 (A6): the parking spaces allotted to the flats, as of the instant (property-registry, one query).
      parkingAllotments: async (t, p, unitIds, asOf) =>
        (await registryQueries.getParkingAllotments(t, p, asOf, [...unitIds])).map((a) => ({
          flatUnitId: a.unitId,
          spaceUnitId: a.spaceUnitId,
          // R5: the space's display label (its code) names its parking line.
          spaceCode: a.spaceCode,
        })),
      // I4 slice 5 (R2, OQ-64): the billable members of the property for a recurring run (one published query).
      billableMembers: async (t, p) =>
        (await residencyQueries.getBillableMembers(t, p)).map((m) => ({ id: m.id, name: m.name, status: m.status })),
      members: async (t, p, memberIds) =>
        (await residencyQueries.getMembers(t, p, [...memberIds])).map((m) => ({
          id: m.id,
          name: m.name,
          status: m.status,
        })),
    },
  };
  // I6 slice 1 (OQ-208, F9): Receivables' published BookingChargeQuery is built from the receivables dependencies before
  // the bookings dependencies that bind it as their BookingCharges port (no forward reference).
  const bookingChargeQuery = new BookingChargeQuery(receivablesDeps);
  const bookingCharges: BookingCharges = {
    price: (input) => bookingChargeQuery.price(input),
    usableChargeHeads: (t, p, chargeHeadIds) => bookingChargeQuery.usableChargeHeads(t, p, chargeHeadIds),
  };
  /** BR-ACC-02: residency's facts about the signed-in consumer, read in one batched query per request. */
  const consumerFacts = {
    consumerFacts: async (i: { tenantId: string; propertyId: string; userId: string; asOf: Date }) => {
      const f = await residencyQueries.consumerFactsForUser(i);
      return { memberId: f.memberId, activeUnitIds: new Set(f.activeUnitIds) };
    },
  };
  // I6 slice 2 (OQ-213): Receivables' published usable-credit query, bound as the bookings BookingCredit port. Fix F1 (R11,
  // R12, OQ-94): it reads residency's facts for the consumer and decides which accounts' credit they may see.
  const advanceCreditQuery = new AdvanceCreditQuery(receivablesDeps, consumerFacts);
  const bookingCredit: BookingCredit = { usable: (input) => advanceCreditQuery.usable(input) };
  // I6 slice 7 (BR-BKG-06, OQ-219, ADR-0005): Receivables' published, read-only AccountStanding query, bound as the bookings
  // BookingStanding port; Bookings reads it once per creation outside every transaction, bounded in time by the deadline below.
  const accountStandingQuery = new AccountStandingQuery(receivablesDeps);
  // Fix F3 (OQ-219, OQ-290): the deadline is validated platform configuration; the database cancels the read (statement and lock
  // timeout, set transaction-locally) 200 ms before it, so that a late read stops working instead of running on unseen.
  const standingTimeoutMs = env.BOOKINGS_DEFAULTER_STANDING_TIMEOUT_MS;
  const bookingStanding: BookingStanding = {
    forParties: (input) =>
      accountStandingQuery.forParties({ ...input, statementTimeoutMs: Math.max(1, standingTimeoutMs - 200) }),
  };
  const bookingDeadline: Deadline = {
    within: <T>(work: Promise<T>, ms: number) =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          // Fix F2: named TimeoutError, so that the read is reported with reason timeout.
          const late = new Error('the account standing did not answer in time');
          late.name = 'TimeoutError';
          reject(late);
        }, ms);
        work.then(
          (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          (e: unknown) => {
            clearTimeout(timer);
            reject(e instanceof Error ? e : new Error(String(e)));
          },
        );
      }),
  };
  // I6 slice 2 fix F6 (NFR-13 pattern): broken booking-charge invariants are counted and alerted with ids only.
  const bookingsMonitor = new LoggingGatewayMonitor(
    opts.logger ?? { info: () => undefined, error: () => undefined },
    opts.logger ? new LoggingAlertSink(opts.logger) : { alert: () => undefined },
  );
  // I5 slice 4 (PAY-01 to PAY-03, OQ-101; fix m14, OQ-143): the gateway named by PAYMENT_GATEWAY (the deterministic fake by
  // default in development and test; razorpay elsewhere, fake refused there at startup) and the NFR-13 monitor. The webhook
  // path names its tenant, so the API holds no ps_system pool for it (ADR-0016 as reworked).
  const paymentGateway: PaymentGateway =
    opts.paymentGateway ??
    createPaymentGateway(paymentGatewayChoice(env.NODE_ENV, env.PAYMENT_GATEWAY), receivablesDeps.gatewaySecrets);
  const monitorLogger = opts.logger ?? { info: () => undefined, error: () => undefined };
  const gatewayMonitor: GatewayMonitor =
    opts.gatewayMonitor ??
    new LoggingGatewayMonitor(
      monitorLogger,
      opts.logger ? new LoggingAlertSink(opts.logger) : { alert: () => undefined },
    );
  const onlinePayments = new OnlinePaymentService(
    receivablesDeps,
    new ReceiptTokenVault(receivablesKek),
    consumerFacts,
    paymentGateway,
    gatewayMonitor,
  );
  // I6 slice 3 (BKG-04, PAY-01, OQ-147): Receivables' published booking checkout command, bound as the bookings
  // BookingCheckout port (the I5 online order with purpose booking; built before the bookings dependencies that bind it).
  // I6 slice 6 (BKG-06, OQ-214, OQ-215): the staff booking commands (offline payment, add to the next invoice) ride on it.
  const bookingCheckoutCommand = new BookingCheckout(
    onlinePayments,
    new BookingStaffPayments(receivablesDeps, new ReceiptTokenVault(receivablesKek)),
  );
  // I6 slice 3 fix F3 / F6: a replay reads the order state live; the quote and order carry the I5 convenience fee.
  // I6 slice 4 (OQ-213, OQ-229): the order carries the booking's charge snapshot beside its request; pay from credit reserves
  // and releases the account's credit through the same published command.
  const bookingCheckout: BookingCheckoutPort = {
    openOrder: (input, extra) => bookingCheckoutCommand.openOrder(input, extra),
    reserveCredit: (input) => bookingCheckoutCommand.reserveCredit(input),
    releaseCredit: (input) => bookingCheckoutCommand.releaseCredit(input),
    // Fix F13 (R14, OQ-253): Receivables' published read guarding the payment option switch.
    paymentActivity: (input) => bookingCheckoutCommand.paymentActivity(input),
    orderState: (input) => bookingCheckoutCommand.orderState(input),
    convenienceFees: (input) => bookingCheckoutCommand.convenienceFees(input),
    // I6 slice 6 (BKG-06): staff offline payment and add to the next invoice, and the booking reads' payment references.
    offlinePlan: (input) => bookingCheckoutCommand.offlinePlan(input),
    recordOffline: (input) => bookingCheckoutCommand.recordOffline(input),
    chargeToInvoice: (input) => bookingCheckoutCommand.chargeToInvoice(input),
    paymentRefs: (input) => bookingCheckoutCommand.paymentRefs(input),
  };
  const bookingsUow = new PgBookingsUnitOfWork({ pool, ...auditDeps });
  const bookingsDeps: BookingsDeps = {
    uow: bookingsUow,
    denials,
    ids,
    clock,
    properties: {
      find: async (t, p) => {
        const brief = (await tenancyQueries.getProperties(t, [p]))[0];
        return brief ? { timezone: brief.timezone, hasUnits: brief.hasUnits } : null;
      },
    },
    modules: { isEnabled: (t, p, m) => tenancyQueries.isModuleEnabled(t, p, m) },
    flags: { isEnabled: async (t, key) => (await tenancyQueries.getFlags(t))[key] === true },
    structure: { ancestry: (t, p, nodeIds) => registryQueries.getStructureAncestry(t, p, nodeIds) },
    digest: new Sha256TermsDigest(),
    members: residencyQueries,
    charges: bookingCharges,
    credit: bookingCredit,
    standing: bookingStanding,
    deadline: bookingDeadline,
    standingTimeoutMs,
    checkout: bookingCheckout,
    monitor: bookingsMonitor,
    photos: uploads,
  };
  const catalogue = new CatalogueService(bookingsDeps);
  const slots = new SlotService(bookingsDeps);
  const bookings = new BookingService(bookingsDeps);
  const lifecycle = new BookingLifecycleService(bookingsDeps);
  const deposits = new BookingDepositService(bookingsDeps);
  const bookingPayments = new BookingPaymentService(bookingsDeps);
  const blackoutImpact = new BlackoutImpactService(bookingsDeps);

  // OQ-85: the request hash of a receivables write is keyed under a subkey of the receivables key, never a bare SHA-256.
  const receivablesFingerprintKey = deriveFingerprintKey(receivablesKek);
  // I4 slice 7 (API-07): the documents live in the object store of the S3 settings; a local composition without an endpoint keeps them in memory.
  const receivablesObjects: ReceivablesObjectStore =
    opts.receivablesObjects ??
    (env.S3_ENDPOINT || !isLocal(env)
      ? new S3ReceivablesObjectStore({
          endpoint: env.S3_ENDPOINT,
          region: env.S3_REGION,
          bucket: env.S3_BUCKET,
          accessKeyId: env.S3_ACCESS_KEY_ID,
          secretAccessKey: env.S3_SECRET_ACCESS_KEY,
          clock,
        })
      : new FakeReceivablesObjectStore(clock));
  const statementExports = new StatementExportService(receivablesDeps, {
    objects: receivablesObjects,
    linkSeconds: DEFAULT_SIGNED_LINK_SECONDS,
  });
  const unitInvoiceQuery = new UnitInvoiceQuery(receivablesDeps);
  const staffNames = createStaffNameQueries(identityUow);
  const receivables = {
    entities: new CollectingEntityService(receivablesDeps),
    settings: new BillingSettingsService(receivablesDeps),
    parking: new ParkingBillingService(receivablesDeps),
    payments: new PaymentSettingsService(receivablesDeps),
    gateway: new GatewayCredentialService(receivablesDeps),
    // I5 slice 2 (ADR-0008, OQ-120): receipt tokens are kept as an HMAC and a sealed copy, each under its own purpose key
    // derived from the receivables key (version 1; rotation configuration is I8 hardening).
    // I5 slice 3 (OQ-119, API-07, OQ-134): instrument photos are signed by the shared platform upload signer.
    offlinePayments: new OfflinePaymentService(
      receivablesDeps,
      new ReceiptTokenVault(receivablesKek),
      consumerFacts,
      instrumentUploads,
      // I6 slice 5 fix F1 (NFR-13): a refunded booking invoice a reversal left owing is alerted (ids only).
      gatewayMonitor,
    ),
    online: onlinePayments,
    series: new NumberSeriesService(receivablesDeps),
    invoices: new InvoiceService(receivablesDeps),
    accounts: new AccountService(receivablesDeps),
    credits: new CreditService(receivablesDeps),
    openings: new OpeningService(receivablesDeps),
    catalogue: new ReceivablesCatalogueService(receivablesDeps),
    lots: new LotService(receivablesDeps),
    runs: new InvoiceRunService(receivablesDeps),
    /** I4 slice 7 (BIL-07, BIL-13, API-07): the signed links of the rendered PDFs, the statements and their exports. */
    documents: new InvoiceDocumentLinks(receivablesDeps, receivablesObjects),
    statements: new StatementService(receivablesDeps),
    statementExports,
    /** BR-ACC-02 / OQ-78: the consumer's reads over /me; residency's facts are read in one batched query per request. */
    consumer: new ConsumerDocumentService(receivablesDeps, consumerFacts, receivablesObjects, statementExports),
    // I5 slice 6 (RCT-04, OQ-100, OQ-134): template images are signed by the shared platform upload signer.
    // m2: a named image is fingerprinted where it was uploaded (the store of the S3 settings; the shared fake locally and in tests).
    templates: new DocumentTemplateService(
      receivablesDeps,
      instrumentUploads,
      fakeUploads && 'fingerprintOf' in fakeUploads
        ? { fingerprintOf: (key: string) => (fakeUploads as FakeUploadSigner).fingerprintOf(key) }
        : receivablesObjects,
    ),
    // I5 slice 6 (RCT-01, RCT-05, API-07): receipt PDFs and instrument photos through signed links of the object store.
    receiptDocuments: new ReceiptDocumentLinks(receivablesDeps, receivablesObjects, consumerFacts),
    // I5 slice 6 fix (RCT-08, OQ-98, OQ-120, OQ-159): the token's prefix names its tenant; the lookup is an ordinary ps_app
    // transaction under that tenant (ADR-0004, no policy exception, no ps_system); the limiter is the receivables lookup limiter.
    // I5 slice 7 (PAY-10, OQ-99, RCT-03): collector names through identity's published staff-name query (one batched read of
    // the tenant's own staff, display names only; ADR-0005), never a cross-schema read.
    // I5 slice 7 fix (m5, NFR-13): a broken invariant of the books raises the reconciliation-mismatch alert (LoggingAlertSink).
    collections: new DailyCollectionsService(
      receivablesDeps,
      { collectorNames: (t, userIds) => staffNames.displayNames(t, userIds) },
      opts.logger ? new LoggingAlertSink(opts.logger) : { alert: () => undefined },
    ),
    // I5 slice 9 (Q-12): the P1 use cases behind their flags. Settlement reports are uploaded through the shared platform signer
    // and read back from the receivables object store (the same bucket settings); copies are signed by the receivables store.
    convenienceFees: new ConvenienceFeeService(receivablesDeps),
    // I5 slice 9 fix (C6): the unmatched alert leaves through the outbox; the worker's consumer raises it.
    settlements: new SettlementImportService(
      receivablesDeps,
      objectStoreSettlementFiles(instrumentUploads, receivablesObjects),
      new RazorpaySettlementReportParser(),
    ),
    settlementLag: new SettlementLagService(receivablesDeps),
    reprints: new ReceiptReprintService(receivablesDeps, receivablesObjects),
    verification: new ReceiptVerificationService({
      lookup: new PgReceiptVerificationLookup(pool),
      codec: new ReceiptTokenVault(receivablesKek),
      limiter: receivablesDeps.numberLookups,
    }),
    requestHash: (input: { method: string; route: string; body: unknown }) =>
      keyedRequestFingerprint(receivablesFingerprintKey, input),
  };

  const audit = new AuditService(new PgAuditReader(pool, kek, { ids, clock }), denials);

  const userContacts = createUserContactQueries(identityUow);
  // I7 slice 2 (COM-06, COM-08, BR-COM-06, OQ-330): preferences, WhatsApp consent, property channels and metering. The consent
  // port is rebound from NoRecordedConsent to the recorded consent (R13 / OQ-355 exit), here and in the worker.
  const communicationsSettingsDeps = {
    uow: new PgCommunicationsSettingsUnitOfWork({ pool, ...auditDeps }),
    denials,
    ids,
    clock,
    properties: { facts: (t: string, p: readonly string[]) => tenancyQueries.getPropertyMessagingFacts(t, p) },
    modules: { isEnabled: (t: string, p: string) => tenancyQueries.isModuleEnabled(t, p, 'communications') },
    plans: {
      enabledChannels: (t: string) => tenancyQueries.getEnabledChannels(t),
      monthlyNotificationLimit: async (t: string) =>
        (await tenancyQueries.getPlanLimits(t))?.monthlyNotifications ?? null,
    },
    members: {
      memberIdForUser: (i: { tenantId: string; propertyId: string; userId: string }) =>
        residencyQueries.memberIdForUser(i),
      // R27 (OQ-374): the consent check reads the members of all users in one batched residency read.
      memberIdsForUsers: (i: { tenantId: string; propertyId: string; userIds: readonly string[] }) =>
        residencyQueries.memberIdsForUsers(i),
    },
    monitor: new LoggingGatewayMonitor(
      monitorLogger,
      opts.logger ? new LoggingAlertSink(opts.logger) : { alert: () => undefined },
    ),
    // I7 slice 8 (COM-09, Q-12): the P1 flag com.quiet_hours, through Tenancy's published flag query.
    quietHoursFlag: {
      isOn: async (t: string) => (await tenancyQueries.getFlags(t))[QUIET_HOURS_FLAG] === true,
    },
  };
  // R28 M4: one limiter that can also be looked at without counting (Redis in production, in memory otherwise).
  const communicationsLimiter: PeekableRateLimiter = opts.rateLimiter ?? new InMemoryRateLimiter();
  const communicationsDeps = {
    uow: new PgCommunicationsUnitOfWork({ pool, ...auditDeps }),
    denials,
    ids,
    clock,
    properties: { facts: (t: string, p: readonly string[]) => tenancyQueries.getPropertyMessagingFacts(t, p) },
    modules: { isEnabled: (t: string, p: string) => tenancyQueries.isModuleEnabled(t, p, 'communications') },
    contacts: userContacts,
    consent: new RecordedWhatsAppConsent(communicationsSettingsDeps),
    email: messaging?.email ?? new NotConfiguredEmailChannel(),
    whatsapp: messaging?.whatsapp ?? new NotConfiguredWhatsAppChannel(),
    whatsappDirectory: messaging?.whatsappDirectory ?? new NotConfiguredWhatsAppTemplateDirectory(),
    limiter: communicationsLimiter,
  };
  // I7 slice 3 (COM-01 merge values): what a notice shows, read when it is rendered through each context's published query.
  const receivableNotices = createNoticeDisplayQueries(receivablesDeps.uow);
  const bookingNotices = createBookingNoticeDisplayQueries(bookingsUow);
  const noticeDisplay: NoticeDisplayQuery = {
    invoices: (t, p, i) => receivableNotices.invoices(t, p, i),
    receipts: (t, p, i) => receivableNotices.receipts(t, p, i),
    payments: (t, p, i) => receivableNotices.payments(t, p, i),
    bookings: (t, p, i) => bookingNotices.bookings(t, p, i),
    unitCodes: async (t, p, unitIds) =>
      new Map((await registryQueries.getUnitFacts(t, p, [...unitIds])).map((u) => [u.id, u.code] as const)),
    tenantName: async (t) => (await tenancyQueries.getTenantBrief(t))?.legalName ?? null,
  };
  // I7 slice 7 (COM-04): the announcements' unit of work (its title is a fact of the notice rendered on read).
  const announcementUow = new PgCommunicationsAnnouncementUnitOfWork({ pool, ...auditDeps });
  const deliveryReadDeps = {
    uow: new PgCommunicationsDeliveryUnitOfWork({ pool, ...auditDeps }),
    denials,
    clock,
    modules: communicationsSettingsDeps.modules,
    properties: communicationsSettingsDeps.properties,
    members: {
      getMembers: (t: string, p: string, ids2: readonly string[]) => residencyQueries.getMembers(t, p, ids2),
      memberIdForUser: (i: { tenantId: string; propertyId: string; userId: string }) =>
        residencyQueries.memberIdForUser(i),
    },
    staffNames,
    display: noticeDisplay,
    webBaseUrl: env.WEB_BASE_URL,
    announcementTitles: createAnnouncementTitleQuery(announcementUow),
  };
  // I7 slice 4 (COM-07, COM-15, ADR-0018, OQ-333): the provider status webhooks. A provider's webhook is served when its settings
  // are present; outside development and test a provider chosen for sending without them refuses to start.
  const webhookSettings = messagingWebhookConfig({
    nodeEnv: env.NODE_ENV,
    emailProvider: env.MESSAGING_EMAIL_PROVIDER,
    whatsappProvider: env.MESSAGING_WHATSAPP_PROVIDER,
    tlsRejectUnauthorized: env.NODE_TLS_REJECT_UNAUTHORIZED,
    touchbaze: {
      secret: env.TOUCHBAZE_WEBHOOK_SECRET,
      previousSecret: env.TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS,
      header: env.TOUCHBAZE_WEBHOOK_SIGNATURE_HEADER,
      algorithm: env.TOUCHBAZE_WEBHOOK_SIGNATURE_ALGORITHM,
    },
    ses: {
      region: env.SES_SNS_REGION,
      sesRegion: env.SES_REGION,
      topicArn: env.SES_SNS_TOPIC_ARN,
      maxAgeSeconds: env.SES_SNS_MAX_AGE_SECONDS,
      trustAnchorsPem: env.SES_SNS_TRUST_ANCHORS_PEM,
      acceptSignatureV1: env.SES_SNS_ACCEPT_SIGNATURE_V1,
      openClickTracking: env.SES_OPEN_CLICK_TRACKING,
    },
  });
  // OQ-389 (R32): outside development and test the email OTP channel is decided at start-up: `none` needs the explicit
  // MESSAGING_EMAIL_OTP_DISABLED=true (sign-in by email then fails closed), and ses or smtp is built now (a missing setting refuses
  // to start, naming the setting only).
  if (!isLocal(env)) {
    if (env.MESSAGING_EMAIL_PROVIDER === 'none' && !env.MESSAGING_EMAIL_OTP_DISABLED)
      throw new Error(
        'MESSAGING_EMAIL_PROVIDER=none disables the email OTP: set MESSAGING_EMAIL_OTP_DISABLED=true to start without it (OQ-389)',
      );
    if (env.MESSAGING_EMAIL_PROVIDER === 'ses' || env.MESSAGING_EMAIL_PROVIDER === 'smtp')
      providerEmail = buildProviderEmail();
  }
  const snsRegion = webhookSettings.ses?.region ?? 'us-east-1';
  const webhooks = new MessagingWebhookService({
    uow: new PgCommunicationsDeliveryUnitOfWork({ pool, ...auditDeps }),
    ids,
    clock,
    reader: new ProviderWebhookReader({
      touchbaze: webhookSettings.touchbaze,
      ses: webhookSettings.ses,
      certificates: opts.snsCertificates ?? new CachingSnsCertificateSource(new HttpsSnsCertificateSource(snsRegion)),
      clock,
    }),
    scopes: new PgCallbackScopeResolver(pool),
    subscriptions: opts.snsSubscriptions ?? new PinnedSnsSubscriptionConfirmer(snsRegion),
    limiter: communicationsLimiter,
    monitor: opts.communicationsMonitor ?? communicationsSettingsDeps.monitor,
    settings: new PgCommunicationsOpsSettings(pool),
  });
  // I7 slice 7 (COM-04, OQ-327, OQ-336, OQ-326): announcements. The audience is resolved through the published queries of
  // property-registry, residency and receivables (ADR-0018 m9); the quota through the BR-COM-06 meter; files through the shared
  // signed-upload store (UUID keys; the leading bytes read for the magic-byte check).
  const usage = new UsageService(communicationsSettingsDeps);
  const announcementDeps = {
    uow: announcementUow,
    denials,
    ids,
    clock,
    properties: communicationsSettingsDeps.properties,
    modules: communicationsSettingsDeps.modules,
    plans: communicationsSettingsDeps.plans,
    directory: {
      getMembers: (t: string, p: string, list: readonly string[]) => residencyQueries.getMembers(t, p, list),
    },
    quota: usage,
    storage: announcementStorage(uploads),
    memberOfUser: communicationsSettingsDeps.members,
    audience: {
      units: { getUnitFacts: (t: string, p: string) => registryQueries.getUnitFacts(t, p, null) },
      members: createResidencyAudienceQueries(residencyUow, residencyProperties),
      defaulters: createAnnouncementAudienceQueries(receivablesDeps.uow),
      // R48: the bill-to member of a unit account is its primary occupant on the day, through Residency (batched).
      occupants: {
        getPrimaryOccupants: (t: string, p: string, unitIds: readonly string[], asOf: Date) =>
          residencyQueries.getPrimaryOccupants(t, p, [...unitIds], asOf),
      },
    },
  };
  const communications = {
    templates: new TemplateService(communicationsDeps),
    whatsappTemplates: new WhatsAppTemplateAdminService(communicationsDeps),
    preferences: new PreferenceService(communicationsSettingsDeps),
    ...(isLocal(env)
      ? { seedPreferences: new PreferenceService(communicationsSettingsDeps, { consentSource: 'seed' }) }
      : {}),
    channelSettings: new ChannelSettingsService(communicationsSettingsDeps),
    usage,
    // I7 slice 3 (COM-01, COM-07): the in-app centre and the delivery log (read side; intake and dispatch run in the worker).
    inApp: new InAppCentreService(deliveryReadDeps),
    deliveryLog: new DeliveryLogService(deliveryReadDeps),
    webhooks,
    // I7 slice 6 (COM-03): the dues reminder schedule (the scheduler itself runs in the worker).
    notificationRules: new NotificationRuleService({
      uow: new PgCommunicationsReminderUnitOfWork({ pool, ...auditDeps }),
      denials,
      ids,
      clock,
      properties: communicationsSettingsDeps.properties,
      modules: communicationsSettingsDeps.modules,
    }),
    announcements: new AnnouncementService(announcementDeps),
    myAnnouncements: new MyAnnouncementService(announcementDeps),
  };

  return {
    services: {
      tenancy,
      tenancyQueries,
      auth,
      access,
      identityQueries,
      audit,
      uploads,
      registry,
      registryQueries,
      residency,
      residencyQueries,
      registration,
      catalogue,
      blackoutImpact,
      slots,
      bookings,
      lifecycle,
      deposits,
      bookingPayments,
      receivables,
      // I6 slice 1 (OQ-208): Receivables' published booking-charge query as Bookings sees it (integration tests read it).
      bookingCharges,
      communications,
    },
    pool,
    paymentGateway,
    receivablesObjects,
    ...(bindsFakeCheckout(env.NODE_ENV, paymentGateway) && paymentGateway instanceof FakePaymentGateway
      ? { fakeCheckout: fakeCheckoutOf(paymentGateway) }
      : {}),
    otpSender,
    invitationSender,
    ...(messaging ? { messaging } : {}),
  };
}

/** I5 slice 8 (OQ-101): hosted checkout played by the fake gateway; the webhook is signed with the order's own credential. */
function fakeCheckoutOf(gateway: FakePaymentGateway): FakeCheckoutPort {
  return {
    deliveries: [],
    deferWebhooks: false,
    order: (orderId) => gateway.orderOf(orderId),
    async complete(orderId, outcome) {
      const paid = await gateway.checkout(orderId, { status: outcome });
      const delivery = await gateway.signedDelivery(
        outcome === 'captured' ? 'payment.captured' : 'payment.failed',
        paid.payment,
      );
      return {
        gatewayPaymentId: paid.payment.paymentId,
        checkoutSignature: paid.signature,
        credentialId: delivery.credentialId,
        rawBody: delivery.rawBody,
        signature: delivery.signature,
        eventId: delivery.eventId,
      };
    },
  };
}

/**
 * OQ-326 / API-07: the announcement files go through the shared signed-upload store (the platform signer, or the local and test
 * fake). The confirm step reads the stored object's type and size and its leading bytes, then copies it from its pending key to
 * its final key and removes the pending object (R50 M1, OQ-422); a signer without those operations refuses to start rather than
 * accept unchecked files.
 */
function announcementStorage(uploads: object): AnnouncementAttachmentStorage {
  const u = uploads as Partial<AnnouncementAttachmentStorage>;
  if (!u.presignUpload || !u.presignDownload || !u.inspectObject || !u.readPrefix)
    throw new Error('the upload signer cannot inspect stored objects (announcement attachments, OQ-326)');
  if (!u.copyObject || !u.deleteObject)
    throw new Error('the upload signer cannot copy or delete stored objects (announcement attachments, OQ-422)');
  return {
    presignUpload: (input) => u.presignUpload!.call(uploads, input),
    presignDownload: (key, seconds) => u.presignDownload!.call(uploads, key, seconds),
    inspectObject: (key) => u.inspectObject!.call(uploads, key),
    readPrefix: (key, bytes) => u.readPrefix!.call(uploads, key, bytes),
    copyObject: (from, to) => u.copyObject!.call(uploads, from, to),
    deleteObject: (key) => u.deleteObject!.call(uploads, key),
  };
}
