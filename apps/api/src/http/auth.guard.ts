import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { IdentityQueries } from '@propsquare/application-identity/public';
import { PlatformErrorCodes } from '@propsquare/contracts';
import type { Request } from 'express';
import { IDENTITY_QUERIES } from '../composition/tokens';
import { ApiError } from './api-error';
import { IS_PUBLIC } from './decorators';
import { setActor } from './request-context';

/**
 * Global guard (IAM-05, ADR-0013): every non-public route needs a valid Bearer access token whose
 * session is active. Tokens are only accepted in the Authorization header (API-02, no cookies).
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(IDENTITY_QUERIES) private readonly identity: IdentityQueries,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()])) return true;
    const req = ctx.switchToHttp().getRequest<Request>();
    const header = req.header('authorization') ?? '';
    const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec(header);
    if (!match?.[1]) throw new ApiError(401, PlatformErrorCodes.UNAUTHENTICATED, 'Sign in to continue');
    const actor = await this.identity.resolveActor(match[1]);
    if (!actor) throw new ApiError(401, PlatformErrorCodes.UNAUTHENTICATED, 'Your session has ended; sign in again');
    setActor(req, actor);
    return true;
  }
}
