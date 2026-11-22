import { isIsoDate, OCCUPANCY_TYPES, periodsOverlap, type OccupancyType } from './occupancy';
import { normaliseEmail, normaliseMobile } from './member';
import { invalidRow, type RowIssue } from './row-issue';

/** A parsed CSV row (1-based physical line, cells keyed by trimmed header). */
export interface MemberCsvRow {
  readonly line: number;
  readonly cells: Readonly<Record<string, string>>;
}

export interface MemberImportOptions {
  readonly existingMobiles: ReadonlySet<string>;
  readonly existingEmails: ReadonlySet<string>;
  readonly propertyHasUnits: boolean;
}

export interface MemberImportOccupancy {
  readonly type: OccupancyType;
  readonly startDate: string;
  readonly endDate: string | null;
  readonly isPrimary: boolean;
}

export interface MemberImportRow {
  readonly line: number;
  readonly name: string;
  readonly mobile: string | null;
  readonly email: string | null;
  readonly preferredLanguage: string;
  readonly memberNo: string | null;
  readonly unitCode: string | null;
  readonly occupancy: MemberImportOccupancy | null;
}

export interface MemberImportResult {
  readonly valid: readonly MemberImportRow[];
  readonly errors: readonly RowIssue[];
}

const E164 = /^\+[1-9]\d{7,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MEMBER_NO = /^[A-Za-z0-9][A-Za-z0-9/-]*$/;

const cell = (r: MemberCsvRow, key: string): string => (r.cells[key] ?? '').trim();

/**
 * MEM-05 pure validation of a members CSV. Every row is checked; the first occurrence of a mobile or
 * email wins and later duplicates (within the file, or of an existing member) are reported. Unit
 * codes are only syntax-checked here: the application resolves them through the registry port.
 */
export function validateMemberImport(rows: readonly MemberCsvRow[], opts: MemberImportOptions): MemberImportResult {
  const valid: MemberImportRow[] = [];
  const errors: RowIssue[] = [];
  const seenMobiles = new Set<string>();
  const seenEmails = new Set<string>();
  const seenMemberNos = new Set<string>();
  const occupied: { unit: string; start: string; end: string | null; primary: boolean }[] = [];

  for (const r of rows) {
    const rowErrors: RowIssue[] = [];
    const fail = (field: string, message: string) => rowErrors.push(invalidRow(r.line, field, message));

    const name = cell(r, 'name');
    if (name === '' || name.length > 120) fail('name', 'is required and at most 120 characters');

    const mobile = normaliseMobile(cell(r, 'mobile'));
    const email = normaliseEmail(cell(r, 'email'));
    if (mobile === null && email === null) fail('mobile', 'a mobile number or an email is required');
    if (mobile !== null && !E164.test(mobile)) fail('mobile', 'must be an E.164 number, for example +919812345678');
    if (email !== null && (email.length > 254 || !EMAIL.test(email))) fail('email', 'must be a valid email address');
    if (mobile !== null && (seenMobiles.has(mobile) || opts.existingMobiles.has(mobile)))
      fail('mobile', 'duplicates a mobile already in the file or held by a member of this property');
    if (email !== null && (seenEmails.has(email) || opts.existingEmails.has(email)))
      fail('email', 'duplicates an email already in the file or held by a member of this property');

    const lang = cell(r, 'preferred_language') || 'en';
    if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(lang))
      fail('preferred_language', 'must be a language tag such as en or hi-IN');

    const memberNo = cell(r, 'member_no') || null;
    if (!opts.propertyHasUnits && memberNo === null) fail('member_no', 'is required when the property has no units');
    if (memberNo !== null && (memberNo.length > 20 || !MEMBER_NO.test(memberNo)))
      fail('member_no', 'must be at most 20 characters: letters, digits, dash or slash');
    if (memberNo !== null && seenMemberNos.has(memberNo))
      fail('member_no', 'duplicates a member_no earlier in the file');

    const unitCode = cell(r, 'unit_code') || null;
    let occupancy: MemberImportOccupancy | null = null;
    if (unitCode !== null) {
      const type = cell(r, 'occupancy_type');
      const start = cell(r, 'start_date');
      const end = cell(r, 'end_date') || null;
      const primaryRaw = cell(r, 'primary').toLowerCase();
      const isPrimary = primaryRaw === 'yes';
      if (!(OCCUPANCY_TYPES as readonly string[]).includes(type))
        fail('occupancy_type', 'must be owner, tenant_occupant, family or lessee');
      if (!isIsoDate(start)) fail('start_date', 'must be a calendar date in YYYY-MM-DD form');
      if (end !== null && !isIsoDate(end)) fail('end_date', 'must be a calendar date in YYYY-MM-DD form');
      if (isIsoDate(start) && end !== null && isIsoDate(end) && end <= start)
        fail('end_date', 'must be after the start date');
      if (primaryRaw !== '' && primaryRaw !== 'yes' && primaryRaw !== 'no') fail('primary', 'must be yes or no');
      if (isPrimary && type === 'family') fail('primary', 'a family member cannot be the primary billing contact');
      if (isPrimary && isIsoDate(start)) {
        const clash = occupied.some(
          (o) =>
            o.unit === unitCode &&
            o.primary &&
            periodsOverlap(
              { startDate: o.start, endDate: o.end },
              { startDate: start, endDate: end !== null && isIsoDate(end) ? end : null },
            ),
        );
        if (clash) fail('primary', 'a primary billing contact for this unit already overlaps this period');
      }
      if (rowErrors.length === 0 && isIsoDate(start)) {
        occupancy = {
          type: type as OccupancyType,
          startDate: start,
          endDate: end,
          isPrimary,
        };
        occupied.push({ unit: unitCode, start, end, primary: isPrimary });
      }
    }

    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
      continue;
    }
    if (mobile !== null) seenMobiles.add(mobile);
    if (email !== null) seenEmails.add(email);
    if (memberNo !== null) seenMemberNos.add(memberNo);
    valid.push({
      line: r.line,
      name,
      mobile,
      email,
      preferredLanguage: lang,
      memberNo,
      unitCode,
      occupancy,
    });
  }
  return { valid, errors };
}
