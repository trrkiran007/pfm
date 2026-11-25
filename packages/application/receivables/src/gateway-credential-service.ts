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
import { domainError, err, ok, type Actor, type DomainError } from '@propsquare/shared-kernel';
import { auditDenialAfter, enter, invalidState, requireTenantAdmin, versionConflict } from './access';
import type { R, ReceivablesDeps } from './ports';

export interface PutGatewayCredentialInput {
  readonly keyId: string;
  readonly keySecret: string;
  readonly webhookSecret: string;
  readonly idempotency: { readonly key: string; readonly requestHash: string };
}

/**
 * PAY-08 / BR-PAY-09: what the API shows of a gateway credential. Only the masked key id, the provider, whether one is
 * configured and the webhook path leave the server; the secrets never do (write-only). `webhookPath` is the route a
 * Razorpay webhook is configured to call for this credential (the endpoint itself is slice 4).
 */
export interface GatewayCredentialView {
  readonly collectingEntityId: string;
  readonly credentialId: string | null;
  readonly provider: 'razorpay';
  readonly configured: boolean;
  readonly keyIdMasked: string | null;
  readonly updatedAt: string | null;
  readonly webhookPath: string | null;
}

const KEY_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** Printable ASCII without spaces, 8 to 256 characters: never a control character or a NUL byte. */
const SECRET = /^[\x21-\x7e]{8,256}$/;

const invalid = (field: string, message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);

/** The key id as the API shows it: every character but the last four is hidden (short ids are fully hidden). */
export function maskKeyId(keyId: string): string {
  if (keyId.length <= 8) return 'X'.repeat(keyId.length);
  return `${'X'.repeat(keyId.length - 4)}${keyId.slice(-4)}`;
}

export const webhookPathOf = (credentialId: string): string => `/api/v1/webhooks/payments/razorpay/${credentialId}`;

/** What the view shows of one live credential (never a secret). */
interface ShownCredential {
  readonly id: string;
  readonly keyId: string;
  readonly updatedAt: Date;
}

const viewOf = (entityId: string, row: ShownCredential | null): GatewayCredentialView =>
  row
    ? {
        collectingEntityId: entityId,
        credentialId: row.id,
        provider: 'razorpay',
        configured: true,
        keyIdMasked: maskKeyId(row.keyId),
        updatedAt: row.updatedAt.toISOString(),
        webhookPath: webhookPathOf(row.id),
      }
    : {
        collectingEntityId: entityId,
        credentialId: null,
        provider: 'razorpay',
        configured: false,
        keyIdMasked: null,
        updatedAt: null,
        webhookPath: null,
      };

/** PAY-08 / BR-PAY-09 / OQ-97: the merchant credential of one collecting entity, write-only. */
export class GatewayCredentialService {
  constructor(private readonly d: ReceivablesDeps) {}

  /** The masked view of the live credential of the entity (configured false when none). Writes nothing. */
  async get(actor: Actor, propertyId: string, entityId: string, meta: RequestMeta): R<GatewayCredentialView> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:read', meta, {
      type: 'gateway_credential',
      id: entityId,
    });
    if (!e.ok) return e;
    return auditDenialAfter(this.d, actor, 'billing_setup:read', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const entity = await tx.entities.get(entityId);
          if (!entity) return deny({ type: 'collecting_entity', id: entityId });
          return ok(viewOf(entityId, await tx.gatewayCredentials.liveFor(entityId)));
        }),
      ),
    );
  }

  /**
   * PAY-08: store the credential of the entity, replacing the live one. Tenant administrator only (OQ-73). The secrets are sealed
   * under a new data key before the row is written; the audit row keeps the masked key id and the ids only. Idempotent (ADR-0007).
   */
  async put(
    actor: Actor,
    propertyId: string,
    entityId: string,
    input: PutGatewayCredentialInput,
    meta: RequestMeta,
  ): R<IdempotentResponse<GatewayCredentialView>> {
    const e = await enter(this.d, actor, propertyId, 'billing_setup:update', meta, {
      type: 'gateway_credential',
      id: entityId,
    });
    if (!e.ok) return e;
    const admin = requireTenantAdmin(e.value, 'billing_setup:update');
    if (!admin.ok) return admin;
    const keyId = typeof input.keyId === 'string' ? input.keyId.trim() : '';
    if (!KEY_ID.test(keyId)) return err(invalid('keyId', 'must be 1 to 100 letters, digits, hyphens or underscores'));
    if (typeof input.keySecret !== 'string' || !SECRET.test(input.keySecret))
      return err(invalid('keySecret', 'must be 8 to 256 printable characters without spaces'));
    if (typeof input.webhookSecret !== 'string' || !SECRET.test(input.webhookSecret))
      return err(invalid('webhookSecret', 'must be 8 to 256 printable characters without spaces'));

    const stored = await this.d.uow.storedIdempotency(
      { tenantId: e.value.tenantId, propertyId },
      actor.userId,
      input.idempotency.key,
    );
    if (stored && stored.statusCode !== null) {
      if (stored.requestHash !== input.idempotency.requestHash)
        return err(
          appError(
            AppErrorCodes.IDEMPOTENCY_KEY_REUSED,
            'This Idempotency-Key was already used for a different request',
          ),
        );
      return ok({ status: stored.statusCode, body: stored.response as GatewayCredentialView, replayed: true });
    }

    return auditDenialAfter(this.d, actor, 'billing_setup:update', e.value, propertyId, meta, (deny) =>
      abortable(() =>
        this.d.uow.run({ tenantId: e.value.tenantId, propertyId, userId: actor.userId }, async (tx) => {
          const entity = await tx.entities.get(entityId, { forUpdate: true });
          if (!entity) return deny({ type: 'collecting_entity', id: entityId });
          if (entity.cancelledAt !== null) abort(invalidState('the collecting entity is cancelled'));
          return ok(
            await idempotentWrite(
              tx.idempotency,
              {
                key: input.idempotency.key,
                tenantId: e.value.tenantId,
                actorId: actor.userId,
                requestHash: input.idempotency.requestHash,
                now: this.d.clock.now(),
              },
              async () => {
                const id = this.d.ids.next();
                const sealed = await this.d.gatewaySecrets.seal(
                  { keySecret: input.keySecret, webhookSecret: input.webhookSecret },
                  id,
                );
                const previous = await tx.gatewayCredentials.liveFor(entityId, { forUpdate: true });
                if (previous && !(await tx.gatewayCredentials.markReplaced(previous.id, id, previous.version)))
                  abort(versionConflict());
                await tx.gatewayCredentials.insertLive({
                  id,
                  collectingEntityId: entityId,
                  provider: 'razorpay',
                  keyId,
                  kekVersion: sealed.kekVersion,
                  wrappedDek: sealed.wrappedDek,
                  keySecretSealed: sealed.keySecretSealed,
                  webhookSecretSealed: sealed.webhookSecretSealed,
                });
                await tx.audit.record({
                  ...auditBy(actor, meta),
                  action: 'receivables.gateway_credential.saved',
                  entityType: 'gateway_credential',
                  entityId: id,
                  tenantId: e.value.tenantId,
                  propertyId,
                  before: previous ? { credentialId: previous.id, keyIdMasked: maskKeyId(previous.keyId) } : null,
                  after: {
                    credentialId: id,
                    collectingEntityId: entityId,
                    keyIdMasked: maskKeyId(keyId),
                    replaced: previous !== null,
                  },
                });
                return { status: 200, body: viewOf(entityId, { id, keyId, updatedAt: this.d.clock.now() }) };
              },
            ),
          );
        }),
      ),
    );
  }
}
