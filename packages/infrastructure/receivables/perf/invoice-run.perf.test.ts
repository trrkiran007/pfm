import { UuidV7Generator } from '@propsquare/platform';
import { InvoiceRunPoster, InvoiceRunService } from '@propsquare/application-receivables';
import type { LocalDate } from '@propsquare/shared-kernel';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDb, type TestDb } from '../test/support/db';
import { makeWorld, value } from '../test/support/world';

/**
 * NFR-02 harness skeleton (I4 slice 5, CLAUDE.md section 13): a recurring run of 5,000 units, previewed, posted and posted
 * by the poster in batches, with a resume variant that stops the poster after the first batches and resumes it. The target
 * is under ten minutes; the timings are printed, not asserted. This is not a gate: run it on purpose with
 * `pnpm --filter @propsquare/infrastructure-receivables test:perf`.
 */
const UNITS = Number(process.env.PERF_UNITS ?? 5000);
const BATCH = 100;
let db: TestDb;
const ids = new UuidV7Generator();
const PERIOD = '2026-12-01' as LocalDate;

beforeAll(async () => {
  db = await startDb();
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

const ms = (start: number) => Math.round(performance.now() - start);

describe('NFR-02 perf: a 5,000-unit recurring run (skeleton, timings printed)', () => {
  it(
    'NFR-02: preview, post and the poster for every unit, then the resume variant',
    async () => {
      const w = makeWorld(db, '2026-12-02T10:00:00');
      const property = w.property();
      await w.create(property);
      const head = ids.next();
      await db.superPool.query(
        `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, hsn_sac, ledger_code, allocation_priority)
         VALUES ($1,$2,$3,'Maintenance',1800,'9963','MAINT',1)`,
        [head, w.tenant, property],
      );
      const plan = ids.next();
      await db.superPool.query(
        `INSERT INTO receivables.fee_plan (id, tenant_id, property_id, name, cycle) VALUES ($1,$2,$3,'Standard','monthly')`,
        [plan, w.tenant, property],
      );
      await db.superPool.query(
        `INSERT INTO receivables.fee_plan_line (id, tenant_id, property_id, fee_plan_id, sort_order, charge_head_id, kind, amount_minor)
         VALUES ($1,$2,$3,$4,1,$5,'fixed',100000)`,
        [ids.next(), w.tenant, property, plan, head],
      );
      const units = Array.from({ length: UNITS }, () => ids.next());
      for (const id of units)
        w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id, status: 'vacant' });
      await db.superPool.query(
        `INSERT INTO receivables.fee_plan_assignment (id, tenant_id, property_id, fee_plan_id, target_type, target_id)
         SELECT gen_random_uuid(), $1, $2, $3, 'unit', u FROM unnest($4::uuid[]) AS u`,
        [w.tenant, property, plan, units],
      );
      const current = value(await w.svc.settings.get(w.admin, property, w.meta));
      value(await w.svc.settings.update(w.admin, property, { batchSize: BATCH }, current.version, w.meta));

      const service = new InvoiceRunService(w.deps);
      let t = performance.now();
      const preview = value(
        await service.preview(
          w.admin,
          property,
          { kind: 'recurring', period: PERIOD },
          { key: ids.next(), requestHash: 'h' },
          w.meta,
        ),
      );
      console.log(`PERF preview ${UNITS} units: ${ms(t)} ms`);
      expect(preview.body.counts.ready).toBe(UNITS);

      t = performance.now();
      value(
        await service.post(
          w.admin,
          property,
          preview.body.id,
          preview.body.version,
          { key: ids.next(), requestHash: 'p' },
          w.meta,
        ),
      );
      console.log(`PERF post request: ${ms(t)} ms`);

      t = performance.now();
      const outcome = await new InvoiceRunPoster(w.deps).postRequested({
        tenantId: w.tenant,
        propertyId: property,
        runId: preview.body.id,
        eventId: ids.next(),
        requestedBy: w.admin.userId,
        requestId: ids.next(),
      });
      console.log(`PERF poster ${UNITS} units in batches of ${BATCH}: ${ms(t)} ms (${outcome.invoices} invoices)`);
      expect(outcome.invoices).toBe(UNITS);
    },
    60 * 60 * 1000,
  );

  it(
    'NFR-02 resume variant: the poster stops after 10 batches and a second delivery completes the run with no duplicate',
    async () => {
      const w = makeWorld(db, '2026-12-02T10:00:00');
      const property = w.property();
      await w.create(property);
      const head = ids.next();
      await db.superPool.query(
        `INSERT INTO receivables.charge_head (id, tenant_id, property_id, name, tax_rate_bp, hsn_sac, ledger_code, allocation_priority)
         VALUES ($1,$2,$3,'Maintenance',1800,'9963','MAINT',1)`,
        [head, w.tenant, property],
      );
      const plan = ids.next();
      await db.superPool.query(
        `INSERT INTO receivables.fee_plan (id, tenant_id, property_id, name, cycle) VALUES ($1,$2,$3,'Standard','monthly')`,
        [plan, w.tenant, property],
      );
      await db.superPool.query(
        `INSERT INTO receivables.fee_plan_line (id, tenant_id, property_id, fee_plan_id, sort_order, charge_head_id, kind, amount_minor)
         VALUES ($1,$2,$3,$4,1,$5,'fixed',100000)`,
        [ids.next(), w.tenant, property, plan, head],
      );
      const units = Array.from({ length: UNITS }, () => ids.next());
      for (const id of units)
        w.parties.unitRows.push({ tenantId: w.tenant, propertyId: property, id, status: 'vacant' });
      await db.superPool.query(
        `INSERT INTO receivables.fee_plan_assignment (id, tenant_id, property_id, fee_plan_id, target_type, target_id)
         SELECT gen_random_uuid(), $1, $2, $3, 'unit', u FROM unnest($4::uuid[]) AS u`,
        [w.tenant, property, plan, units],
      );
      const current = value(await w.svc.settings.get(w.admin, property, w.meta));
      value(await w.svc.settings.update(w.admin, property, { batchSize: BATCH }, current.version, w.meta));
      const service = new InvoiceRunService(w.deps);
      const preview = value(
        await service.preview(
          w.admin,
          property,
          { kind: 'recurring', period: PERIOD },
          { key: ids.next(), requestHash: 'h' },
          w.meta,
        ),
      );
      value(
        await service.post(
          w.admin,
          property,
          preview.body.id,
          preview.body.version,
          { key: ids.next(), requestHash: 'p' },
          w.meta,
        ),
      );
      const job = {
        tenantId: w.tenant,
        propertyId: property,
        runId: preview.body.id,
        requestedBy: w.admin.userId,
        requestId: ids.next(),
      };
      // The first delivery stops before the eleventh batch's transaction opens (a crash between batches).
      let calls = 0;
      const real = w.deps.uow;
      const stopping = {
        ...w.deps,
        uow: {
          ...real,
          snapshot: real.snapshot.bind(real),
          storedIdempotency: real.storedIdempotency.bind(real),
          run: (scope: Parameters<typeof real.run>[0], fn: Parameters<typeof real.run>[1]) => {
            calls += 1;
            if (calls === 11) return Promise.reject(new Error('stopped for the resume variant'));
            return real.run(scope, fn);
          },
        },
      };
      let t = performance.now();
      await expect(new InvoiceRunPoster(stopping).postRequested({ ...job, eventId: ids.next() })).rejects.toThrow(
        /resume variant/,
      );
      console.log(`PERF first delivery, 10 batches: ${ms(t)} ms`);
      t = performance.now();
      const resumed = await new InvoiceRunPoster(w.deps).postRequested({ ...job, eventId: ids.next() });
      console.log(`PERF resume, remaining batches: ${ms(t)} ms (${resumed.invoices} invoices)`);
      const [{ n }] = (
        await db.superPool.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM receivables.invoice WHERE run_id = $1`,
          [preview.body.id],
        )
      ).rows;
      expect(Number(n)).toBe(UNITS);
    },
    60 * 60 * 1000,
  );
});
