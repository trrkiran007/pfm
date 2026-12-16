/**
 * Demo data (NFR-19, docs/iterations/I1.md, I4.md Seed). Idempotent. Runs through the real use cases (provisioning,
 * invitations, OTP acceptance, property creation, billing set-up) so the seed exercises the same rules as production.
 * Only the platform-admin grant is written directly: no API can grant it. `pnpm db:seed` calls `seedDemo`; the seed
 * test calls it against a throwaway database.
 *
 * DEVELOPMENT CREDENTIALS AND SYNTHETIC DATA ONLY: every account uses DEV_PASSWORD on the reserved .test domain, every
 * name is a placeholder, every mobile is outside the Indian mobile range, every bank code is the reserved TEST code and
 * every tax registration fails the GSTIN check character (CLAUDE.md section 1.14).
 */
import type { CreateAmenityInput, Weekday, WeeklyWindow } from '@propsquare/domain-bookings';
import { newUser, type User } from '@propsquare/domain-identity';
import type { StructureLevel } from '@propsquare/domain-property-registry';
import type { FakeInvitationSender, FakeOtpSender } from '@propsquare/infrastructure-identity';
import { Argon2PasswordHasher, PgIdentityUnitOfWork } from '@propsquare/infrastructure-identity';
import { seedPlatformTemplates } from '@propsquare/infrastructure-communications';
import { SystemClock, UuidV7Generator, type Pool } from '@propsquare/platform';
import type { Actor, TenantRole } from '@propsquare/shared-kernel';
import type { AppServices } from '../src/composition/tokens';

export const DEV_PASSWORD = 'PropSquare-dev-2026!';
const meta = { requestId: 'seed', ip: null, userAgent: 'seed' };
const device = { platform: 'script' as const, name: 'seed' };

const USERS: Array<{ email: string; name: string; role: TenantRole; properties: Array<'green' | 'club'> }> = [
  { email: 'manager@propsquare.test', name: 'Priya Manager', role: 'PROPERTY_MANAGER', properties: ['green', 'club'] },
  { email: 'accountant@propsquare.test', name: 'Arjun Accountant', role: 'ACCOUNTANT', properties: ['green', 'club'] },
  { email: 'frontdesk@propsquare.test', name: 'Farah Frontdesk', role: 'FRONT_DESK', properties: ['green'] },
  { email: 'auditor@propsquare.test', name: 'Anil Auditor', role: 'AUDITOR', properties: ['green', 'club'] },
  { email: 'resident@propsquare.test', name: 'Ravi Resident', role: 'CONSUMER', properties: ['green'] },
];

const address = (line1: string) => ({
  line1,
  city: 'Hyderabad',
  state: 'Telangana',
  postalCode: '500032',
  country: 'IN',
});

// ---- Billing demo (I4 slice 8, E2E-02): synthetic identifiers only ----------------------------------------------------

/** The bank of both collecting entities: a reserved TEST bank code and a visibly fake account (RWA-01, OQ-85). */
export const DEMO_BANK = {
  accountHolderName: 'Demo Estates Trust',
  accountNumber: '000111222333',
  ifsc: 'TEST0DEMO01',
  bankName: 'Synthetic Test Bank',
};

const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** The GSTIN check character of a 14-character prefix (the algorithm the registration number carries). */
function gstinCheckChar(prefix14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const prod = GSTIN_CHARS.indexOf(prefix14[i]!) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(prod / 36) + (prod % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36]!;
}
/** A registration of the GSTIN shape with a WRONG check character, so it can never be a real registration. */
const demoGstin = (prefix14: string): string => prefix14 + (gstinCheckChar(prefix14) === '0' ? '1' : '0');
/**
 * I5 slice 8 (PAY-08, OQ-101; I5.md Seed): the fake gateway credential of each collecting entity. Synthetic test values made
 * for this seed only, valid for nothing but the deterministic fake gateway of local and test runs (PAYMENT_GATEWAY=fake); the
 * secrets are sealed by the credential service and never returned.
 */
const DEMO_GATEWAY = {
  green: {
    keyId: 'rzp_test_SEEDGREEN0001',
    keySecret: 'seed-synthetic-green-key-0001',
    webhookSecret: 'seed-synthetic-green-hook-0001',
  },
  club: {
    keyId: 'rzp_test_SEEDCLUB0001',
    keySecret: 'seed-synthetic-club-key-0001',
    webhookSecret: 'seed-synthetic-club-hook-0001',
  },
} as const;
/** The public key ids the seed writes (the seed test checks them; the secrets are not exported). */
export const DEMO_GATEWAY_KEY_IDS = [DEMO_GATEWAY.green.keyId, DEMO_GATEWAY.club.keyId];

export const GREEN_GSTIN = demoGstin('36TESTG0001G1Z');
export const CLUB_GSTIN = demoGstin('36TESTC0002C1Z');

const GREEN_TOWERS = ['Tower A', 'Tower B'] as const;
const GREEN_FLOORS = 10;
const GREEN_FLATS_PER_FLOOR = 10;
/** Flats of the demo property: tower letter, floor and position give the code; A-101 is the existing demo unit (I1). */
const greenFlats = (): Array<{ code: string; tower: string; typeName: string; areaSqft: number }> => {
  const out: Array<{ code: string; tower: string; typeName: string; areaSqft: number }> = [];
  for (const tower of ['A', 'B'] as const) {
    for (let floor = 1; floor <= GREEN_FLOORS; floor++) {
      for (let pos = 1; pos <= GREEN_FLATS_PER_FLOOR; pos++) {
        const wide = pos > 6;
        out.push({
          code: `${tower}-${floor}${String(pos).padStart(2, '0')}`,
          tower: `Tower ${tower}`,
          typeName: wide ? '3 BHK' : '2 BHK',
          areaSqft: wide ? 1450 : 1050,
        });
      }
    }
  }
  return out;
};
const GREEN_FLAT_COUNT = GREEN_TOWERS.length * GREEN_FLOORS * GREEN_FLATS_PER_FLOOR;
const CLUB_MEMBER_COUNT = 150;

/** A mobile outside the Indian mobile range (+91 then 0), E.164 shaped. */
const demoMobile = (n: number): string => `+91000${String(n).padStart(7, '0')}`;

const MAINTENANCE_HEAD = {
  name: 'Maintenance',
  taxRateBp: 1800,
  hsnSac: '998713',
  ledgerCode: 'GL-4100',
  priority: 100,
};
const MEMBERSHIP_HEAD = { name: 'Membership', taxRateBp: 1800, hsnSac: '998399', ledgerCode: 'GL-4200', priority: 101 };

/** Every identifier the seed writes that has a fixed shape, for the shape checks of the seed test. */
export const DEMO_IDENTIFIERS = {
  gstins: [GREEN_GSTIN, CLUB_GSTIN],
  ifscs: [DEMO_BANK.ifsc],
  mobiles: [
    ...Array.from({ length: GREEN_FLAT_COUNT }, (_, i) => demoMobile(i + 1)),
    ...Array.from({ length: CLUB_MEMBER_COUNT }, (_, i) => demoMobile(1000 + i + 1)),
  ],
  emails: [
    ...greenFlats().map((f) => `owner.${f.code.toLowerCase()}@example.test`),
    ...Array.from({ length: CLUB_MEMBER_COUNT }, (_, i) => `member.${String(i + 1).padStart(4, '0')}@example.test`),
  ],
};

export interface SeedContext {
  readonly services: AppServices;
  /** The application pool, used by identity's unit of work for the operator-seeded users. */
  readonly pool: Pool;
  readonly otp: FakeOtpSender;
  readonly invites: FakeInvitationSender;
  /** Runs a statement as the migrator or the owner: used only for the platform-admin grant (ADR-0012). */
  readonly migrate: (text: string, params?: unknown[]) => Promise<unknown>;
}

export interface DemoSeed {
  readonly tenantId: string;
  readonly greenId: string;
  readonly clubId: string;
}

function must<T>(r: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }, what: string): T {
  if (!r.ok) throw new Error(`${what}: ${r.error.code} ${r.error.message}`);
  return r.value;
}

/** One page of a cursor-paged list (the shape every application list returns). */
interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

/** Every item of a cursor-paged list, read to the last page. */
async function everyItem<T>(fetchPage: (cursor: string | undefined) => Promise<Page<T>>): Promise<readonly T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await fetchPage(cursor);
    out.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return out;
}

/** Idempotent demo data for the development database and the seed test. Returns the ids of the demo tenant and properties. */
export async function seedDemo(ctx: SeedContext): Promise<DemoSeed> {
  const { services: s, pool, otp, invites } = ctx;
  const ids = new UuidV7Generator();
  const clock = new SystemClock();
  const identityUow = new PgIdentityUnitOfWork({ pool, kek: Buffer.alloc(32, 7), ids, clock });

  // 1. Platform admin (operator-seeded, ADR-0012).
  const adminEmail = 'platform.admin@propsquare.test';
  let admin: User | null = await identityUow.run({ tenantId: null }, (tx) =>
    tx.users.findByIdentifier({ kind: 'email', value: adminEmail }),
  );
  if (!admin) {
    admin = {
      ...newUser(ids.next(), { kind: 'email', value: adminEmail }, 'Platform Admin', clock.now()),
      passwordHash: await new Argon2PasswordHasher().hash(DEV_PASSWORD),
    };
    const created = admin;
    await identityUow.run({ tenantId: null }, (tx) => tx.users.insert(created));
  }
  await ctx.migrate('INSERT INTO identity.platform_admin (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [admin.id]);

  // I7 slice 1 (COM-05, COM-15): the platform default templates of every catalogue key and channel (synthetic English) and the
  // WhatsApp mappings on the fake provider, some not approved (OQ-334). Idempotent.
  await seedPlatformTemplates(pool, { ids, clock });

  const signIn = async (email: string): Promise<Actor> => {
    const t = must(await s.auth.loginWithPassword({ email, password: DEV_PASSWORD, device }, meta), `sign in ${email}`);
    const a = await s.identityQueries.resolveActor(t.accessToken);
    if (!a) throw new Error(`resolve ${email}`);
    return a;
  };
  const enter = async (actor: Actor, target: { tenantId?: string; scope?: 'tenant' | 'platform' }) => {
    const sw = must(await s.auth.switchContext(actor, target, meta), 'switch context');
    const a = await s.identityQueries.resolveActor(sw.accessToken);
    if (!a) throw new Error('resolve after switch');
    return a;
  };
  const acceptLatest = async (email: string, name: string) => {
    const inv = [...invites.sent].reverse().find((m) => m.to.value === email);
    if (!inv) throw new Error(`no invitation captured for ${email}`);
    const ch = must(await s.access.requestInvitationOtp(inv.token, meta), 'invitation otp');
    const code = [...otp.sent].reverse().find((m) => m.to.value === email && m.purpose === 'invitation')?.code;
    if (!code) throw new Error(`no code captured for ${email}`);
    must(
      await s.access.accept(
        { token: inv.token, challengeId: ch.challengeId, code, displayName: name, password: DEV_PASSWORD, device },
        meta,
      ),
      `accept ${email}`,
    );
  };

  // 2. Tenant "Demo Estates" with its first tenant admin (ORG-01).
  const platform = await enter(await signIn(adminEmail), { scope: 'platform' });
  const tenants = must(await s.tenancy.listTenants(platform, { limit: 200 }), 'list tenants');
  let tenantId = tenants.items.find((t) => t.legalName === 'Demo Estates')?.id;
  const tenantAdminEmail = 'tenant.admin@propsquare.test';
  if (!tenantId) {
    const r = must(
      await s.tenancy.provisionTenant(
        platform,
        {
          legalName: 'Demo Estates',
          planCode: 'GROWTH',
          country: 'IN',
          defaultCurrency: 'INR',
          defaultTimezone: 'Asia/Kolkata',
          billingContact: { name: 'Demo Billing', email: 'billing@propsquare.test' },
          firstAdmin: { email: tenantAdminEmail },
        },
        meta,
      ),
      'provision',
    );
    tenantId = r.tenant.id;
    must(r.invitation, 'first admin invitation');
    await acceptLatest(tenantAdminEmail, 'Tara Tenantadmin');
  }

  // 3. Properties from the two MVP templates (ORG-03).
  const ta = await enter(await signIn(tenantAdminEmail), { tenantId });
  const props = must(await s.tenancy.listProperties(ta, { limit: 200 }), 'list properties').items;
  const ensure = async (name: string, templateCode: 'RESIDENTIAL_COMMUNITY' | 'CLUBHOUSE_GYM', line1: string) =>
    props.find((p) => p.name === name)?.id ??
    must(
      await s.tenancy.createProperty(
        ta,
        templateCode,
        { name, address: address(line1), timezone: 'Asia/Kolkata', currency: 'INR' },
        meta,
      ),
      `create ${name}`,
    ).id;
  const green = await ensure('Green Meadows', 'RESIDENTIAL_COMMUNITY', '1 Green Meadows Road, Gachibowli');
  const club = await ensure('Meadows Club', 'CLUBHOUSE_GYM', '2 Club Lane, Gachibowli');
  const propertyIds = { green, club };
  const membersOf = (actor: Actor, propertyId: string) =>
    everyItem(async (cursor) =>
      must(await s.residency.listMembers(actor, propertyId, {}, { limit: 200, cursor }, meta), 'list members'),
    );

  // 4. One user per role (invited and accepted through IAM-03/IAM-04).
  for (const u of USERS) {
    const exists = await identityUow.run({ tenantId: null }, (tx) =>
      tx.users.findByIdentifier({ kind: 'email', value: u.email }),
    );
    if (exists) continue;
    must(
      await s.access.invite(
        ta,
        { email: u.email, role: u.role, propertyIds: u.properties.map((p) => propertyIds[p]) },
        meta,
      ),
      `invite ${u.email}`,
    );
    await acceptLatest(u.email, u.name);
  }

  // 4a. Green Meadows structure and flats (I4 slice 8, I4.md Seed): two towers, 200 flats with areas, a primary billing
  //     contact per flat. The 200 include the demo unit A-101 (I1), which is imported here as the tower A flat of
  //     position 1 so the unit exists before the resident joins; the join flow then keeps the resident as its primary.
  const structure = must(await s.registry.getLevels(ta, green, meta), 'read structure levels');
  if (structure.length === 0) {
    const levels: StructureLevel[] = [{ level: 1, name: 'Tower' }];
    must(await s.registry.setLevels(ta, green, levels, meta), 'structure levels');
  }
  const nodes = must(await s.registry.listNodes(ta, green, { parentId: null }, meta), 'list towers');
  for (const name of GREEN_TOWERS) {
    if (!nodes.some((n) => n.node.name === name)) {
      must(await s.registry.createNode(ta, green, { parentId: null, name }, meta), `create ${name}`);
    }
  }
  const flats = greenFlats();
  const typesNow = must(await s.registry.listUnitTypes(ta, green, meta), 'list unit types');
  for (const name of ['2 BHK', '3 BHK']) {
    if (!typesNow.some((x) => x.name === name)) {
      must(await s.registry.createUnitType(ta, green, { name, kind: 'flat' }, meta), `unit type ${name}`);
    }
  }
  const lastFlat = flats[flats.length - 1]!.code;
  const lastFlatThere = must(
    await s.registry.listUnits(ta, green, { code: lastFlat }, { limit: 200 }, meta),
    'find the last flat',
  );
  if (lastFlatThere.items.length === 0) {
    const csv = [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...flats.map((f) => `${f.code},${f.typeName},${f.tower},${f.areaSqft},sqft,,occupied`),
    ].join('\r\n');
    const imported = must(await s.registry.importUnits(ta, green, csv, false, meta), 'import flats');
    if (imported.errors.length > 0) throw new Error(`flat import: ${JSON.stringify(imported.errors)}`);
  }

  // 4b. Green Meadows billing (I4 slice 8): one collecting entity, one charge head at 18 per cent, one fee plan of a
  //     fixed line and a per-square-foot line, assigned to each unit type so every flat resolves to it (BR-BIL-02).
  //     Idempotent: each record is created only when a record of the same name or kind is missing.
  const greenHead = await ensureChargeHead(s, ta, green, MAINTENANCE_HEAD);
  await ensureEntity(s, ta, green, { legalName: 'Demo Estates Maintenance', taxRegistration: GREEN_GSTIN });
  await ensureGatewayCredential(s, ta, green, DEMO_GATEWAY.green);
  const greenPlan = await ensureFeePlan(s, ta, green, {
    name: 'Flat maintenance',
    cycle: 'monthly',
    lines: [
      { kind: 'fixed', chargeHeadId: greenHead, amountMinor: 50000n },
      { kind: 'per_area', chargeHeadId: greenHead, ratePerUnitMinor: 300n, rateUom: 'sqft' },
    ],
  });
  const unitTypes = must(await s.registry.listUnitTypes(ta, green, meta), 'list unit types');
  await ensureAssignments(
    s,
    ta,
    green,
    greenPlan,
    'unit_type',
    unitTypes.filter((x) => x.kind === 'flat').map((x) => x.id),
  );

  // 4c. Green Meadows residents (MEM-05): one primary billing contact per flat, owner occupancy from 2026-01-01.
  //     The resident of A-101 joins through the public flow below (IAM-04), which makes him the primary of his flat.
  const greenMembers = await membersOf(ta, green);
  const residents = flats.filter((f) => f.code !== 'A-101');
  const lastResident = `owner.${lastFlat.toLowerCase()}@example.test`;
  if (!greenMembers.some((m) => m.email === lastResident)) {
    const csv = [
      'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary',
      ...residents.map(
        (f, i) =>
          `Demo Owner ${f.code},${demoMobile(i + 1)},owner.${f.code.toLowerCase()}@example.test,en,,${f.code},owner,2026-01-01,,yes`,
      ),
    ].join('\r\n');
    const imported = must(
      await s.residency.importMembers(ta, green, csv, { dryRun: false, invite: false }, meta),
      'import residents',
    );
    if (imported.errors.length > 0) throw new Error(`resident import: ${JSON.stringify(imported.errors)}`);
  }

  // 4d. The demo resident of A-101 (I1), through the public join flow (IAM-04). Idempotent: skipped once a member has that email.
  const demoUnit = 'A-101';
  const residentEmail = 'resident@propsquare.test';
  const membersNow = await membersOf(ta, green);
  if (!membersNow.some((m) => m.email === residentEmail)) {
    const current = await s.registration.getJoinCode(ta, green, meta);
    const joinCode = current.ok
      ? current.value
      : must(await s.registration.issueJoinCode(ta, green, meta), 'join code');
    const request = must(
      await s.registration.submitJoinRequest(
        await signIn(residentEmail),
        { code: joinCode.code, unitCode: demoUnit, name: 'Ravi Resident', email: residentEmail },
        meta,
      ),
      'join request',
    );
    must(
      await s.registration.approveJoinRequest(
        ta,
        green,
        request.id,
        { version: request.version, occupancyType: 'owner', startDate: '2026-01-01' },
        meta,
      ),
      'approve resident',
    );
  }

  // 4e. Meadows Club (I4 slice 8, E2E-02 second half): 150 members with member numbers and no units, one entity, one
  //     membership plan on the property's members (OQ-64: the property default for members).
  const clubHead = await ensureChargeHead(s, ta, club, MEMBERSHIP_HEAD);
  await ensureEntity(s, ta, club, { legalName: 'Demo Club Trust', taxRegistration: CLUB_GSTIN });
  await ensureGatewayCredential(s, ta, club, DEMO_GATEWAY.club);
  const clubPlan = await ensureFeePlan(s, ta, club, {
    name: 'Club membership',
    cycle: 'monthly',
    lines: [{ kind: 'fixed', chargeHeadId: clubHead, amountMinor: 250000n }],
  });
  await ensureAssignments(s, ta, club, clubPlan, 'property_members', [club]);
  const clubMembers = await membersOf(ta, club);
  const lastMember = `member.${String(CLUB_MEMBER_COUNT).padStart(4, '0')}@example.test`;
  if (!clubMembers.some((m) => m.email === lastMember)) {
    const csv = [
      'name,mobile,email,preferred_language,member_no,unit_code,occupancy_type,start_date,end_date,primary',
      ...Array.from(
        { length: CLUB_MEMBER_COUNT },
        (_, i) =>
          `Demo Member ${String(i + 1).padStart(4, '0')},${demoMobile(1000 + i + 1)},member.${String(i + 1).padStart(4, '0')}@example.test,en,MEM-${String(i + 1).padStart(4, '0')},,,,,`,
      ),
    ].join('\r\n');
    const imported = must(
      await s.residency.importMembers(ta, club, csv, { dryRun: false, invite: false }, meta),
      'import club members',
    );
    if (imported.errors.length > 0) throw new Error(`club member import: ${JSON.stringify(imported.errors)}`);
  }

  // 5. Amenities (I3, AMN-01..08): six synthetic amenities with weekly hours, prices, a policy and one blackout.
  //    Idempotent: an amenity with the same name is kept as it is.
  const ensureAmenity = async (
    propertyId: string,
    input: CreateAmenityInput,
  ): Promise<{ id: string; version: number }> => {
    const existing = must(await s.catalogue.listAmenities(ta, propertyId, { limit: 200 }, meta), 'list amenities');
    const found = existing.items.find((x) => x.name === input.name);
    if (found) return { id: found.id, version: found.version };
    const created = must(await s.catalogue.createAmenity(ta, propertyId, input, meta), `create ${input.name}`);
    return { id: created.id, version: created.version };
  };
  const daily = (opensMinute: number, closesMinute: number): WeeklyWindow[] =>
    ([1, 2, 3, 4, 5, 6, 7] as Weekday[]).map((weekday) => ({
      weekday,
      openMinute: opensMinute,
      closeMinute: closesMinute,
    }));
  const catalogue: Array<{
    propertyId: string;
    input: CreateAmenityInput;
    hours: WeeklyWindow[];
    basis: 'free' | 'per_slot';
    rate: bigint;
    deposit: bigint;
    /** I6 slice 1 (AMN-04, OQ-208): the charge head a paid rule's fee is taxed under. */
    chargeHeadId?: string;
  }> = [
    {
      propertyId: green,
      input: {
        name: 'Party Hall',
        category: 'Party hall',
        mode: 'exclusive',
        slotMinutes: 120,
        bufferMinutes: 30,
        approvalMode: 'staff_approval',
        rulesText: 'Music ends at 22:00.',
      },
      hours: daily(10 * 60, 22 * 60),
      basis: 'per_slot',
      rate: 150_000n,
      deposit: 500_000n,
      // OQ-208: Green Meadows' 18 per cent head (created in 4b, before the amenities).
      chargeHeadId: greenHead,
    },
    {
      propertyId: green,
      input: { name: 'Tennis Court', category: 'Sports court', mode: 'exclusive', slotMinutes: 60, bufferMinutes: 0 },
      hours: daily(6 * 60, 22 * 60),
      basis: 'free',
      rate: 0n,
      deposit: 0n,
    },
    {
      propertyId: green,
      input: {
        name: 'Swimming Pool',
        category: 'Pool',
        mode: 'shared',
        capacity: 20,
        slotMinutes: 60,
        bufferMinutes: 0,
      },
      hours: daily(6 * 60, 20 * 60),
      basis: 'free',
      rate: 0n,
      deposit: 0n,
    },
    {
      propertyId: green,
      input: { name: 'Gym', category: 'Gym', mode: 'shared', capacity: 15, slotMinutes: 60, bufferMinutes: 0 },
      hours: daily(5 * 60, 22 * 60),
      basis: 'free',
      rate: 0n,
      deposit: 0n,
    },
    {
      propertyId: green,
      input: {
        name: 'Guest Room',
        category: 'Clubhouse',
        mode: 'exclusive',
        slotMinutes: 60,
        bufferMinutes: 0,
        approvalMode: 'staff_approval',
      },
      hours: daily(9 * 60, 21 * 60),
      basis: 'free',
      rate: 0n,
      deposit: 0n,
    },
    {
      propertyId: club,
      input: {
        name: 'Club Pool',
        category: 'Pool',
        mode: 'shared',
        capacity: 30,
        slotMinutes: 60,
        bufferMinutes: 0,
        eligibility: { memberOnly: true },
      },
      hours: daily(7 * 60, 21 * 60),
      basis: 'free',
      rate: 0n,
      deposit: 0n,
    },
  ];
  // m10: each write carries the amenity version the previous write returned (the seed runs in order).
  const seededAmenities = new Map<string, string>();
  for (const c of catalogue) {
    const seeded = await ensureAmenity(c.propertyId, c.input);
    seededAmenities.set(c.input.name, seeded.id);
    const hours = must(
      await s.catalogue.setSchedule(ta, c.propertyId, seeded.id, c.hours, seeded.version, meta),
      `hours ${c.input.name}`,
    );
    must(
      await s.catalogue.setPriceRules(
        ta,
        c.propertyId,
        seeded.id,
        {
          basis: c.basis,
          standardMinor: c.rate,
          depositMinor: c.deposit,
          weekendMinor: null,
          peak: null,
          chargeHeadId: c.chargeHeadId ?? null,
        },
        hours.amenityVersion,
        meta,
      ),
      `prices ${c.input.name}`,
    );
  }
  const partyHall = seededAmenities.get('Party Hall')!;
  const partyHallVersion = must(await s.catalogue.getAmenity(ta, green, partyHall, meta), 'read party hall').amenity
    .version;
  must(
    await s.catalogue.setCancellationPolicy(
      ta,
      green,
      partyHall,
      [
        { hoursBefore: 48, refundPercent: 100 },
        { hoursBefore: 24, refundPercent: 50 },
        { hoursBefore: 0, refundPercent: 0 },
      ],
      partyHallVersion,
      meta,
    ),
    'party hall policy',
  );
  const tennis = seededAmenities.get('Tennis Court')!;
  const blackouts = must(await s.catalogue.listBlackouts(ta, green, tennis, meta), 'list blackouts');
  if (blackouts.length === 0) {
    must(
      await s.catalogue.addBlackout(
        ta,
        green,
        tennis,
        {
          startsAt: new Date('2030-01-06T02:30:00Z'),
          endsAt: new Date('2030-01-06T05:30:00Z'),
          reason: 'Annual resurfacing',
        },
        meta,
      ),
      'tennis blackout',
    );
  }

  // 6. Communications (I7 slice 2, I7.md Seed; COM-08, OQ-330): Green Meadows enables in-app, email and WhatsApp; Meadows
  // Club in-app and email only. The demo resident of A-101 grants WhatsApp consent (source seed) and turns WhatsApp on for
  // booking confirmations. Idempotent: a property already set and a resident already consenting are left as they are.
  for (const [property, channels] of [
    [green, ['in_app', 'email', 'whatsapp']],
    [club, ['in_app', 'email']],
  ] as const) {
    const current = must(await s.communications.channelSettings.get(ta, property, meta), 'communication settings');
    if (current.version === 0)
      must(
        await s.communications.channelSettings.put(ta, property, { version: 0, enabledChannels: [...channels] }, meta),
        'set communication settings',
      );
  }
  const residentSwitch = must(
    await s.auth.switchContext(await signIn(residentEmail), { tenantId, propertyId: green }, meta),
    'resident context',
  );
  const resident = await s.identityQueries.resolveActor(residentSwitch.accessToken);
  if (!resident) throw new Error('resolve resident');
  const prefs = must(await s.communications.preferences.get(resident, meta), 'resident preferences');
  if (prefs.recipient.kind !== 'member') throw new Error('the demo resident has no member in Green Meadows');
  // R14 m6: the seed-only instance records the consent with source seed; the API use case has no source parameter.
  const seedPreferences = s.communications.seedPreferences;
  if (!seedPreferences) throw new Error('the seed preferences instance is bound in development and test only');
  if (!prefs.whatsappConsent.granted)
    must(
      await seedPreferences.put(
        resident,
        {
          version: prefs.version,
          changes: [{ type: 'booking_confirmed', channel: 'whatsapp', enabled: true }],
          whatsappConsent: 'grant',
        },
        meta,
      ),
      'resident consent',
    );

  return { tenantId, greenId: green, clubId: club };
}

// ---- helpers for the billing demo (each creates a record only when it is missing) ------------------------------------

async function ensureChargeHead(
  s: AppServices,
  actor: Actor,
  propertyId: string,
  head: { name: string; taxRateBp: number; hsnSac: string; ledgerCode: string; priority: number },
): Promise<string> {
  const heads = await everyItem(async (cursor) =>
    must(
      await s.receivables.catalogue.listChargeHeads(actor, propertyId, { limit: 200, cursor }, meta),
      'list charge heads',
    ),
  );
  const found = heads.find((h) => h.name === head.name);
  if (found) return found.id;
  const created = must(
    await s.receivables.catalogue.createChargeHead(
      actor,
      propertyId,
      {
        name: head.name,
        taxRateBp: head.taxRateBp,
        hsnSac: head.hsnSac,
        ledgerCode: head.ledgerCode,
        allocationPriority: head.priority,
      },
      meta,
    ),
    `charge head ${head.name}`,
  );
  return created.id;
}

async function ensureEntity(
  s: AppServices,
  actor: Actor,
  propertyId: string,
  e: { legalName: string; taxRegistration: string },
): Promise<void> {
  const existing = must(await s.receivables.entities.list(actor, propertyId, meta), 'list entities');
  if (existing.length > 0) return;
  must(
    await s.receivables.entities.create(
      actor,
      propertyId,
      {
        legalName: e.legalName,
        taxRegistration: e.taxRegistration,
        bank: DEMO_BANK,
        idempotency: { key: `seed-entity-${propertyId}`, requestHash: `seed-entity-${propertyId}` },
      },
      meta,
    ),
    `entity ${e.legalName}`,
  );
}

/** PAY-08 (I5 slice 8): the property's entity gets its fake gateway credential once (a configured one is left alone). */
async function ensureGatewayCredential(
  s: AppServices,
  actor: Actor,
  propertyId: string,
  credential: { readonly keyId: string; readonly keySecret: string; readonly webhookSecret: string },
): Promise<void> {
  const entities = must(await s.receivables.entities.list(actor, propertyId, meta), 'list entities');
  for (const entity of entities) {
    const current = must(await s.receivables.gateway.get(actor, propertyId, entity.id, meta), 'gateway credential');
    if (current.configured) continue;
    must(
      await s.receivables.gateway.put(
        actor,
        propertyId,
        entity.id,
        {
          ...credential,
          idempotency: { key: `seed-gateway-${entity.id}`, requestHash: `seed-gateway-${entity.id}` },
        },
        meta,
      ),
      'gateway credential',
    );
  }
}

async function ensureFeePlan(
  s: AppServices,
  actor: Actor,
  propertyId: string,
  plan: {
    name: string;
    cycle: 'monthly';
    lines: Array<
      | { kind: 'fixed'; chargeHeadId: string; amountMinor: bigint }
      | { kind: 'per_area'; chargeHeadId: string; ratePerUnitMinor: bigint; rateUom: 'sqft' }
    >;
  },
): Promise<string> {
  const plans = await everyItem(async (cursor) =>
    must(
      await s.receivables.catalogue.listFeePlans(actor, propertyId, { limit: 200, cursor, withLines: false }, meta),
      'list fee plans',
    ),
  );
  const found = plans.find((p) => p.name === plan.name);
  if (found) return found.id;
  return must(await s.receivables.catalogue.createFeePlan(actor, propertyId, plan, meta), `plan ${plan.name}`).id;
}

async function ensureAssignments(
  s: AppServices,
  actor: Actor,
  propertyId: string,
  feePlanId: string,
  targetType: 'unit_type' | 'property_members',
  targetIds: readonly string[],
): Promise<void> {
  const existing = await everyItem(async (cursor) =>
    must(
      await s.receivables.catalogue.listAssignments(actor, propertyId, { limit: 200, cursor, feePlanId }, meta),
      'list assignments',
    ),
  );
  for (const targetId of targetIds) {
    if (existing.some((a) => a.targetType === targetType && a.targetId === targetId)) continue;
    must(
      await s.receivables.catalogue.createAssignment(actor, propertyId, { feePlanId, targetType, targetId }, meta),
      `assignment ${targetType}`,
    );
  }
}
