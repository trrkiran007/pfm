/**
 * `pnpm db:seed` — demo data (NFR-19, docs/iterations/I1.md). Idempotent. Runs through the real use
 * cases (provisioning, invitations, OTP acceptance, property creation) so the seed exercises the
 * same rules as production. Only the platform-admin grant is written directly: no API can grant it.
 *
 * DEVELOPMENT CREDENTIALS ONLY — every account below uses DEV_PASSWORD on the reserved .test domain.
 */
import type { CreateAmenityInput, Weekday, WeeklyWindow } from '@propsquare/domain-bookings';
import { newUser, type User } from '@propsquare/domain-identity';
import {
  FakeInvitationSender,
  FakeOtpSender,
  Argon2PasswordHasher,
  PgIdentityUnitOfWork,
} from '@propsquare/infrastructure-identity';
import { createLogger, createPool, loadEnv, SystemClock, UuidV7Generator } from '@propsquare/platform';
import type { Actor, TenantRole } from '@propsquare/shared-kernel';
import { buildServices } from '../src/composition/build';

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

function must<T>(r: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }, what: string): T {
  if (!r.ok) throw new Error(`${what}: ${r.error.code} ${r.error.message}`);
  return r.value;
}

function assertLocalTarget(): void {
  const env = process.env.NODE_ENV;
  if (env !== 'development' && env !== 'test')
    throw new Error('refusing to seed: NODE_ENV must be development or test');
  for (const name of ['DATABASE_URL', 'DATABASE_MIGRATOR_URL']) {
    const url = process.env[name];
    if (url && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(url).hostname)) {
      throw new Error(`refusing to seed: ${name} is not a local database`);
    }
  }
}

async function main() {
  assertLocalTarget();
  const env = loadEnv({
    ...process.env,
    DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://ps_app:ps_app_local@localhost:55432/propsquare',
    REDIS_URL: process.env.REDIS_URL ?? 'redis://localhost:56379',
  });
  const migratorUrl =
    process.env.DATABASE_MIGRATOR_URL ?? 'postgres://ps_migrator:ps_migrator_local@localhost:55432/propsquare';
  const logger = createLogger({ service: 'seed', version: '0', level: 'warn' });
  const otp = new FakeOtpSender();
  const invites = new FakeInvitationSender();
  const built = await buildServices({ env, logger, otpSender: otp, invitationSender: invites });
  const { services: s, pool } = built;
  const ids = new UuidV7Generator();
  const clock = new SystemClock();
  const identityUow = new PgIdentityUnitOfWork({ pool, kek: Buffer.alloc(32, 7), ids, clock });
  const migrator = createPool({ connectionString: migratorUrl, max: 1 });

  try {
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
    await migrator.query('INSERT INTO identity.platform_admin (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [
      admin.id,
    ]);

    const signIn = async (email: string): Promise<Actor> => {
      const t = must(
        await s.auth.loginWithPassword({ email, password: DEV_PASSWORD, device }, meta),
        `sign in ${email}`,
      );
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

    // 4a. A unit in Green Meadows with the seeded resident living in it, so the booking journeys work (BKG-03, BKG-06).
    //     Uses the public join flow (IAM-04). Idempotent: skipped once the property has the demo unit's resident.
    const demoUnit = 'A-101';
    const members = must(await s.residency.listMembers(ta, green, {}, { limit: 200 }, meta), 'list members');
    const residentEmail = 'resident@propsquare.test';
    if (!members.items.some((m) => m.email === residentEmail)) {
      const units = must(await s.registry.listUnits(ta, green, { code: demoUnit }, { limit: 200 }, meta), 'list units');
      if (!units.items.some((u) => u.code === demoUnit)) {
        const types = must(await s.registry.listUnitTypes(ta, green, meta), 'list unit types');
        const type =
          types.find((x) => x.kind === 'flat') ??
          must(await s.registry.createUnitType(ta, green, { name: 'Demo flat', kind: 'flat' }, meta), 'unit type');
        must(
          await s.registry.createUnitRecord(
            ta,
            green,
            { code: demoUnit, unitTypeId: type.id, structureNodeId: null, status: 'occupied' },
            meta,
          ),
          'demo unit',
        );
      }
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
          { basis: c.basis, standardMinor: c.rate, depositMinor: c.deposit, weekendMinor: null, peak: null },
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

    process.stdout.write(
      [
        'Seed complete (development only).',
        `  tenant   Demo Estates ${tenantId}`,
        `  property Green Meadows ${green}`,
        `  property Meadows Club  ${club}`,
        `  users    ${[adminEmail, tenantAdminEmail, ...USERS.map((u) => u.email)].join(', ')}`,
        '  password see DEV_PASSWORD in apps/api/scripts/seed.ts',
        '',
      ].join('\n'),
    );
  } finally {
    await migrator.end();
    await pool.end();
  }
}

main().catch((e: unknown) => {
  process.stderr.write(`seed failed: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
