import type { Body } from './support/registry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './support/harness';
import { cancelInvoice, makeProperty, newKey, postInvoice, sql } from './support/receivables-s2';
import {
  financialCounts,
  importCsv,
  importPath,
  makeOpeningProperty,
  OPENING_HEADER,
  openingCsv,
  type OpeningFixture,
} from './support/receivables-s3';
import { documentedCodes, expectCreditIdentities, expectDocumented, expectShape } from './support/receivables-qa-s3';
import { auditRows, buildWorld, createStaff, freshToken, type TenantWorld } from './support/world';

/**
 * Independent contract-tester suite, I4 slice 3, opening import (BIL-11, OQ-02, OQ-74, BR-MNY-01, BR-MNY-04, BR-MNY-05,
 * BR-PRK-08, BR-ACC-01, API-08, NFR-08). Expectations come from CLAUDE.md sections 7, 8, 12 and 13, I4.md and the owner
 * rulings, read back from PostgreSQL and the generated OpenAPI document, never from the code under test.
 * Tests named QA-DEFECT fail today on purpose: each comment says what is wrong.
 */
let h: Harness;
let a: TenantWorld;
let b: TenantWorld;
let token: string;
const IST = '2026-11-23T10:00:00+05:30';
const D = '2026-01-15';
const MAX = '9007199254740991';

async function at(iso: string): Promise<void> {
  h.clock.advanceMs(Date.parse(iso) - h.clock.now().getTime());
  token = await freshToken(h, a.admin);
}

let P: OpeningFixture;
let Q: OpeningFixture;
const codes = Array.from({ length: 14 }, (_, i) => ({ code: `U-${i}`, status: 'vacant' as const }));
beforeAll(async () => {
  h = await startHarness();
  const w = await buildWorld(h);
  a = w.alpha;
  b = w.beta;
  await at(IST);
  P = await makeOpeningProperty(h, token, 'QA Import', codes);
  Q = await makeOpeningProperty(h, token, 'QA Import Other', [{ code: 'Z-1', status: 'vacant' }]);
}, 600_000);
afterAll(async () => {
  await h?.close();
});

const u = (i: number) => P.units[`U-${i}`]!;
const dry = (csv: string, contentType = 'text/csv', property = P.id) =>
  h.req('post', importPath(property, true), { token, headers: { 'content-type': contentType } }).send(csv);
const row = (r: { body: Body }, n: number) => (r.body.rows as Body[]).find((x) => x.row === n);

describe('BIL-11 CSV shape: refusals are 4xx with a stable documented code, never a 500', () => {
  it('BIL-11: a BOM, LF endings, spaces around cells and a charset parameter are accepted as the same file', async () => {
    const plain = await dry(openingCsv([['due', u(0), '', '100', D]]));
    const bom = await dry('﻿' + openingCsv([['due', u(0), '', '100', D]]));
    const lf = await dry(`${OPENING_HEADER}\n due , ${u(0)} ,, 100 , ${D}\n`);
    const charset = await dry(openingCsv([['due', u(0), '', '100', D]]), 'text/csv; charset=utf-8');
    for (const r of [plain, bom, lf, charset]) {
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.rows).toEqual([expect.objectContaining({ row: 1, status: 'valid' })]);
    }
  });

  it('BIL-11: columns in another order are read by name; a quoted cell is unquoted', async () => {
    const res = await dry(`"date","amountMinor","memberId","unitId","kind"\r\n"${D}","100","","${u(0)}","due"\r\n`);
    expect(res.status).toBe(201);
    expect(row(res, 1)).toMatchObject({ status: 'valid', kind: 'due' });
  });

  it('BIL-11: an empty body, a blank body, a wrong header, a missing, extra or duplicate column are 400 VALIDATION_FAILED and write nothing', async () => {
    const before = await financialCounts(h, P.id);
    const bad: Record<string, string> = {
      empty: '',
      blank: '  \r\n',
      lower: `Kind,unitId,memberId,amountMinor,date\r\ndue,${u(0)},,100,${D}\r\n`,
      extra: `${OPENING_HEADER},note\r\ndue,${u(0)},,100,${D},x\r\n`,
      missing: `kind,unitId,amountMinor,date\r\ndue,${u(0)},100,${D}\r\n`,
      duplicate: `kind,unitId,unitId,amountMinor,date\r\ndue,${u(0)},${u(0)},100,${D}\r\n`,
      unterminated: `${OPENING_HEADER}\r\ndue,"${u(0)},,100,${D}\r\n`,
      emptyColumnName: `kind,,memberId,amountMinor,date\r\ndue,${u(0)},,100,${D}\r\n`,
    };
    for (const [name, csv] of Object.entries(bad)) {
      const res = await dry(csv);
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(400);
      expect(res.body.error.code, name).toBe('VALIDATION_FAILED');
      expect(res.body.error.requestId, name).toMatch(/^[0-9a-f-]{36}$/);
      expectDocumented('importOpeningBalances', res, name);
    }
    expect(await financialCounts(h, P.id)).toEqual(before);
  });

  it('BIL-11: a body that is not text/csv (JSON, text/plain, octet-stream, no type) is 400 VALIDATION_FAILED', async () => {
    const csv = openingCsv([['due', u(0), '', '100', D]]);
    for (const type of ['application/json', 'text/plain', 'application/octet-stream']) {
      const res = await h
        .req('post', importPath(P.id, true), { token, headers: { 'content-type': type } })
        .send(Buffer.from(type === 'application/json' ? JSON.stringify({ csv }) : csv));
      expect(res.status, type).toBe(400);
      expect(res.body.error.code, type).toBe('VALIDATION_FAILED');
    }
    const none = await h.req('post', importPath(P.id, true), { token }).send(Buffer.from(csv));
    expect(none.status).toBe(400);
  });

  it('BIL-11: a body over 2 MB is 413 PAYLOAD_TOO_LARGE with a request id, and 10001 rows is 400', async () => {
    const line = `due,${u(0)},,100,${D}\r\n`;
    const big = await dry(OPENING_HEADER + '\r\n' + line.repeat(60_000));
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expectDocumented('importOpeningBalances', big, '2 MB');
    const many = await dry(OPENING_HEADER + '\r\n' + line.repeat(10_001));
    expect(many.status).toBe(400);
    expect(many.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('QA-DEFECT API-02: the 413 error envelope carries a real request id, not the literal "unknown"', async () => {
    // CLAUDE.md section 8: the envelope is { code, message, details, requestId }. The body-size refusal is raised before the
    // request id middleware, so requestId is the string "unknown", which no log line can be matched to.
    const big = await dry(OPENING_HEADER + '\r\n' + `due,${u(0)},,100,${D}\r\n`.repeat(60_000));
    expect(big.status).toBe(413);
    expect(big.body.error.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('BIL-11: dryRun other than true or false is 400; a NUL byte in a cell is a row fault, not a 500', async () => {
    for (const v of ['maybe', 'TRUE', '1', '']) {
      const res = await h
        .req('post', `/properties/${P.id}/opening-balances/import?dryRun=${v}`, {
          token,
          headers: { 'content-type': 'text/csv' },
        })
        .send(openingCsv([['due', u(0), '', '100', D]]));
      expect(res.status, `dryRun=${v}`).toBe(400);
    }
    const nul = await dry(openingCsv([['due', u(0), '', '1\u00000', D]]));
    expect(nul.status).toBe(201);
    expect(row(nul, 1)).toMatchObject({ status: 'rejected', field: 'amountMinor', code: 'INVALID_VALUE' });
  });
});

describe('BIL-11 amount and date cells: a refusal names the row, the field and a stable code', () => {
  const amounts: Record<string, string> = {
    '100.50': 'INVALID_VALUE',
    '-5': 'INVALID_VALUE',
    '0': 'INVALID_VALUE',
    '007': 'INVALID_VALUE',
    '+100': 'INVALID_VALUE',
    '1e3': 'INVALID_VALUE',
    '0x10': 'INVALID_VALUE',
    '१००': 'INVALID_VALUE',
    '１００': 'INVALID_VALUE',
    '٣': 'INVALID_VALUE',
    '': 'INVALID_VALUE',
    '9007199254740992': 'AMOUNT_OUT_OF_RANGE',
    '99999999999999999999999999': 'AMOUNT_OUT_OF_RANGE',
  };
  it.each(Object.entries(amounts))('BIL-11: amount %j is rejected at amountMinor with %s', async (amount, code) => {
    const res = await dry(openingCsv([['due', u(0), '', amount, D]]));
    expect(res.status).toBe(201);
    expect(row(res, 1)).toMatchObject({ status: 'rejected', field: 'amountMinor', code });
    expect(res.body.loadedTotalMinor).toBe(0);
  });

  it('BR-MNY-01: the largest accepted amount, 2^53-1 paise, is valid and comes back as an exact integer', async () => {
    const res = await dry(openingCsv([['due', u(0), '', MAX, D]]));
    expect(row(res, 1)).toMatchObject({ status: 'valid' });
    expect(res.body.loadedTotalMinor).toBe(Number(MAX));
  });

  const dates: Record<string, boolean> = {
    '2026-13-01': false,
    '2026-02-29': false,
    '2026-00-10': false,
    '2026-01-00': false,
    '2026-04-31': false,
    '0000-01-01': false,
    '10000-01-01': false,
    '26-01-01': false,
    '2026-1-1': false,
    '2026/01/15': false,
    '2026-01-15T00:00:00Z': false,
    '２０２６-01-15': false,
    '': false,
    '2028-02-29': true,
    '1990-04-01': true,
  };
  it.each(Object.entries(dates))('BIL-11: date %j valid=%s', async (date, valid) => {
    const res = await dry(openingCsv([['due', u(0), '', '100', date]]));
    expect(res.status).toBe(201);
    if (valid) expect(row(res, 1)).toMatchObject({ status: 'valid' });
    else expect(row(res, 1)).toMatchObject({ status: 'rejected', field: 'date', code: 'INVALID_DATE' });
  });

  it('BIL-11: a row names the first fault in column order, and the row number counts data rows with blank lines skipped', async () => {
    const res = await dry(
      `${OPENING_HEADER}\r\n\r\ndue,${u(0)},,100,${D}\r\n\r\n\r\nbogus,${u(1)},,abc,2026-99-99\r\n,${u(2)},,100,${D}\r\n`,
    );
    expect(res.status).toBe(201);
    expect(res.body.rows).toEqual([
      expect.objectContaining({ row: 1, status: 'valid' }),
      expect.objectContaining({ row: 2, status: 'rejected', field: 'kind', code: 'INVALID_KIND' }),
      expect.objectContaining({ row: 3, status: 'rejected', field: 'kind', code: 'INVALID_KIND' }),
    ]);
  });

  it('BIL-11: a unit given as an unknown id, an id of another property, another tenant, upper case or not a UUID is a row fault', async () => {
    const other = await dry(openingCsv([['due', Q.units['Z-1']!, '', '100', D]]));
    expect(row(other, 1)).toMatchObject({ status: 'rejected', field: 'unitId', code: 'UNIT_NOT_FOUND' });
    const unknown = await dry(openingCsv([['due', h.ids.next(), '', '100', D]]));
    expect(row(unknown, 1)).toMatchObject({ status: 'rejected', field: 'unitId', code: 'UNIT_NOT_FOUND' });
    const notUuid = await dry(openingCsv([['due', 'U-0', '', '100', D]]));
    expect(row(notUuid, 1)).toMatchObject({ status: 'rejected', field: 'unitId', code: 'INVALID_VALUE' });
    const both = await dry(openingCsv([['due', u(0), h.ids.next(), '100', D]]));
    expect(row(both, 1)).toMatchObject({ status: 'rejected', field: 'unitId', code: 'ONE_PARTY' });
    const memberOnly = await dry(openingCsv([['due', '', h.ids.next(), '100', D]]));
    expect(row(memberOnly, 1)).toMatchObject({ status: 'rejected', field: 'memberId', code: 'MEMBER_NOT_BILLABLE' });
    // A unit of another tenant is indistinguishable from one that does not exist: nothing about it is revealed.
    const foreignUnit = await dry(openingCsv([['due', h.ids.next(), '', '100', D]]));
    expect(row(foreignUnit, 1).code).toBe(row(other, 1).code);
  });

  it('BIL-11: a member of another property of the same tenant is MEMBER_NOT_BILLABLE', async () => {
    const mine = await h.post(`/properties/${P.id}/members`, token, {
      name: 'Qa Import Member',
      mobile: '+919800000881',
    });
    const theirs = await h.post(`/properties/${Q.id}/members`, token, {
      name: 'Qa Other Member',
      mobile: '+919800000882',
    });
    const res = await dry(
      openingCsv([
        ['due', '', mine.body.id, '100', D],
        ['advance', '', theirs.body.id, '100', D],
      ]),
    );
    expect(res.body.rows).toEqual([
      expect.objectContaining({ row: 1, status: 'valid' }),
      expect.objectContaining({ row: 2, status: 'rejected', field: 'memberId', code: 'MEMBER_NOT_BILLABLE' }),
    ]);
  });

  it('QA-DEFECT BIL-11: a unit id written in upper case is the same unit (UUIDs are case-insensitive), not UNIT_NOT_FOUND', async () => {
    // The row validator accepts an upper-case UUID (UUID_RE has the i flag) but the lookup compares text, so an existing
    // unit is reported as not found. Expected: the row is valid.
    const res = await dry(openingCsv([['due', u(0).toUpperCase(), '', '100', D]]));
    expect(row(res, 1)).toMatchObject({ status: 'valid' });
  });
});

describe('BIL-11 dry run and commit give the same row verdicts (OQ-74: same validation)', () => {
  it('BIL-11: one mixed file, dry run then commit on one property, has the same verdict per row', async () => {
    const R = await makeOpeningProperty(h, token, 'QA Equivalence', [
      { code: 'E-1', status: 'vacant' },
      { code: 'E-2', status: 'occupied' },
      { code: 'E-3', status: 'blocked' },
      { code: 'E-4', status: 'vacant' },
      { code: 'PK-1', status: 'vacant', parking: true },
    ]);
    const m = await h.post(`/properties/${R.id}/members`, token, {
      name: 'Qa Equivalence Member',
      mobile: '+919800000883',
    });
    const csv = openingCsv([
      ['due', R.units['E-1']!, '', '100', D],
      ['advance', R.units['E-2']!, '', '200', D],
      ['due', R.units['E-3']!, '', '300', D],
      ['due', R.units['PK-1']!, '', '400', D],
      ['advance', R.units['PK-1']!, '', '400', D],
      ['due', h.ids.next(), '', '500', D],
      ['due', R.units['E-4']!, '', '5.5', D],
      ['due', R.units['E-4']!, '', '600', '2026-02-30'],
      ['due', '', m.body.id, '700', D],
      ['due', '', h.ids.next(), '800', D],
      ['bogus', R.units['E-4']!, '', '900', D],
      ['due', R.units['E-1']!, '', '100', D],
    ]);
    const d = await importCsv(h, token, R.id, csv, { dryRun: true });
    const c = await importCsv(h, token, R.id, csv);
    expect(d.status).toBe(201);
    expect(c.status).toBe(201);
    const verdict = (r: { body: Body }) =>
      (r.body.rows as Body[]).map((x) => ({
        row: x.row,
        ok: x.status !== 'rejected',
        field: x.field,
        code: x.code,
        kind: x.kind,
      }));
    expect(verdict(c)).toEqual(verdict(d));
    expect(c.body.loadedCount).toBe(d.body.loadedCount);
    expect(c.body.loadedTotalMinor).toBe(d.body.loadedTotalMinor);
    expect(c.body.rejectedCount).toBe(d.body.rejectedCount);
    await expectCreditIdentities(h, R.id, 'equivalence');
  });

  it('QA-DEFECT BIL-11: on a property with no collecting entity a dry run must not say valid when the commit is 422 NO_COLLECTING_ENTITY', async () => {
    // OQ-74: "same validation as commit". The dry run never reads the entity, so it reports a due as valid while the
    // commit of the same file refuses the whole file. A user would load a file that the dry run cleared.
    const N = await makeProperty(h, token, 'QA NoEntity', { noEntity: true });
    const csv = openingCsv([['due', N.units['Q-001']!, '', '100', D]]);
    const d = await importCsv(h, token, N.id, csv, { dryRun: true });
    const c = await importCsv(h, token, N.id, csv);
    expect(c.status).toBe(422);
    expect(c.body.error.code).toBe('NO_COLLECTING_ENTITY');
    // Expected: the dry run reports the same refusal (422 NO_COLLECTING_ENTITY), or at least does not clear the row.
    const cleared = d.status === 201 && (d.body.rows as Body[]).some((r) => r.status === 'valid');
    expect(cleared, `dry run said ${d.status} ${JSON.stringify(d.body.rows ?? d.body.error)}`).toBe(false);
  });

  it('QA-DEFECT BR-MNY-01: two valid rows of 2^53-1 paise on two accounts are never a 500, dry run or commit', async () => {
    // Each amount is within range and each account is within range; the response total (loadedTotalMinor) is the sum and
    // passes 2^53-1, so toMinor() throws RangeError and the request ends 500 INTERNAL (dry run and commit alike).
    // Expected: a documented 4xx, or the file is processed; a 500 is a defect (CLAUDE.md section 8).
    const R = await makeOpeningProperty(h, token, 'QA Overflow', [
      { code: 'O-1', status: 'vacant' },
      { code: 'O-2', status: 'vacant' },
    ]);
    const csv = openingCsv([
      ['due', R.units['O-1']!, '', MAX, D],
      ['due', R.units['O-2']!, '', MAX, D],
    ]);
    const d = await importCsv(h, token, R.id, csv, { dryRun: true });
    const c = await importCsv(h, token, R.id, csv);
    expect([d.status, c.status], `dry ${JSON.stringify(d.body)} commit ${JSON.stringify(c.body)}`).toEqual([
      expect.toSatisfy((x: number) => x < 500),
      expect.toSatisfy((x: number) => x < 500),
    ]);
    await expectCreditIdentities(h, R.id, 'overflow');
  });

  it('QA-DEFECT BIL-11: two rows that overflow one account get the same verdict in a dry run as in the commit', async () => {
    // Commit: 422 AMOUNT_OUT_OF_RANGE for the whole file (BR-MNY-01 refusal inside the posting engine). Dry run: 500.
    // OQ-74 says a dry run uses the same validation, and a refusal is a documented 4xx with a code that names the
    // operation's documented codes.
    const R = await makeOpeningProperty(h, token, 'QA Overflow One', [{ code: 'O-1', status: 'vacant' }]);
    const csv = openingCsv([
      ['due', R.units['O-1']!, '', MAX, D],
      ['due', R.units['O-1']!, '', '1', D],
    ]);
    const d = await importCsv(h, token, R.id, csv, { dryRun: true });
    const c = await importCsv(h, token, R.id, csv);
    expect(d.status, `dry ${JSON.stringify(d.body)}`).toBe(c.status);
    expect(await financialCounts(h, R.id)).toMatchObject({ invoices: '0', ledger: '0' });
    expectDocumented('importOpeningBalances', c, 'commit overflow');
  });

  it('OQ-74: a dry run does not make the commit refuse its rows, and the commit after a commit refuses them all per row', async () => {
    const R = await makeOpeningProperty(h, token, 'QA Twice', [{ code: 'T-1', status: 'vacant' }]);
    const csv = openingCsv([['due', R.units['T-1']!, '', '100', D]]);
    for (let i = 0; i < 3; i++)
      expect((await importCsv(h, token, R.id, csv, { dryRun: true })).body.loadedCount).toBe(1);
    expect((await importCsv(h, token, R.id, csv)).body.loadedCount).toBe(1);
    const again = await importCsv(h, token, R.id, csv);
    expect(again.body.rows).toEqual([
      expect.objectContaining({ row: 1, status: 'rejected', field: 'unitId', code: 'OPENING_SET_ACTIVE' }),
    ]);
    const dryAfter = await importCsv(h, token, R.id, csv, { dryRun: true });
    expect(dryAfter.body.rows).toEqual(again.body.rows.map((r: Body) => ({ ...r })));
  });
});

describe('BIL-11 opening numbering (OQ-02, BR-MNY-05)', () => {
  it('BR-MNY-05: rejected rows take no number; the opening series is gapless and separate from the invoice series', async () => {
    const R = await makeOpeningProperty(
      h,
      token,
      'QA Numbers',
      codes.slice(0, 5).map((c, i) => ({ code: `N-${i}`, status: c.status })),
    );
    const n = (i: number) => R.units[`N-${i}`]!;
    const res = await importCsv(
      h,
      token,
      R.id,
      openingCsv([
        ['due', n(0), '', '100', D],
        ['due', n(1), '', 'x', D],
        ['due', n(2), '', '200', D],
        ['due', h.ids.next(), '', '50', D],
        ['due', n(3), '', '300', '2026-02-30'],
        ['advance', n(4), '', '400', D],
      ]),
    );
    expect(res.body).toMatchObject({ loadedCount: 3, rejectedCount: 3 });
    const inv = await sql<{ number: string; total: string }>(
      h,
      `SELECT number, total_minor::text AS total FROM receivables.invoice WHERE property_id = $1 ORDER BY sequence_no`,
      [R.id],
    );
    expect(inv).toEqual([
      { number: 'OPN/2627/000001', total: '100' },
      { number: 'OPN/2627/000002', total: '200' },
    ]);
    // The invoice series starts at 1 of its own, independent of how many opening numbers were taken.
    const first = await postInvoice(h, token, R.id, {
      target: { unitId: n(1) },
      lines: [{ description: 'Levy', hsnSac: null, taxRateBp: 0, amountMinor: 700 }],
    });
    expect(first.status).toBe(201);
    expect(first.body.number).toBe('INV/2627/000001');
    await expectCreditIdentities(h, R.id, 'numbers');
  });

  it('BR-MNY-05: a cancelled opening due keeps its number, and the account can be imported again (OQ-74), taking the next number', async () => {
    const R = await makeOpeningProperty(h, token, 'QA Cancel Reimport', [{ code: 'C-1', status: 'vacant' }]);
    const unit = R.units['C-1']!;
    const first = await importCsv(h, token, R.id, openingCsv([['due', unit, '', '100', D]]));
    const invoiceId = first.body.rows[0].invoiceId as string;
    const got = await h.get(`/properties/${R.id}/invoices/${invoiceId}`, token);
    expect(got.body).toMatchObject({ source: 'opening', dueDate: D, number: 'OPN/2627/000001' });
    const cancelled = await cancelInvoice(h, token, R.id, invoiceId, {
      reason: 'Wrong file',
      version: got.body.version,
    });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    const second = await importCsv(h, token, R.id, openingCsv([['due', unit, '', '150', D]]));
    expect(second.body.rows).toEqual([expect.objectContaining({ row: 1, status: 'loaded' })]);
    const nums = await sql<{ number: string; status: string }>(
      h,
      `SELECT number, status FROM receivables.invoice WHERE property_id = $1 ORDER BY sequence_no`,
      [R.id],
    );
    expect(nums).toEqual([
      { number: 'OPN/2627/000001', status: 'cancelled' },
      { number: 'OPN/2627/000002', status: 'posted' },
    ]);
    await expectCreditIdentities(h, R.id, 'cancel reimport');
  });

  it("BR-MNY-05: the number is taken in the import day's property-local financial year (IST midnight and the 1 April boundary)", async () => {
    const R = await makeOpeningProperty(h, token, 'QA Fy', [
      { code: 'F-1', status: 'vacant' },
      { code: 'F-2', status: 'vacant' },
      { code: 'F-3', status: 'vacant' },
    ]);
    // 31 March 2027, 22:30 IST: still FY 2026-27.
    await at('2027-03-31T22:30:00+05:30');
    const before = await importCsv(h, token, R.id, openingCsv([['due', R.units['F-1']!, '', '100', D]]));
    expect(before.body.businessDate).toBe('2027-03-31');
    // 1 April 2027, 00:30 IST (still 31 March in UTC): FY 2027-28, a new series from 1.
    await at('2027-04-01T00:30:00+05:30');
    const after = await importCsv(h, token, R.id, openingCsv([['due', R.units['F-2']!, '', '100', D]]));
    expect(after.body.businessDate).toBe('2027-04-01');
    const inv = await sql<{ number: string; due: string; issue: string }>(
      h,
      `SELECT number, due_date::text AS due, issue_date::text AS issue FROM receivables.invoice WHERE property_id = $1 ORDER BY issue_date`,
      [R.id],
    );
    expect(inv).toEqual([
      { number: 'OPN/2627/000001', due: D, issue: '2027-03-31' },
      { number: 'OPN/2728/000001', due: D, issue: '2027-04-01' },
    ]);
    await expectCreditIdentities(h, R.id, 'financial year');
    await at(IST);
  });
});

describe('BIL-11 permissions, tenant isolation and denial rows (BR-ACC-01, NFR-08)', () => {
  const denials = async (userId: string) =>
    (await auditRows(h, `action = 'access.denied' AND actor_user_id = $1`, [userId])).length;

  it('BIL-11: per role, dry run and commit need invoice:create (admin, property manager, accountant); reads need invoice:read, never a consumer', async () => {
    const R = await makeOpeningProperty(
      h,
      token,
      'QA Roles',
      Array.from({ length: 6 }, (_, i) => ({ code: `R-${i}`, status: 'vacant' as const })),
    );
    const roles = ['PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const;
    const allowedImport = new Set(['PROPERTY_MANAGER', 'ACCOUNTANT']);
    const made = await importCsv(h, token, R.id, openingCsv([['advance', R.units['R-5']!, '', '10', D]]));
    for (const [i, role] of roles.entries()) {
      const who = await createStaff(h, token, role, [R.id], `qa-imp-${i}`);
      const csv = openingCsv([['due', R.units[`R-${i}`]!, '', '100', D]]);
      const before = await financialCounts(h, R.id);
      const d = await importCsv(h, who.accessToken, R.id, csv, { dryRun: true });
      const c = await importCsv(h, who.accessToken, R.id, csv);
      const g = await h.get(`/properties/${R.id}/opening-balances/imports/${made.body.id}`, who.accessToken);
      if (allowedImport.has(role)) {
        expect(d.status, `${role} dry run`).toBe(201);
        expect(c.status, `${role} commit`).toBe(201);
      } else {
        expect([d.status, c.status], `${role} import`).toEqual([403, 403]);
        expect(d.body.error.code).toBe('FORBIDDEN');
        const after = await financialCounts(h, R.id);
        expect({ ...after, imports: undefined, series: undefined }, `${role} wrote`).toEqual({
          ...before,
          imports: undefined,
          series: undefined,
        });
      }
      expect(g.status, `${role} read`).toBe(role === 'CONSUMER' ? 403 : 200);
      expectDocumented('importOpeningBalances', c, role);
      expectDocumented('getOpeningImport', g, role);
    }
  });

  it('BIL-11: no token is 401, and every status the import answers for a refusal is documented', async () => {
    const none = await h
      .req('post', importPath(P.id, true), { headers: { 'content-type': 'text/csv' } })
      .send(openingCsv([['due', u(0), '', '100', D]]));
    expect(none.status).toBe(401);
    expectDocumented('importOpeningBalances', none, 'no token');
    const getNone = await h.get(`/properties/${P.id}/opening-balances/imports/${h.ids.next()}`, null);
    expect(getNone.status).toBe(401);
  });

  it('@isolation BIL-11: another tenant importing into or reading from this property is 404, identical to an unknown property, with exactly one denial row each', async () => {
    const csv = openingCsv([['due', u(1), '', '100', D]]);
    const before = await financialCounts(h, P.id);
    const d0 = await denials(b.admin.userId);
    const foreign = await h
      .req('post', importPath(P.id, false), {
        token: b.admin.accessToken,
        headers: { 'content-type': 'text/csv', 'Idempotency-Key': newKey(h) },
      })
      .send(csv);
    const unknown = await h
      .req('post', importPath(h.ids.next(), false), {
        token: b.admin.accessToken,
        headers: { 'content-type': 'text/csv', 'Idempotency-Key': newKey(h) },
      })
      .send(csv);
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect({ ...foreign.body.error, requestId: 0 }).toEqual({ ...unknown.body.error, requestId: 0 });
    expect((await denials(b.admin.userId)) - d0).toBe(2);
    const dryForeign = await h
      .req('post', importPath(P.id, true), { token: b.admin.accessToken, headers: { 'content-type': 'text/csv' } })
      .send(csv);
    expect(dryForeign.status).toBe(404);
    expect(await financialCounts(h, P.id)).toEqual(before);
    const made = await importCsv(h, token, P.id, openingCsv([['advance', u(13), '', '10', D]]));
    const getForeign = await h.get(`/properties/${P.id}/opening-balances/imports/${made.body.id}`, b.admin.accessToken);
    expect(getForeign.status).toBe(404);
  });
});

describe('BIL-11 response shape against the generated OpenAPI (API-03, BR-MNY-01, no personal data)', () => {
  it('BIL-11: the import response and each row carry only documented fields; money is an integer; no name, mobile or file content', async () => {
    const R = await makeOpeningProperty(h, token, 'QA Shape', [
      { code: 'S-1', status: 'occupied' },
      { code: 'S-2', status: 'vacant' },
    ]);
    const m = await h.post(`/properties/${R.id}/members`, token, {
      name: 'Qa Shape Resident',
      mobile: '+919800000884',
    });
    const csv = openingCsv([
      ['due', R.units['S-1']!, '', '12345', D],
      ['advance', R.units['S-2']!, '', '678', D],
      ['due', '', m.body.id, '9', D],
      ['due', h.ids.next(), '', '1', D],
    ]);
    const res = await importCsv(h, token, R.id, csv);
    expect(res.status).toBe(201);
    expectShape('OpeningImport', res.body, 'import');
    for (const r of res.body.rows) expectShape('OpeningRow', r, `row ${r.row}`);
    expect(Number.isSafeInteger(res.body.loadedTotalMinor)).toBe(true);
    const text = JSON.stringify(res.body);
    for (const secret of ['Qa Shape Resident', '9800000884', 'Qa Shape']) expect(text).not.toContain(secret);
    // m3 (I4 slice 3 fix): the row results are left out of a read unless include=rows asks for them; this request asks.
    const got = await h.get(`/properties/${R.id}/opening-balances/imports/${res.body.id}?include=rows`, token);
    expect(got.status).toBe(200);
    expect(got.body).toEqual(res.body);
    // The stored row, the stored idempotency response and every audit row of the import hold no personal data either.
    const stored = await sql<{ t: string }>(
      h,
      `SELECT (SELECT string_agg(results::text || file_hash, ' ') FROM receivables.opening_import WHERE property_id = $1)
           || ' ' || COALESCE((SELECT string_agg(response::text, ' ') FROM receivables.idempotency_key WHERE response::text LIKE '%loadedCount%'), '')
           || ' ' || COALESCE((SELECT string_agg(COALESCE(before::text, '') || COALESCE(after::text, ''), ' ') FROM audit.audit_log WHERE property_id = $1 AND action LIKE 'receivables.%'), '') AS t`,
      [R.id],
    );
    for (const secret of ['Qa Shape Resident', '9800000884', 'Qa Shape', R.units['S-1']!.toUpperCase()])
      expect(stored[0]!.t).not.toContain(secret);
    expect(stored[0]!.t).not.toContain(csv.slice(OPENING_HEADER.length, OPENING_HEADER.length + 30));
  });

  it('API-08: fields on the import read trims the answer and a hostile fields value is 200 or 400, never 5xx, and inherits nothing', async () => {
    const made = await importCsv(h, token, P.id, openingCsv([['advance', u(12), '', '10', D]]));
    for (const f of [
      'id',
      'id,rows',
      'rows',
      'nope',
      '__proto__',
      'constructor,toString',
      'rows.row',
      ',,',
      'a'.repeat(5000),
    ]) {
      const res = await h.get(`/properties/${P.id}/opening-balances/imports/${made.body.id}`, token, { fields: f });
      expect(res.status, f.slice(0, 20)).toBeLessThan(500);
      if (res.status === 200) {
        expect(
          Object.keys(res.body).every((k) =>
            [
              'id',
              'mode',
              'businessDate',
              'rowCount',
              'loadedCount',
              'rejectedCount',
              'loadedTotalMinor',
              'createdAt',
              'rows',
            ].includes(k),
          ),
        ).toBe(true);
      } else expectDocumented('getOpeningImport', res, f.slice(0, 20));
    }
    expect(documentedCodes('getOpeningImport', 404)).toContain('NOT_FOUND');
  });
});

describe('@concurrency BIL-11 imports racing (ADR-0015 lock order)', () => {
  it('@concurrency BIL-11: four commits of overlapping files in opposite row orders load each account once, deadlock nothing, and number gaplessly', async () => {
    const R = await makeOpeningProperty(
      h,
      token,
      'QA Race',
      Array.from({ length: 6 }, (_, i) => ({ code: `X-${i}`, status: 'vacant' as const })),
    );
    const ids = [0, 1, 2, 3, 4, 5].map((i) => R.units[`X-${i}`]!);
    const file = (order: string[]) => openingCsv(order.map((id) => ['due', id, '', '100', D]));
    const before = Number(
      (
        await sql<{ d: string }>(
          h,
          `SELECT deadlocks::text AS d FROM pg_stat_database WHERE datname = current_database()`,
        )
      )[0]!.d,
    );
    const rs = await Promise.all([
      importCsv(h, token, R.id, file(ids)),
      importCsv(h, token, R.id, file([...ids].reverse())),
      importCsv(h, token, R.id, file([ids[3]!, ids[0]!, ids[5]!, ids[1]!, ids[4]!, ids[2]!])),
      importCsv(h, token, R.id, file([ids[2]!, ids[5]!, ids[0]!])),
    ]);
    for (const r of rs) expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(rs.reduce((s, r) => s + r.body.loadedCount, 0)).toBe(6);
    const after = Number(
      (
        await sql<{ d: string }>(
          h,
          `SELECT deadlocks::text AS d FROM pg_stat_database WHERE datname = current_database()`,
        )
      )[0]!.d,
    );
    expect(after).toBe(before);
    const n = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.invoice WHERE property_id = $1`,
      [R.id],
    );
    expect(n[0]!.n).toBe('6');
    await expectCreditIdentities(h, R.id, 'import race');
  });

  it('@concurrency BIL-11: one key sent three times at once loads once and answers the same import', async () => {
    const R = await makeOpeningProperty(h, token, 'QA Same Key', [{ code: 'K-1', status: 'vacant' }]);
    const csv = openingCsv([['due', R.units['K-1']!, '', '100', D]]);
    const key = newKey(h);
    const rs = await Promise.all([1, 2, 3].map(() => importCsv(h, token, R.id, csv, { idem: key })));
    for (const r of rs) expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(new Set(rs.map((r) => r.body.id)).size).toBe(1);
    const n = await sql<{ n: string }>(
      h,
      `SELECT count(*)::text AS n FROM receivables.opening_import WHERE property_id = $1`,
      [R.id],
    );
    expect(n[0]!.n).toBe('1');
    await expectCreditIdentities(h, R.id, 'same key');
  });
});
