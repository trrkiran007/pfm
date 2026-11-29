import { Body, Controller, Get, Inject, Param, Patch, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  GatewayCredentialItemParams,
  PatchPaymentSettingsBody,
  PutGatewayCredentialBody,
  razorpayWebhookPath,
  ReceivablesParams,
} from '@propsquare/contracts';
import type { GatewayCredentialView, PaymentSettingsView } from '@propsquare/application-receivables';
import type { Actor } from '@propsquare/shared-kernel';
import { CurrentActor, Meta } from '../http/decorators';
import { Idempotent, IdempotencyKey, type BoundIdempotency } from '../http/idempotency';
import { parse, unwrap } from '../http/result';
import { SERVICES, type AppServices } from '../composition/tokens';

/**
 * I5 slice 1 receivables: payment settings (PAY-02, BR-PAY-06, BR-PAY-07, OQ-103) and the write-only gateway credential of a
 * collecting entity (PAY-08, BR-PAY-09, OQ-97). Controllers parse, call the use case and map the result; the rules and the
 * permissions live in the application layer (CLAUDE.md section 4). No secret is returned by any route here.
 */
/**
 * PAY-08 (review m6) / OQ-143: the response adds the webhook route of the credential, built in the contracts from the tenant the
 * request runs in (the use case answered for that tenant) and the credential id.
 */
const withWebhookPath = (actor: Actor, view: GatewayCredentialView) => ({
  ...view,
  webhookPath:
    view.credentialId && actor.activeTenantId ? razorpayWebhookPath(actor.activeTenantId, view.credentialId) : null,
});

/**
 * BR-MNY-01 (review m2): the domain holds paise as bigint; JSON carries them as integers no larger than 2^53-1. The request is
 * parsed by the contract first (whole numbers in range, else 400), then converted here; the view converts back.
 */
const toNumber = (v: bigint | null): number | null => (v === null ? null : Number(v));
const toBigint = (v: number | null | undefined): bigint | null | undefined =>
  v === undefined ? undefined : v === null ? null : BigInt(v);

const settingsView = (v: PaymentSettingsView) => ({
  ...v,
  partialMinimumMinor: toNumber(v.partialMinimumMinor),
  frontDeskCashLimitMinor: Number(v.frontDeskCashLimitMinor),
  bounceChargeMinor: toNumber(v.bounceChargeMinor),
});

@Controller({ path: 'properties', version: '1' })
export class ReceivablesPaymentsController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  /** OQ-85: the request hash is keyed; a body with a gateway secret is never stored in clear. */
  private keyedHash(req: Request, body: unknown): string {
    return this.s.receivables.requestHash({ method: req.method, route: req.path, body });
  }

  /** PAY-02 / BR-PAY-07: the payment settings of the property (defaults until changed). */
  @Get(':propertyId/payment-settings')
  async getPaymentSettings(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(ReceivablesParams, params);
    return settingsView(unwrap(await this.s.receivables.payments.get(actor, p.propertyId, meta)));
  }

  /** PAY-02 / BR-PAY-06 / BR-PAY-07 / OQ-103: change the settings the patch names, at the stored version. */
  @Patch(':propertyId/payment-settings')
  async updatePaymentSettings(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
  ) {
    const p = parse(ReceivablesParams, params);
    const { version, partialMinimumMinor, frontDeskCashLimitMinor, bounceChargeMinor, ...rest } = parse(
      PatchPaymentSettingsBody,
      body,
    );
    const patch = {
      ...rest,
      partialMinimumMinor: toBigint(partialMinimumMinor),
      frontDeskCashLimitMinor: toBigint(frontDeskCashLimitMinor) ?? undefined,
      bounceChargeMinor: toBigint(bounceChargeMinor),
    };
    return settingsView(unwrap(await this.s.receivables.payments.update(actor, p.propertyId, patch, version, meta)));
  }

  /** PAY-08: the masked credential of the collecting entity (configured false when none is stored). */
  @Get(':propertyId/collecting-entities/:entityId/gateway-credential')
  async getGatewayCredential(@CurrentActor() actor: Actor, @Param() params: unknown, @Meta() meta: RequestMeta) {
    const p = parse(GatewayCredentialItemParams, params);
    return withWebhookPath(actor, unwrap(await this.s.receivables.gateway.get(actor, p.propertyId, p.entityId, meta)));
  }

  /** PAY-08 / BR-PAY-09: store the credential (write-only), replacing the live one. Tenant administrator only. */
  @Put(':propertyId/collecting-entities/:entityId/gateway-credential')
  @Idempotent({ hashedByController: true })
  async putGatewayCredential(
    @CurrentActor() actor: Actor,
    @Param() params: unknown,
    @Body() body: unknown,
    @Meta() meta: RequestMeta,
    @IdempotencyKey() idem: BoundIdempotency,
    @Req() req: Request,
  ) {
    const p = parse(GatewayCredentialItemParams, params);
    const b = parse(PutGatewayCredentialBody, body);
    const r = unwrap(
      await this.s.receivables.gateway.put(
        actor,
        p.propertyId,
        p.entityId,
        {
          keyId: b.keyId,
          keySecret: b.keySecret,
          webhookSecret: b.webhookSecret,
          idempotency: { key: idem.key, requestHash: this.keyedHash(req, body) },
        },
        meta,
      ),
    );
    return withWebhookPath(actor, r.body);
  }
}
