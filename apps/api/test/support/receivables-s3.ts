import { expect } from 'vitest';
import type { Harness } from './harness';
import { allItems, expectStatus, generateFlats, generateSpaces, node, setLevels, unitType } from './registry';
import { BANK, LINE, newGstin, newKey, postInvoice, sql, unitBody } from './receivables-s2';
import { address } from './world';

/**
 * I4 slice 3 fixtures (BIL-11, BIL-12, OQ-62, OQ-74): a property whose units carry any status and a parking type, the
 * opening-balance import in its two modes, and the credit reversal. Money assertions read the database as superuser.
 */
export { LINE, newKey, postInvoice, sql, unitBody, BANK };

export interface OpeningFixture {
  readonly id: string;
  readonly units: Record<string, string>;
  readonly entityId: string;
}

export interface UnitSpec {
  readonly code: string;
  readonly status: 'vacant' | 'occupied' | 'blocked';
  readonly parking?: boolean;
}

/** A property with flats and parking spaces of the given statuses, and one collecting entity with no tax registration. */
export async function makeOpeningProperty(
  h: Harness,
  token: string,
  name: string,
  units: readonly UnitSpec[],
  o: { taxRegistration?: string | null } = {},
): Promise<OpeningFixture> {
  const res = await h.post('/properties', token, {
    templateCode: 'RESIDENTIAL_COMMUNITY',
    name: `${name} ${h.ids.next().slice(-6)}`,
    address: address(`${name} Road`),
    timezone: 'Asia/Kolkata',
    currency: 'INR',
  });
  const id = (await expectStatus(res, 201)).id as string;
  await setLevels(h, id, token);
  const tower = await node(h, id, token, { name: 'Tower Q' });
  const flatType = await unitType(h, id, token, 'Flat', 'flat');
  const parkType = await unitType(h, id, token, 'Parking', 'parking');
  // The basement floor must exist under the tower before parking spaces can be generated on it (PRP-10).
  if (units.some((u) => u.parking)) await generateFlats(h, id, token, tower.id, flatType.id as string, 'B1..1', 1);
  // Parking spaces come from the generator (PRK), never from the unit import; the flats come from the import.
  const flats = units.filter((u) => !u.parking);
  const parking = units.filter((u) => u.parking);
  const csv =
    [
      'code,unitType,structurePath,area,areaUom,bedrooms,status',
      ...flats.map((u) => `${u.code},Flat,Tower Q,,,,${u.status}`),
    ].join('\r\n') + '\r\n';
  expect(
    (
      await h
        .req('post', `/properties/${id}/units/import`, { token, headers: { 'content-type': 'text/csv' } })
        .send(csv)
    ).status,
  ).toBe(200);
  const byCode: Record<string, string> = {};
  for (const u of await allItems(h, `/properties/${id}/units`, token)) byCode[u.code as string] = u.id as string;
  if (parking.length > 0) {
    await generateSpaces(h, id, token, {
      towerNodeIds: [tower.id],
      levels: 'B1..B1',
      unitTypeId: parkType.id,
      pattern: 'P{tower}-{floor}{nn}',
      positionsPerLevel: parking.length,
    });
    // The k-th generated space answers to the k-th parking code of the fixture (positions are generated in order).
    const spaces = (await allItems(h, `/properties/${id}/parking/spaces`, token)).sort((x, y) =>
      String(x.code).localeCompare(String(y.code)),
    );
    parking.forEach((u, k) => {
      byCode[u.code] = spaces[k]!.unitId as string;
    });
  }
  const entity = await expectStatus(
    await h.req('post', `/properties/${id}/collecting-entities`, {
      token,
      body: {
        legalName: 'Opening Slice Three Trust',
        taxRegistration: o.taxRegistration === undefined ? newGstin() : o.taxRegistration,
        bank: BANK,
      },
      headers: { 'Idempotency-Key': newKey(h) },
    }),
    201,
  );
  return { id, units: byCode, entityId: entity.id as string };
}

/** The opening CSV: header `kind,unitId,memberId,amountMinor,date`, one row per array of cells. */
export const OPENING_HEADER = 'kind,unitId,memberId,amountMinor,date';
export const openingCsv = (rows: readonly (readonly string[])[]): string =>
  [OPENING_HEADER, ...rows.map((r) => r.join(','))].join('\r\n') + '\r\n';

export const importPath = (propertyId: string, dryRun: boolean) =>
  `/properties/${propertyId}/opening-balances/import?dryRun=${dryRun ? 'true' : 'false'}`;

/** Raw text/csv request; a commit carries an Idempotency-Key (it creates money), a dry run does not. */
export function importCsv(
  h: Harness,
  token: string,
  propertyId: string,
  csv: string,
  o: { dryRun?: boolean; idem?: string } = {},
) {
  const headers: Record<string, string> = { 'content-type': 'text/csv' };
  if (!o.dryRun) headers['Idempotency-Key'] = o.idem ?? newKey(h);
  return h.req('post', importPath(propertyId, o.dryRun === true), { token, headers }).send(csv);
}

export const reverseCredit = (
  h: Harness,
  token: string,
  propertyId: string,
  applicationId: string,
  body: unknown,
  idem = newKey(h),
) =>
  h.req('post', `/properties/${propertyId}/credit-applications/${applicationId}/reverse`, {
    token,
    body,
    headers: { 'Idempotency-Key': idem },
  });

/** A row of the account of a unit (or member) in a property. */
export const accountOf = async (h: Harness, propertyId: string, unitId: string) =>
  (
    await sql<{ id: string; balance: string; advance: string }>(
      h,
      `SELECT id, balance_minor::text AS balance, advance_balance_minor::text AS advance
         FROM receivables.billable_account WHERE property_id = $1 AND unit_id = $2`,
      [propertyId, unitId],
    )
  )[0];

/** Every credit lot and what it still holds (original less net applications). */
export const lotsOf = (h: Harness, accountId: string) =>
  sql<{ id: string; credit_on: string; original: string; remaining: string }>(
    h,
    `SELECT l.id, l.credit_on::text AS credit_on, l.original_minor::text AS original,
            (l.original_minor - COALESCE(SUM(a.amount_minor), 0))::text AS remaining
       FROM receivables.advance_credit l
       LEFT JOIN receivables.credit_application a ON a.lot_id = l.id
      WHERE l.account_id = $1 GROUP BY l.id ORDER BY l.credit_on, l.id`,
    [accountId],
  );

/** Counts that a dry run must leave unchanged except for its import record. */
export async function financialCounts(h: Harness, propertyId: string) {
  const [row] = await sql<Record<string, string>>(
    h,
    `SELECT (SELECT count(*) FROM receivables.invoice WHERE property_id = $1)::text AS invoices,
            (SELECT count(*) FROM receivables.advance_credit WHERE property_id = $1)::text AS lots,
            (SELECT count(*) FROM receivables.ledger_entry WHERE property_id = $1)::text AS ledger,
            (SELECT count(*) FROM receivables.billable_account WHERE property_id = $1)::text AS accounts,
            (SELECT count(*) FROM receivables.credit_application WHERE property_id = $1)::text AS applications,
            (SELECT count(*) FROM receivables.number_series WHERE property_id = $1)::text AS series,
            (SELECT count(*) FROM receivables.opening_import WHERE property_id = $1)::text AS imports`,
    [propertyId],
  );
  return row!;
}

/** Stored rows of the access-denial log for one action on this property (BR-ACC-01: exactly one per denied attempt). */
export const denialRows = (h: Harness, entityId: string) =>
  sql<{ n: string }>(
    h,
    `SELECT count(*)::text AS n FROM audit.audit_log WHERE action = 'access.denied' AND entity_id = $1`,
    [entityId],
  );
