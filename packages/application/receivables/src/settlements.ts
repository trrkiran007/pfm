import { abort, abortable, appError, AppErrorCodes, auditBy, type RequestMeta } from '@propsquare/application-kernel';
import {
  DEFAULT_SETTLEMENT_LAG_DAYS,
  isSettlementLagDays,
  matchSettlement,
  settlementWindow,
  SETTLEMENT_OUTCOMES,
  type SettlementLine,
  type SettlementOutcome,
  type SettlementPayment,
} from '@propsquare/domain-receivables';
import {
  daysBetween,
  domainError,
  err,
  isLocalDate,
  isUuid,
  ok,
  type Actor,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, versionConflict } from './access';
import { toMinor } from './dto';
import type { SettlementImportRow, SettlementLineRow } from './p1-ports';
import type { R, ReceivablesDeps, ReceivablesUnitOfWork } from './ports';

export { DEFAULT_SETTLEMENT_LAG_DAYS };

/**
 * I5 slice 9 (PAY-11, OQ-99, Q-12, NFR-07, NFR-13; ADR-0008): gateway settlement report import and matching behind
 * `pay.settlement_import` (404 FEATURE_DISABLED when off). Staff upload the gateway's settlement report through a short-lived
 * signed upload under a UUID key of this tenant and property, then import it for one collecting entity (one merchant account,
 * PAY-08) and a period of settlement days (R6: the property-local days on which the gateway settled). The file is parsed in
 * infrastructure; its `payment` lines are matched by gateway payment id to our captured online payments of that entity; settlement
 * and transfer totals pass and every other line is flagged (R7); our payments that should have settled in the period (captured up
 * to the stored settlement lag before its end) and that no line names are missing, and the later ones are awaiting settlement
 * (R6). The outcomes are stored with the import and a flagged import leaves an outbox event whose consumer alerts (C6, NFR-13);
 * nothing is ever corrected and no payment state changes. Idempotent on the file: the same bytes imported again with the same
 * entity and period answer the first import (200); with another entity or period, or another file under a used upload key, 409
 * INVALID_STATE (C2, C3). No file content, name or amount line reaches a log. Permission (no BRD matrix row; IAM-05 pins the matrix, so no resource is added): the
 * "Payments" row read as `payment:update` to import (tenant admin, property manager, accountant, who "reconcile") and
 * `payment:read` to read (those three and the auditor); front desk and the consumer hold neither unrestricted (slice 9 report).
 */

/** NFR-13: raised by the alert consumer of an import with any flagged outcome (ids and counts only). */
export const SETTLEMENT_UNMATCHED_ALERT = 'receivables_settlement_unmatched';
/**
 * I5 slice 9 fix (C6, ADR-0006): written in the import's transaction when any outcome is flagged, so a crash after the commit
 * cannot lose the alert; its consumer raises SETTLEMENT_UNMATCHED_ALERT once per event (inbox). Ids and counts only.
 */
export const SETTLEMENT_UNMATCHED = 'receivables.settlement.unmatched.v1';
export const SETTLEMENT_ALERT_CONSUMER = 'receivables.settlement-alerter';

export interface SettlementUnmatchedPayload extends Record<string, unknown> {
  readonly importId: string;
  readonly collectingEntityId: string;
  readonly flagged: number;
  readonly counts: {
    readonly amountMismatch: number;
    readonly unknown: number;
    readonly missing: number;
    readonly duplicateLine: number;
    readonly nonPaymentEntry: number;
  };
}

/** NFR-07: settlement uploads one user may ask for per hour (the shared limiter). */
export const SETTLEMENT_UPLOADS_PER_HOUR = 30;
/** I5 slice 9 fix (C4, NFR-07): imports one user may ask for per hour, limited like the upload. */
export const SETTLEMENT_IMPORTS_PER_HOUR = 30;
/** The largest report accepted: 5 MiB and 10,000 lines (the signed upload enforces the size again at the store). */
export const SETTLEMENT_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_SETTLEMENT_LINES = 10_000;
/** The longest period one import covers (a settlement report is daily or weekly in practice). */
export const MAX_SETTLEMENT_PERIOD_DAYS = 31;
const SETTLEMENT_UPLOAD_TTL_SECONDS = 600;
const SETTLEMENT_UPLOAD_TYPE = 'text/csv';

/** ADR-0008: receivables/{tenantId}/{propertyId}/settlements/{uploadId}: ids only, never a file name. */
export const settlementUploadKeyOf = (tenantId: string, propertyId: string, uploadId: string): string =>
  `receivables/${tenantId}/${propertyId}/settlements/${uploadId}`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The upload id of a key made for this tenant and property, or null for any other value. */
export function parseSettlementUploadKey(key: unknown, tenantId: string, propertyId: string): string | null {
  if (typeof key !== 'string') return null;
  const prefix = settlementUploadKeyOf(tenantId, propertyId, '');
  if (!key.startsWith(prefix)) return null;
  const id = key.slice(prefix.length);
  return UUID_RE.test(id) ? id : null;
}

/** The object store side of the report file: a signed POST for the upload and a bounded read of what was uploaded. */
export interface SettlementFiles {
  presignUpload(input: {
    readonly key: string;
    readonly contentType: string;
    readonly maxBytes: number;
    readonly expiresInSeconds: number;
  }): Promise<{ readonly url: string; readonly fields: Record<string, string>; readonly expiresAt: string }>;
  /** The stored bytes under the key, or null when nothing is stored (or more than `maxBytes` is). */
  read(key: string, maxBytes: number): Promise<Uint8Array | null>;
}

/**
 * Infrastructure parses the gateway's report format (Zod allowed there) and hashes the bytes. C4: given `maxLines`, the parser
 * stops after `maxLines + 1` non-empty data rows, so an oversized report is refused without being read whole.
 */
export interface SettlementReportParser {
  parse(
    bytes: Uint8Array,
    maxLines?: number,
  ): Result<{ readonly sha256: string; readonly lines: readonly SettlementLine[] }, DomainError>;
}

export interface SettlementAlertSink {
  alert(name: string, attrs: Readonly<Record<string, unknown>>): void;
}

export interface SettlementUploadDto {
  readonly key: string;
  readonly url: string;
  readonly fields: Record<string, string>;
  readonly contentType: string;
  readonly maxBytes: number;
  readonly expiresAt: string;
}

export interface SettlementImportInput {
  readonly uploadKey: string;
  readonly collectingEntityId: string;
  readonly periodFrom: string;
  readonly periodTo: string;
}

export interface SettlementImportDto {
  readonly id: string;
  readonly propertyId: string;
  readonly collectingEntityId: string;
  readonly periodFrom: string;
  readonly periodTo: string;
  /** R6: the settlement lag (days) the import was matched with. */
  readonly settlementLagDays: number;
  readonly lineCount: number;
  readonly counts: Readonly<Record<SettlementOutcome, number>>;
  /** Outcomes other than matched, ignored and awaiting_settlement (NFR-13: alerted). */
  readonly flagged: number;
  readonly importedBy: string;
  readonly importedAt: string;
}

export interface SettlementLineDto {
  readonly position: number;
  readonly lineNo: number | null;
  readonly entryType: string | null;
  readonly gatewayPaymentId: string | null;
  readonly paymentId: string | null;
  readonly outcome: SettlementOutcome;
  readonly reportedMinor: number | null;
  readonly expectedMinor: number | null;
  readonly feeMinor: number | null;
  readonly taxMinor: number | null;
}

const disabled = () =>
  err(appError(AppErrorCodes.FEATURE_DISABLED, 'This feature is not enabled', [{ field: 'settlements' }]));
const invalid = (field: string, message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);
const minorOrNull = (v: bigint | null): number | null => (v === null ? null : toMinor(v));

export const settlementImportDto = (row: SettlementImportRow): SettlementImportDto => ({
  id: row.id,
  propertyId: row.propertyId,
  collectingEntityId: row.collectingEntityId,
  periodFrom: row.periodFrom,
  periodTo: row.periodTo,
  settlementLagDays: row.settlementLagDays,
  lineCount: row.lineCount,
  counts: { ...row.counts },
  flagged: row.flagged,
  importedBy: row.importedBy,
  importedAt: row.createdAt.toISOString(),
});

const lineDto = (row: SettlementLineRow): SettlementLineDto => ({
  position: row.position,
  lineNo: row.lineNo,
  entryType: row.entryType,
  gatewayPaymentId: row.gatewayPaymentId,
  paymentId: row.paymentId,
  outcome: row.outcome,
  reportedMinor: minorOrNull(row.reportedMinor),
  expectedMinor: minorOrNull(row.expectedMinor),
  feeMinor: minorOrNull(row.feeMinor),
  taxMinor: minorOrNull(row.taxMinor),
});

function checkInput(
  input: SettlementImportInput,
  tenantId: string,
  propertyId: string,
): DomainError | { readonly from: LocalDate; readonly to: LocalDate } {
  if (parseSettlementUploadKey(input.uploadKey, tenantId, propertyId) === null)
    return invalid('uploadKey', 'must be a key issued by the settlement upload route for this property');
  if (typeof input.collectingEntityId !== 'string' || !isUuid(input.collectingEntityId))
    return invalid('collectingEntityId', 'must be a collecting entity id');
  if (!isLocalDate(input.periodFrom)) return invalid('periodFrom', 'must be a date YYYY-MM-DD');
  if (!isLocalDate(input.periodTo)) return invalid('periodTo', 'must be a date YYYY-MM-DD');
  const days = daysBetween(input.periodFrom, input.periodTo);
  if (days < 0) return invalid('periodTo', 'must not be before periodFrom');
  if (days + 1 > MAX_SETTLEMENT_PERIOD_DAYS)
    return invalid('periodTo', `the period covers at most ${MAX_SETTLEMENT_PERIOD_DAYS} days`);
  return { from: input.periodFrom, to: input.periodTo };
}

interface ImportOutcome {
  readonly status: 200 | 201;
  readonly row: SettlementImportRow;
  readonly fresh: boolean;
}

const lagInvalid = () =>
  err(
    domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
      { field: 'settlementLagDays', message: 'must be a whole number of days from 0 to 30' },
    ]),
  );

/** C2 / C3: the file was imported before with other parameters, or the upload key served another import (409, the first named). */
const alreadyImported = (reason: 'file_imported_with_other_parameters' | 'upload_key_used', importId: string) =>
  abort(appError(AppErrorCodes.INVALID_STATE, 'This settlement report was already imported', [{ reason, importId }]));

export class SettlementImportService {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly files: SettlementFiles,
    private readonly parser: SettlementReportParser,
  ) {}

  private flagOn(tenantId: string): Promise<boolean> {
    return this.d.flags.isEnabled(tenantId, 'pay.settlement_import');
  }

  /** PAY-11 / API-07: a short-lived signed upload of one report file (CSV, at most 5 MiB) under a new UUID key. */
  async requestUpload(actor: Actor, propertyId: string, meta: RequestMeta): R<SettlementUploadDto> {
    const e = await enter(this.d, actor, propertyId, 'payment:update', meta, { type: 'settlement_import' });
    if (!e.ok) return e;
    if (!(await this.flagOn(e.value.tenantId))) return disabled();
    const hit = await this.d.numberLookups.hit(
      `settlement-upload:${e.value.tenantId}:${actor.userId}`,
      SETTLEMENT_UPLOADS_PER_HOUR,
      3600,
    );
    if (!hit.allowed)
      return err(
        appError(AppErrorCodes.RATE_LIMITED, 'Too many settlement uploads; try again later', [
          { window: '1h', limit: SETTLEMENT_UPLOADS_PER_HOUR },
        ]),
      );
    const key = settlementUploadKeyOf(e.value.tenantId, propertyId, this.d.ids.next());
    const signed = await this.files.presignUpload({
      key,
      contentType: SETTLEMENT_UPLOAD_TYPE,
      maxBytes: SETTLEMENT_FILE_MAX_BYTES,
      expiresInSeconds: SETTLEMENT_UPLOAD_TTL_SECONDS,
    });
    return ok({
      key,
      url: signed.url,
      fields: signed.fields,
      contentType: SETTLEMENT_UPLOAD_TYPE,
      maxBytes: SETTLEMENT_FILE_MAX_BYTES,
      expiresAt: signed.expiresAt,
    });
  }

  /**
   * PAY-11: imports one uploaded report for a collecting entity and period. 201 with the new import, or 200 with the earlier
   * import of the same file (same bytes). Audited; a flagged outcome raises `receivables_settlement_unmatched` after the commit.
   */
  async importReport(
    actor: Actor,
    propertyId: string,
    input: SettlementImportInput,
    meta: RequestMeta,
  ): R<{ readonly status: 200 | 201; readonly body: SettlementImportDto }> {
    const e = await enter(this.d, actor, propertyId, 'payment:update', meta, { type: 'settlement_import' });
    if (!e.ok) return e;
    if (!(await this.flagOn(e.value.tenantId))) return disabled();
    // C4 / NFR-07: imports are limited per user like the upload, before the file is read.
    const hit = await this.d.numberLookups.hit(
      `settlement-import:${e.value.tenantId}:${actor.userId}`,
      SETTLEMENT_IMPORTS_PER_HOUR,
      3600,
    );
    if (!hit.allowed)
      return err(
        appError(AppErrorCodes.RATE_LIMITED, 'Too many settlement imports; try again later', [
          { window: '1h', limit: SETTLEMENT_IMPORTS_PER_HOUR },
        ]),
      );
    const checked = checkInput(input, e.value.tenantId, propertyId);
    if ('code' in checked) return err(checked);
    // The file is read and parsed with no transaction open (CLAUDE.md section 5); nothing of its content is logged.
    const bytes = await this.files.read(input.uploadKey, SETTLEMENT_FILE_MAX_BYTES);
    if (!bytes || bytes.length === 0)
      return err(invalid('uploadKey', 'nothing of at most 5 MiB was uploaded under this key'));
    // C4: the parser stops after MAX + 1 rows, so a larger report is refused without being read whole.
    const parsed = this.parser.parse(bytes, MAX_SETTLEMENT_LINES);
    if (!parsed.ok) return parsed;
    if (parsed.value.lines.length > MAX_SETTLEMENT_LINES)
      return err(invalid('file', `a report has at most ${MAX_SETTLEMENT_LINES} lines`));
    const { sha256, lines } = parsed.value;
    const tenantId = e.value.tenantId;
    const scope = { tenantId, propertyId, userId: actor.userId };
    // C2 / C3: an earlier import of these bytes with the same entity and period is the answer (200); anything else is 409.
    const earlierAnswer = (earlier: SettlementImportRow): ImportOutcome => {
      if (
        earlier.fileSha256 === sha256 &&
        earlier.collectingEntityId === input.collectingEntityId &&
        earlier.periodFrom === checked.from &&
        earlier.periodTo === checked.to
      )
        return { status: 200, row: earlier, fresh: false };
      return alreadyImported(
        earlier.fileSha256 === sha256 ? 'file_imported_with_other_parameters' : 'upload_key_used',
        earlier.id,
      );
    };
    const result = await auditDenialAfter(this.d, actor, 'payment:update', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run(scope, async (tx): Promise<Result<ImportOutcome, DomainError>> => {
          const entity = await tx.entities.get(input.collectingEntityId);
          // C5: another property's or tenant's collecting entity is an audited 404 (BR-ACC-01), like any record of theirs.
          if (!entity) return deny({ type: 'collecting_entity', id: input.collectingEntityId });
          const earlier = (await tx.settlements.byFile(sha256)) ?? (await tx.settlements.byUploadKey(input.uploadKey));
          if (earlier) return ok(earlierAnswer(earlier));
          // R6: the period is settlement days; the captures that settle in it are those up to the lag before it.
          const lagDays = (await tx.paymentSettings.settlementLagDays())?.days ?? DEFAULT_SETTLEMENT_LAG_DAYS;
          const window = settlementWindow(checked.from, checked.to, lagDays);
          const named = [
            ...new Set(lines.flatMap((l) => (l.type === 'payment' && l.gatewayPaymentId ? [l.gatewayPaymentId] : []))),
          ];
          const inPeriod = await tx.settlements.capturedOnline({
            collectingEntityId: entity.id,
            from: window.capturedFrom,
            to: window.capturedTo,
            timeZone: e.value.timezone,
          });
          const byName = named.length > 0 ? await tx.settlements.byGatewayIds(entity.id, named, e.value.timezone) : [];
          const payments = new Map<string, SettlementPayment>();
          for (const p of [...inPeriod, ...byName]) payments.set(p.paymentId, p);
          const matching = matchSettlement({
            lines,
            payments: [...payments.values()],
            awaitingFrom: window.awaitingFrom,
          });
          const id = this.d.ids.next();
          const row: SettlementImportRow = {
            id,
            tenantId,
            propertyId,
            collectingEntityId: entity.id,
            uploadKey: input.uploadKey,
            fileSha256: sha256,
            periodFrom: checked.from,
            periodTo: checked.to,
            settlementLagDays: lagDays,
            lineCount: lines.length,
            counts: matching.counts,
            flagged: matching.flagged,
            importedBy: actor.userId,
            createdAt: this.d.clock.now(),
          };
          const typeOf = new Map(lines.map((l) => [l.lineNo, l]));
          const rows: SettlementLineRow[] = matching.results.map((m, i) => {
            const source = m.lineNo === null ? undefined : typeOf.get(m.lineNo);
            return {
              id: this.d.ids.next(),
              importId: id,
              position: i + 1,
              lineNo: m.lineNo,
              entryType: source?.type ?? null,
              gatewayPaymentId: m.gatewayPaymentId,
              paymentId: m.paymentId,
              outcome: m.outcome,
              reportedMinor: m.reportedMinor,
              expectedMinor: m.expectedMinor,
              feeMinor: source?.feeMinor ?? null,
              taxMinor: source?.taxMinor ?? null,
            };
          });
          if (!(await tx.settlements.insert(row, rows))) {
            // The same file or upload key was imported meanwhile: that import decides the answer (one import per file and key).
            const raced = (await tx.settlements.byFile(sha256)) ?? (await tx.settlements.byUploadKey(input.uploadKey));
            if (!raced) throw new Error('a settlement import conflicted with none');
            return ok(earlierAnswer(raced));
          }
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.settlement.imported',
            entityType: 'settlement_import',
            entityId: id,
            tenantId,
            propertyId,
            after: {
              collectingEntityId: entity.id,
              periodFrom: checked.from,
              periodTo: checked.to,
              settlementLagDays: lagDays,
              lineCount: lines.length,
              flagged: matching.flagged,
              counts: { ...matching.counts },
            },
          });
          // C6 / NFR-13: a flagged import is alerted by the consumer of this event, written with the import (no dual write).
          if (matching.flagged > 0) {
            const payload: SettlementUnmatchedPayload = {
              importId: id,
              collectingEntityId: entity.id,
              flagged: matching.flagged,
              counts: {
                amountMismatch: matching.counts.amount_mismatch,
                unknown: matching.counts.unknown,
                missing: matching.counts.missing,
                duplicateLine: matching.counts.duplicate_line,
                nonPaymentEntry: matching.counts.non_payment_entry,
              },
            };
            await tx.outbox.append({ type: SETTLEMENT_UNMATCHED, tenantId, propertyId, aggregateId: id, payload });
          }
          return ok({ status: 201, row, fresh: true });
        }),
      ),
    );
    if (!result.ok) return result;
    return ok({ status: result.value.status, body: settlementImportDto(result.value.row) });
  }

  /** PAY-11: the imports of the property, newest first (cursor pagination). */
  async list(
    actor: Actor,
    propertyId: string,
    page: { readonly limit: number; readonly cursor: string | null },
    meta: RequestMeta,
  ): R<{ readonly items: readonly SettlementImportDto[]; readonly nextCursor: string | null }> {
    const e = await enter(this.d, actor, propertyId, 'payment:read', meta, { type: 'settlement_import' });
    if (!e.ok) return e;
    if (!(await this.flagOn(e.value.tenantId))) return disabled();
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const found = await tx.settlements.page({ limit: page.limit, cursor: page.cursor ?? undefined });
      return ok({ items: found.items.map(settlementImportDto), nextCursor: found.nextCursor });
    });
  }

  /** PAY-11: one import with its counts; another tenant's or property's is an audited 404. */
  async get(actor: Actor, propertyId: string, importId: string, meta: RequestMeta): R<SettlementImportDto> {
    const e = await enter(this.d, actor, propertyId, 'payment:read', meta, {
      type: 'settlement_import',
      id: importId,
    });
    if (!e.ok) return e;
    if (!(await this.flagOn(e.value.tenantId))) return disabled();
    return auditDenialAfter(this.d, actor, 'payment:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = isUuid(importId) ? await tx.settlements.get(importId) : null;
          if (!row) return deny({ type: 'settlement_import', id: importId });
          return ok(settlementImportDto(row));
        }),
      ),
    );
  }

  /** PAY-11: the outcomes of one import in order, optionally of one outcome (the flagged ones for review). */
  async lines(
    actor: Actor,
    propertyId: string,
    importId: string,
    query: { readonly limit: number; readonly cursor: string | null; readonly outcome: SettlementOutcome | null },
    meta: RequestMeta,
  ): R<{ readonly items: readonly SettlementLineDto[]; readonly nextCursor: string | null }> {
    const e = await enter(this.d, actor, propertyId, 'payment:read', meta, {
      type: 'settlement_import',
      id: importId,
    });
    if (!e.ok) return e;
    if (!(await this.flagOn(e.value.tenantId))) return disabled();
    if (query.outcome !== null && !SETTLEMENT_OUTCOMES.includes(query.outcome))
      return err(invalid('outcome', `must be one of ${SETTLEMENT_OUTCOMES.join(', ')}`));
    return auditDenialAfter(this.d, actor, 'payment:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const row = isUuid(importId) ? await tx.settlements.get(importId) : null;
          if (!row) return deny({ type: 'settlement_import', id: importId });
          const found = await tx.settlements.linesPage(
            row.id,
            { limit: query.limit, cursor: query.cursor ?? undefined },
            query.outcome,
          );
          return ok({ items: found.items.map(lineDto), nextCursor: found.nextCursor });
        }),
      ),
    );
  }
}

/** R6: the settlement lag of a property as the API shows it, with the billing row's version it shares. */
export interface SettlementLagDto {
  readonly settlementLagDays: number;
  readonly version: number;
}

/**
 * I5 slice 9 fix (PAY-11, owner ruling R6, OQ-110): the stored per-property settlement lag (days from capture to settlement,
 * default 5, R9) behind `pay.settlement_import`. A column of the property's billing row, so a change checks and bumps the version the
 * payment and billing settings share (409 VERSION_CONFLICT on a stale one). Read by the payment settings readers; changed by tenant
 * admin and property manager. Audited.
 */
export class SettlementLagService {
  constructor(private readonly d: ReceivablesDeps) {}

  async get(actor: Actor, propertyId: string, meta: RequestMeta): R<SettlementLagDto> {
    const e = await enter(this.d, actor, propertyId, 'payment_settings:read', meta, { type: 'payment_settings' });
    if (!e.ok) return e;
    if (!(await this.d.flags.isEnabled(e.value.tenantId, 'pay.settlement_import'))) return disabled();
    return this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
      const stored = await tx.paymentSettings.settlementLagDays();
      return ok({ settlementLagDays: stored?.days ?? DEFAULT_SETTLEMENT_LAG_DAYS, version: stored?.version ?? 1 });
    });
  }

  async update(
    actor: Actor,
    propertyId: string,
    days: number,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<SettlementLagDto> {
    const e = await enter(this.d, actor, propertyId, 'payment_settings:update', meta, { type: 'payment_settings' });
    if (!e.ok) return e;
    if (!(await this.d.flags.isEnabled(e.value.tenantId, 'pay.settlement_import'))) return disabled();
    if (!isSettlementLagDays(days)) return lagInvalid();
    return auditDenialAfter(this.d, actor, 'payment_settings:update', e.value, propertyId, meta, () =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          // The posting gate first (it creates the billing row when absent), then the shared version (ADR-0015).
          const gate = await tx.settings.lockGateForUpdate();
          if (gate.version !== expectedVersion) abort(versionConflict());
          const before = (await tx.paymentSettings.settlementLagDays())?.days ?? DEFAULT_SETTLEMENT_LAG_DAYS;
          if (!(await tx.paymentSettings.saveSettlementLagDays(days, expectedVersion))) abort(versionConflict());
          await tx.audit.record({
            ...auditBy(actor, meta),
            action: 'receivables.settlement_lag.updated',
            entityType: 'payment_settings',
            entityId: propertyId,
            tenantId: e.value.tenantId,
            propertyId,
            before: { settlementLagDays: before },
            after: { settlementLagDays: days },
          });
          return ok({ settlementLagDays: days, version: expectedVersion + 1 });
        }),
      ),
    );
  }
}

/** One delivered `receivables.settlement.unmatched.v1` event (ids and counts only). */
export interface SettlementUnmatchedInput {
  readonly eventId: string;
  readonly tenantId: string;
  readonly propertyId: string;
  readonly payload: SettlementUnmatchedPayload;
}

/**
 * I5 slice 9 fix (C6, NFR-13, ADR-0006): the consumer that raises the unmatched alert of an import. At least once: the alert is
 * raised before the inbox row is written, so a crash between the two raises it again on redelivery and never loses it; an event
 * already in the inbox raises nothing; concurrent deliveries of one event are serialised by a lock on the event (fix pass 2).
 */
export class SettlementUnmatchedAlerter {
  constructor(private readonly d: { readonly uow: ReceivablesUnitOfWork; readonly alerts: SettlementAlertSink }) {}

  async handle(input: SettlementUnmatchedInput): Promise<'alerted' | 'duplicate'> {
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    return this.d.uow.run(scope, async (tx) => {
      // Fix pass 2 (F3, C6): the event's subject is locked before the seen check and held through the alert and the inbox
      // record, so simultaneous deliveries run one after the other and raise one alert; a crash rolls the lock and the record
      // back together, so the redelivery alerts again (at least once).
      await tx.inbox.lock(`${SETTLEMENT_ALERT_CONSUMER}:${input.eventId}`);
      if (await tx.inbox.seen(SETTLEMENT_ALERT_CONSUMER, input.eventId)) return 'duplicate' as const;
      const c = input.payload.counts;
      this.d.alerts.alert(SETTLEMENT_UNMATCHED_ALERT, {
        tenantId: input.tenantId,
        propertyId: input.propertyId,
        importId: input.payload.importId,
        collectingEntityId: input.payload.collectingEntityId,
        flagged: input.payload.flagged,
        amountMismatch: c.amountMismatch,
        unknown: c.unknown,
        missing: c.missing,
        duplicateLine: c.duplicateLine,
        nonPaymentEntry: c.nonPaymentEntry,
      });
      await tx.inbox.record(SETTLEMENT_ALERT_CONSUMER, input.eventId, input.tenantId);
      return 'alerted' as const;
    });
  }
}
