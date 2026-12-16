import type { TenantRole } from '@propsquare/shared-kernel';
import type { Response, Test } from 'supertest';

type Resp = Response;
import { DEVICE, seedPlatformAdmin, TEST_PASSWORD, type Harness } from './harness';

/** A signed-in synthetic user with the tokens of the session created when the persona was built. */
export interface Persona {
  readonly email: string;
  readonly userId: string;
  readonly role: TenantRole | 'PLATFORM_ADMIN';
  readonly password: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly sessionId: string;
}

export interface TenantWorld {
  readonly name: string;
  readonly tenantId: string;
  /** Properties by key. */
  readonly p1: string;
  readonly p2: string;
  readonly admin: Persona;
  /** One user per staff/consumer role, all scoped to p1 only (TENANT_ADMIN is tenant-wide). */
  readonly pm: Persona;
  readonly accountant: Persona;
  readonly frontDesk: Persona;
  readonly auditor: Persona;
  readonly consumer: Persona;
  /** Staff scoped to p2 only. */
  readonly pm2: Persona;
  readonly frontDesk2: Persona;
}

export interface World {
  readonly platform: Persona;
  /** Access token of the platform admin inside the platform console context. */
  readonly platformToken: string;
  readonly alpha: TenantWorld;
  readonly beta: TenantWorld;
}

export const STAFF_ROLES = ['PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR'] as const;

export const address = (line1 = '1 Test Road') => ({
  line1,
  city: 'Hyderabad',
  state: 'Telangana',
  postalCode: '500032',
  country: 'IN',
});

let counter = 0;
/** Unique synthetic address on the reserved .test domain. */
export const uniqueEmail = (prefix: string) => `${prefix}.${++counter}.${Date.now().toString(36)}@example.test`;

export function loginPassword(h: Harness, email: string, password = TEST_PASSWORD, extra: object = {}): Test {
  return h.post('/auth/login', null, { email, password, device: DEVICE, ...extra });
}

/** Sign in with a password and return the tokens (asserts 200). */
export async function login(h: Harness, email: string, password = TEST_PASSWORD, extra: object = {}) {
  const res = await loginPassword(h, email, password, extra);
  if (res.status !== 200) throw new Error(`login ${email} failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as {
    accessToken: string;
    refreshToken: string;
    sessionId: string;
    userId: string;
    context: { tenantId: string | null; propertyId: string | null; scope: 'tenant' | 'platform' };
  };
}

export async function switchTo(h: Harness, token: string, body: object): Promise<string> {
  const res = await h.post('/auth/context', token, body);
  if (res.status !== 200) throw new Error(`context switch failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.accessToken as string;
}

/** Latest code delivered to an identifier for a purpose. */
export function lastCode(h: Harness, email: string, purpose: string): string {
  const m = [...h.otp.sent].reverse().find((x) => x.to.value === email && x.purpose === purpose);
  if (!m) throw new Error(`no ${purpose} code captured for ${email}`);
  return m.code;
}

export function lastInviteToken(h: Harness, to: string): string {
  const m = [...h.invites.sent].reverse().find((x) => x.to.value === to);
  if (!m) throw new Error(`no invitation captured for ${to}`);
  return m.token;
}

/** Full acceptance flow (token -> OTP to the invited address -> accept). Returns the raw accept response. */
export async function acceptInviteRaw(
  h: Harness,
  email: string,
  o: { token?: string; displayName?: string; password?: string | null } = {},
): Promise<Resp> {
  const token = o.token ?? lastInviteToken(h, email);
  const otp = await h.post('/invitations/otp', null, { token });
  if (otp.status !== 200) return otp;
  return h.post('/invitations/accept', null, {
    token,
    challengeId: otp.body.challengeId,
    code: lastCode(h, email, 'invitation'),
    displayName: o.displayName ?? 'Test User',
    ...(o.password === null ? {} : { password: o.password ?? TEST_PASSWORD }),
    device: DEVICE,
  });
}

export async function acceptInvite(
  h: Harness,
  email: string,
  role: Persona['role'],
  o: { token?: string; displayName?: string } = {},
): Promise<Persona> {
  const res = await acceptInviteRaw(h, email, o);
  if (res.status !== 200) throw new Error(`accept ${email} failed: ${res.status} ${JSON.stringify(res.body)}`);
  return {
    email,
    userId: res.body.userId,
    role,
    password: TEST_PASSWORD,
    accessToken: res.body.accessToken,
    refreshToken: res.body.refreshToken,
    sessionId: res.body.sessionId,
  };
}

/** Invite (as `inviterToken`) and accept: a brand-new user with the role in the given properties. */
export async function createStaff(
  h: Harness,
  inviterToken: string,
  role: TenantRole,
  propertyIds: string[],
  prefix = role.toLowerCase(),
): Promise<Persona> {
  const email = uniqueEmail(prefix);
  const res = await h.post('/tenant/invitations', inviterToken, { email, role, propertyIds });
  if (res.status !== 201) throw new Error(`invite ${email} failed: ${res.status} ${JSON.stringify(res.body)}`);
  return acceptInvite(h, email, role);
}

export async function provisionTenant(
  h: Harness,
  platformToken: string,
  o: { name: string; plan?: string; adminEmail?: string },
) {
  const adminEmail = o.adminEmail ?? uniqueEmail('tenantadmin');
  const res = await h.post('/platform/tenants', platformToken, {
    legalName: o.name,
    planCode: o.plan ?? 'GROWTH',
    country: 'IN',
    defaultCurrency: 'INR',
    defaultTimezone: 'Asia/Kolkata',
    billingContact: { name: 'Billing Contact', email: 'billing@example.test' },
    firstAdmin: { email: adminEmail },
  });
  if (res.status !== 201) throw new Error(`provision failed: ${res.status} ${JSON.stringify(res.body)}`);
  const admin = await acceptInvite(h, adminEmail, 'TENANT_ADMIN');
  return { tenantId: res.body.tenant.id as string, admin, adminEmail, response: res.body };
}

export async function createProperty(
  h: Harness,
  token: string,
  name: string,
  templateCode: 'RESIDENTIAL_COMMUNITY' | 'CLUBHOUSE_GYM' = 'RESIDENTIAL_COMMUNITY',
): Promise<string> {
  const res = await h.post('/properties', token, {
    templateCode,
    name,
    address: address(`${name} Road`),
    timezone: 'Asia/Kolkata',
    currency: 'INR',
  });
  if (res.status !== 201) throw new Error(`create property failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}

/** A tenant with two properties and one user per role (the demo-seed shape, CLAUDE.md §13). */
export async function buildTenant(
  h: Harness,
  platformToken: string,
  name: string,
  plan = 'ENTERPRISE',
): Promise<TenantWorld> {
  const { tenantId, admin } = await provisionTenant(h, platformToken, { name, plan });
  const tok = admin.accessToken;
  const p1 = await createProperty(h, tok, `${name} Green`);
  const p2 = await createProperty(h, tok, `${name} Club`, 'CLUBHOUSE_GYM');
  const staff = (role: TenantRole, props: string[], prefix: string) => createStaff(h, tok, role, props, prefix);
  return {
    name,
    tenantId,
    p1,
    p2,
    admin,
    pm: await staff('PROPERTY_MANAGER', [p1], 'pm'),
    accountant: await staff('ACCOUNTANT', [p1], 'accountant'),
    frontDesk: await staff('FRONT_DESK', [p1], 'frontdesk'),
    auditor: await staff('AUDITOR', [p1], 'auditor'),
    consumer: await staff('CONSUMER', [p1], 'consumer'),
    pm2: await staff('PROPERTY_MANAGER', [p2], 'pm2'),
    frontDesk2: await staff('FRONT_DESK', [p2], 'frontdesk2'),
  };
}

/** Platform admin + two tenants (Alpha, Beta) fully populated, for isolation suites. */
/**
 * FIXTURE (R68): the suites create many staff users per tenant within an hour; the invitation issuance limit (20 per user, 100 per
 * tenant by default) is not what they test. buildWorld stores the limits at their bounds in both tenants' settings, directly in the
 * row (no version bump, no audit row, so nothing else a suite asserts moves). The limit itself is tested with the defaults
 * (identity-i7-exit.int.test.ts passes `invitationLimits: 'defaults'`).
 */
async function raiseInvitationLimits(h: Harness, tenantId: string): Promise<void> {
  await h.db.superPool.query(
    `UPDATE tenancy.tenant
        SET settings = settings || '{"invitationIssuesPerUserPerHour": 1000, "invitationIssuesPerTenantPerHour": 10000}'::jsonb
      WHERE id = $1`,
    [tenantId],
  );
}

export async function buildWorld(
  h: Harness,
  opts: { readonly invitationLimits?: 'raised' | 'defaults' } = {},
): Promise<World> {
  const pa = await seedPlatformAdmin(h);
  const t = await login(h, pa.email);
  const platformToken = await switchTo(h, t.accessToken, { scope: 'platform' });
  const platform: Persona = {
    email: pa.email,
    userId: pa.userId,
    role: 'PLATFORM_ADMIN',
    password: pa.password,
    accessToken: platformToken,
    refreshToken: t.refreshToken,
    sessionId: t.sessionId,
  };
  const world: World = {
    platform,
    platformToken,
    alpha: await buildTenant(h, platformToken, 'Alpha Estates'),
    beta: await buildTenant(h, platformToken, 'Beta Estates'),
  };
  if (opts.invitationLimits !== 'defaults')
    for (const t of [world.alpha, world.beta]) await raiseInvitationLimits(h, t.tenantId);
  return world;
}

/** Access tokens expire in 15 minutes of (injected) clock time; fixtures sign in again when a test needs a fresh one. */
export async function freshToken(h: Harness, p: Persona): Promise<string> {
  const t = await login(h, p.email, p.password);
  return t.accessToken;
}

export const auditRows = async (h: Harness, where: string, params: unknown[] = []) =>
  (
    await h.db.superPool.query(
      `SELECT id, tenant_id, property_id, actor_user_id, actor_kind, action, entity_type, entity_id, before, after, pii_subject_id, occurred_at
         FROM audit.audit_log WHERE ${where} ORDER BY occurred_at, id`,
      params,
    )
  ).rows as Array<{
    id: string;
    tenant_id: string | null;
    property_id: string | null;
    actor_user_id: string | null;
    actor_kind: string;
    action: string;
    entity_type: string;
    entity_id: string | null;
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    pii_subject_id: string | null;
    occurred_at: Date;
  }>;
