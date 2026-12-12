import { Controller, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import { MessagingWebhookParams } from '@propsquare/contracts';
import type { Request } from 'express';
import { SERVICES, type AppServices } from '../composition/tokens';
import { Meta, Public } from '../http/decorators';
import { parse, unwrap } from '../http/result';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-333): the status webhook of a messaging provider. Unauthenticated: the
 * signature over the exact bytes is the only proof, so the body arrives raw (create-app registers the raw parser for this route)
 * and is read by the use case only after it is verified. Exempt from the client-version check. Nothing of the body or the headers
 * is logged.
 */
@Controller({ path: 'webhooks/messaging', version: '1' })
export class MessagingWebhookController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Public()
  @Post(':provider')
  @HttpCode(200)
  async receive(@Param() params: unknown, @Meta() meta: RequestMeta, @Req() req: Request) {
    const p = parse(MessagingWebhookParams, params);
    const raw: unknown = req.body;
    const rawBody = Buffer.isBuffer(raw) ? new Uint8Array(raw) : new Uint8Array();
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
    return unwrap(await this.s.communications.webhooks.receive(p.provider, { rawBody, headers }, meta));
  }
}
