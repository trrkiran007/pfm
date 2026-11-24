import {
  abort,
  abortable,
  appError,
  AppErrorCodes,
  auditBy,
  idempotentWrite,
  type IdempotentResponse,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  err,
  ok,
  type Actor,
  type DomainError,
  type LocalDate,
  type Permission,
  type Result,
} from '@propsquare/shared-kernel';
import { canViewAccount, type VisibleAccount, type ConsumerFacts } from './consumer-access';
import { auditDenialAfter, enter } from './access';
import { DEFAULT_SIGNED_LINK_SECONDS, signedLinkSecondsOf } from '@propsquare/domain-receivables';
import { checkRange, statementInTx, type StatementDto, type StatementLineDto, type StatementRange } from './statements';
import { statementPdfKey } from './storage-keys';
import { releaseRenderClaim, takeRenderClaim } from './render-claim';
import { presignDocumentLink } from './document-links';
import type { CollectingEntityRow, R, ReceivablesDeps, ReceivablesObjectStore, StatementExportRow } from './ports';
import { STATEMENT_REQUESTED } from './events';

/** The inbox name of the statement renderer (ADR-0006); its own retry budget in the worker. */
export const STATEMENT_RENDERER_CONSUMER = 'receivables.statement-renderer';
export { DEFAULT_SIGNED_LINK_SECONDS };
/** C2 (fix 3, BIL-13, ADR-0007): the default requests per member per hour for statement exports (the stored setting wins). */
export const DEFAULT_STATEMENT_EXPORTS_PER_MEMBER_HOUR = 20;
/** C2: the window of the per-member limit, in milliseconds. */
export const STATEMENT_EXPORT_WINDOW_MS = 60 * 60 * 1000;

/** BIL-13 API view of one export: its state, and a signed link once it is rendered. Ids and dates only, never a number. */
export interface StatementExportDto {
  readonly id: string;
  readonly accountId: string;
  readonly from: string;
  readonly to: string;
  readonly state: 'requested' | 'rendered';
  readonly url: string | null;
  readonly urlExpiresAt: string | null;
}

/** What a statement PDF shows: the statement the ledger gives for the period, nothing read from elsewhere. */
export interface StatementDocumentSnapshot {
  readonly exportId: string;
  readonly from: string;
  readonly to: string;
  /** m13 (fix 3, BIL-13): the issuer (the collecting entity in force at the period end), the property and the account. */
  readonly issuerName: string | null;
  readonly propertyName: string | null;
  /** 'Unit <code>' for a unit account, 'Member account' for a member's own account (no name, OQ-78). */
  readonly accountLabel: string;
  readonly opening: StatementDto['opening'];
  readonly lines: readonly StatementLineDto[];
  readonly closing: StatementDto['closing'];
}

/** The port the worker binds to the statement template and the headless renderer (ADR-0003, OQ-79). */
export interface StatementPdfRenderer {
  renderStatement(snapshot: StatementDocumentSnapshot): Promise<Uint8Array>;
}

export type StatementRenderOutcome = 'rendered' | 'duplicate' | 'not_found' | 'in_progress';

/**
 * Who may request or read an export (BR-ACC-01 / BR-ACC-02). Staff pass `invoice:read` and admit every account of the
 * property; a consumer passes `member:read` and admits only the accounts of their own facts (canViewAccount).
 */
export interface ExportGate {
  readonly permission: Permission;
  /** `own` for a consumer: the grant covers only their units and memberships (the admit check decides the rest). */
  readonly scope: 'unrestricted' | 'own';
  admit(account: VisibleAccount): boolean;
}

/** The staff gate: the caller's permission on the property, every account of it. */
export const STAFF_EXPORT_GATE: ExportGate = { permission: 'invoice:read', scope: 'unrestricted', admit: () => true };

/** The consumer gate: the consumer's own facts decide which accounts are theirs (BR-ACC-02). */
export const consumerExportGate = (facts: ConsumerFacts): ExportGate => ({
  permission: 'invoice:read',
  scope: 'own',
  admit: (account) => canViewAccount(account, facts),
});

export interface StatementExportStorage {
  readonly objects: ReceivablesObjectStore;
  /** Bound by the worker only: the API requests and reads exports, it never renders them. */
  readonly renderer?: StatementPdfRenderer;
  /** R1: the lifetime for a property that has no billing row yet (the stored setting wins once it exists). */
  readonly linkSeconds?: number;
}

/**
 * m13 (fix 3, BIL-13): the issuer of a statement is the collecting entity in force on the period's last day, else the
 * latest entity not cancelled (an entity cancelled before the period end is not the issuer of it).
 */
function issuerAt(entities: readonly CollectingEntityRow[], on: LocalDate): CollectingEntityRow | null {
  const live = entities.filter((e) => e.cancelledAt === null);
  const inForce = live.find((e) => e.effectiveFrom <= on && (e.effectiveTo === null || e.effectiveTo > on));
  if (inForce) return inForce;
  return (
    live.filter((e) => e.effectiveFrom <= on).sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? 1 : -1))[0] ?? null
  );
}

function dtoOf(row: StatementExportRow, url: string | null, urlExpiresAt: string | null): StatementExportDto {
  return {
    id: row.id,
    accountId: row.accountId,
    from: row.periodFrom,
    to: row.periodTo,
    state: row.state,
    url,
    urlExpiresAt,
  };
}

/**
 * BIL-13 / BR-ACC-01 / ADR-0006: statement exports. A request writes the export row and `statement.requested.v1` in one
 * transaction (with an Idempotency-Key: the same key and payload replay the first result, another payload is refused). The
 * consumer renders the statement from the ledger once, to its UUID key, and marks the export rendered; a rendered export is
 * final. Reads are by id under the caller's permission, and a missing or other-account export is not found.
 */
export class StatementExportService {
  constructor(
    private readonly d: ReceivablesDeps,
    private readonly storage: Pick<StatementExportStorage, 'objects' | 'renderer' | 'linkSeconds'>,
  ) {
    const fallback = storage.linkSeconds ?? DEFAULT_SIGNED_LINK_SECONDS;
    if (!signedLinkSecondsOf(fallback).ok)
      throw new Error('the statement link lifetime is outside its bounds (API-07)');
  }

  private fallbackSeconds(): number {
    return this.storage.linkSeconds ?? DEFAULT_SIGNED_LINK_SECONDS;
  }

  async request(
    actor: Actor,
    propertyId: string,
    accountId: string,
    range: StatementRange,
    idem: { readonly key: string; readonly requestHash: string },
    meta: RequestMeta,
    gate: ExportGate = STAFF_EXPORT_GATE,
  ): R<IdempotentResponse<StatementExportDto>> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      gate.permission,
      meta,
      { type: 'billable_account', id: accountId },
      gate.scope,
    );
    if (!e.ok) return e;
    const dates = checkRange(range);
    if (!dates.ok) return dates;
    const tenantId = e.value.tenantId;
    return auditDenialAfter(this.d, actor, gate.permission, e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId, propertyId, userId: actor.userId }, async (tx) => {
          // m6 (fix 3, BR-ACC-02): the admit check comes before the idempotent replay, so a stored answer is never given to
          // a caller who may no longer see the account. A refused caller's key is not used up (nothing is claimed).
          const account = await tx.accounts.get(accountId);
          if (!account || !gate.admit(account)) return deny({ type: 'billable_account', id: accountId });
          const written = await idempotentWrite(
            tx.idempotency,
            {
              key: idem.key,
              tenantId,
              actorId: actor.userId,
              requestHash: idem.requestHash,
              now: this.d.clock.now(),
            },
            async () => {
              // C2 (fix 3, BIL-13, ADR-0007): a consumer's requests are limited per member per hour by the stored setting.
              // Runs only for a new key, so a replay is never charged; staff are not limited. A refusal rolls the claim back.
              if (gate.scope === 'own') {
                const settings = await tx.settings.get();
                const limit = settings?.statementExportsPerMemberHour ?? DEFAULT_STATEMENT_EXPORTS_PER_MEMBER_HOUR;
                const since = new Date(this.d.clock.now().getTime() - STATEMENT_EXPORT_WINDOW_MS);
                const made = await tx.statementExports.countRequestedSince(actor.userId, since);
                if (made >= limit)
                  abort(
                    appError(AppErrorCodes.RATE_LIMITED, 'Too many statement exports this hour; try again later', [
                      { window: '1h', limit },
                    ]),
                  );
              }
              const id = this.d.ids.next();
              const row: StatementExportRow = {
                id,
                tenantId,
                propertyId,
                accountId,
                periodFrom: dates.value.from,
                periodTo: dates.value.to,
                state: 'requested',
                pdfKey: null,
                renderedAt: null,
                createdAt: this.d.clock.now(),
                version: 1,
              };
              await tx.statementExports.insert(row);
              await tx.outbox.append({
                type: STATEMENT_REQUESTED,
                tenantId,
                propertyId,
                aggregateId: id,
                payload: {
                  statementExportId: id,
                  accountId,
                  periodFrom: row.periodFrom,
                  periodTo: row.periodTo,
                },
              });
              await tx.audit.record({
                action: 'receivables.statement-export.requested',
                entityType: 'statement_export',
                entityId: id,
                tenantId,
                propertyId,
                ...auditBy(actor, meta),
                after: { accountId, periodFrom: row.periodFrom, periodTo: row.periodTo },
              });
              return { status: 201, body: dtoOf(row, null, null) };
            },
          );
          return ok({ status: written.status, body: written.body, replayed: written.replayed });
        }),
      ),
    );
  }

  /** BIL-13: one export of the account, with a signed link once it is rendered (API-07). */
  async get(
    actor: Actor,
    propertyId: string,
    accountId: string,
    exportId: string,
    meta: RequestMeta,
    gate: ExportGate = STAFF_EXPORT_GATE,
  ): R<StatementExportDto> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      gate.permission,
      meta,
      { type: 'billable_account', id: accountId },
      gate.scope,
    );
    if (!e.ok) return e;
    const found: Result<{ readonly row: StatementExportRow; readonly lifetime: number }, DomainError> =
      await auditDenialAfter(this.d, actor, gate.permission, e.value, propertyId, meta, (deny) =>
        abortable(() =>
          this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
            const row = await tx.statementExports.get(exportId);
            if (!row || row.accountId !== accountId) return deny({ type: 'statement_export', id: exportId });
            const account = await tx.accounts.get(accountId);
            if (!account || !gate.admit(account)) return deny({ type: 'billable_account', id: accountId });
            // R1 / API-07: the link lifetime is the property's stored setting, read in this transaction.
            const stored = await tx.settings.get();
            return ok({ row, lifetime: stored?.signedLinkSeconds ?? this.fallbackSeconds() });
          }),
        ),
      );
    if (!found.ok) return found;
    const { row, lifetime } = found.value;
    if (row.state !== 'rendered' || row.pdfKey === null) return ok(dtoOf(row, null, null));
    const link = await presignDocumentLink(this.storage.objects, row.pdfKey, lifetime);
    if (!link.ok) return link;
    return ok(dtoOf(row, link.value.url, link.value.expiresAt));
  }

  /**
   * BIL-13: the consumer of statement.requested.v1 (actor-less). Renders the export from its ledger, stores it under its UUID
   * key and marks it rendered. A delivered event that is already in the inbox, or an export already rendered, renders nothing.
   */
  async renderRequested(input: {
    readonly tenantId: string;
    readonly propertyId: string;
    readonly exportId: string;
    readonly eventId: string;
  }): Promise<StatementRenderOutcome> {
    const scope = { tenantId: input.tenantId, propertyId: input.propertyId, userId: null };
    const renderer = this.storage.renderer;
    if (!renderer) throw new Error('no statement renderer is bound in this composition (BIL-13)');
    // F5 rework (CLAUDE.md 9): claim, render and store with no transaction open, then record in a short transaction.
    const ownerId = this.d.ids.next();
    const claim = await takeRenderClaim(
      this.d.uow,
      scope,
      {
        claimant: STATEMENT_RENDERER_CONSUMER,
        inboxConsumer: STATEMENT_RENDERER_CONSUMER,
        subjectId: input.exportId,
        eventId: input.eventId,
        ownerId,
        now: () => this.d.clock.now(),
      },
      async (tx) => {
        const row = await tx.statementExports.get(input.exportId);
        if (!row) return 'not_found';
        return row.state === 'rendered' ? 'duplicate' : null;
      },
    );
    if ('done' in claim) return claim.done;
    if ('busy' in claim) return 'in_progress';
    try {
      const base = await this.d.uow.snapshot(scope, async (tx) => {
        const row = await tx.statementExports.get(input.exportId);
        if (!row) return null;
        const built = await statementInTx(tx, row.accountId, { from: row.periodFrom, to: row.periodTo });
        if (!built.ok) throw new Error(`the statement of export ${row.id} could not be built: ${built.error.code}`);
        const account = await tx.accounts.get(row.accountId);
        const issuer = issuerAt(await tx.entities.listForProperty(), built.value.to as LocalDate);
        return {
          exportId: row.id,
          from: built.value.from,
          to: built.value.to,
          issuerName: issuer?.legalName ?? null,
          unitId: account?.unitId ?? null,
          opening: built.value.opening,
          lines: built.value.lines,
          closing: built.value.closing,
        };
      });
      if (base === null) {
        await releaseRenderClaim(this.d.uow, scope, STATEMENT_RENDERER_CONSUMER, input.exportId, ownerId);
        return 'not_found';
      }
      // m13 (fix 3, BIL-13): the property's name and the unit's code are published reads, taken outside the transaction.
      const { unitId, ...facts } = base;
      const property = await this.d.properties.find(input.tenantId, input.propertyId);
      const unit = unitId
        ? ((await this.d.parties.units(input.tenantId, input.propertyId, [unitId]))[0] ?? null)
        : null;
      const snapshot: StatementDocumentSnapshot = {
        ...facts,
        propertyName: property?.name ?? null,
        accountLabel: unitId === null ? 'Member account' : unit ? `Unit ${unit.code}` : 'Unit account',
      };
      // No transaction is open while the statement is rendered and stored (F5 rework, M4 lesson).
      const pdf = await renderer.renderStatement(snapshot);
      const key = statementPdfKey(input.tenantId, input.propertyId, input.exportId);
      await this.storage.objects.putObject(key, pdf, 'application/pdf');
      return await this.d.uow.run(scope, async (tx): Promise<StatementRenderOutcome> => {
        await tx.inbox.lock(`${STATEMENT_RENDERER_CONSUMER}:${input.exportId}`);
        await tx.renderClaims.release({ consumer: STATEMENT_RENDERER_CONSUMER, subjectId: input.exportId, ownerId });
        if (await tx.inbox.seen(STATEMENT_RENDERER_CONSUMER, input.eventId)) return 'duplicate';
        await tx.statementExports.markRendered(input.exportId, key, this.d.clock.now());
        await tx.inbox.record(STATEMENT_RENDERER_CONSUMER, input.eventId, input.tenantId);
        return 'rendered';
      });
    } catch (e) {
      await releaseRenderClaim(this.d.uow, scope, STATEMENT_RENDERER_CONSUMER, input.exportId, ownerId).catch(
        () => undefined,
      );
      throw e;
    }
  }
}
