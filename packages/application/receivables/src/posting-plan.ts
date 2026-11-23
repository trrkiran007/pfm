import { ReceivablesErrorCodes } from '@propsquare/domain-receivables';
import {
  compareLocalDate,
  domainError,
  err,
  ok,
  type DomainError,
  type LocalDate,
  type Result,
} from '@propsquare/shared-kernel';

/**
 * The pure rules that decide what a posting may use (OQ-67, BR-RWA-01, OQ-64). The transaction reads the rows and then
 * calls these; they hold no state and do no I/O, so every rule has a test that names it.
 */

/** One collecting entity as the issuing rule sees it: its period and whether its change was cancelled. */
export interface EntityWindow {
  readonly id: string;
  readonly effectiveFrom: LocalDate;
  readonly effectiveTo: LocalDate | null;
  readonly cancelled: boolean;
}

/**
 * OQ-67 / BR-RWA-01: the entity that issues on `today` (the property-local posting day). A scheduled change that has not
 * yet taken effect makes posting refuse until it does (ENTITY_CHANGE_PENDING); no entity in force is NO_COLLECTING_ENTITY.
 */
export function resolveIssuer(entities: readonly EntityWindow[], today: LocalDate): Result<EntityWindow, DomainError> {
  const live = entities.filter((e) => !e.cancelled);
  if (live.some((e) => compareLocalDate(e.effectiveFrom, today) > 0))
    return err(
      domainError(
        ReceivablesErrorCodes.ENTITY_CHANGE_PENDING,
        'A collecting entity change takes effect the next day; posting resumes then',
      ),
    );
  const inForce = live.find(
    (e) =>
      compareLocalDate(e.effectiveFrom, today) <= 0 &&
      (e.effectiveTo === null || compareLocalDate(e.effectiveTo, today) > 0),
  );
  if (!inForce)
    return err(
      domainError(ReceivablesErrorCodes.NO_COLLECTING_ENTITY, 'No collecting entity is in force for this property'),
    );
  return ok(inForce);
}

/** What an account is: a unit (billed to its primary occupant, if any) or a member. */
export type BillTarget =
  | { readonly kind: 'unit'; readonly occupantMemberId: string | null }
  | { readonly kind: 'member'; readonly memberId: string };

/**
 * OQ-64: the person an invoice is addressed to. A vacant unit has none; the account is still billed. The name comes from
 * the residency read of display data, and is sealed by the caller (OQ-78).
 */
export function billToOf(
  target: BillTarget,
  namesByMemberId: ReadonlyMap<string, string>,
): { readonly memberId: string; readonly name: string } | null {
  const memberId = target.kind === 'unit' ? target.occupantMemberId : target.memberId;
  if (memberId === null) return null;
  const name = namesByMemberId.get(memberId);
  return name === undefined ? null : { memberId, name };
}
