import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { Actor } from '@propsquare/shared-kernel';
import type { Request } from 'express';
import { actorOf, metaOf } from './request-context';

export const IS_PUBLIC = 'propsquare:isPublic';
/** Route needs no access token (sign-in, refresh, invitation acceptance, health). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** The authenticated actor; the global AuthGuard guarantees it exists on non-public routes. */
export const CurrentActor = createParamDecorator((_: unknown, ctx: ExecutionContext): Actor => {
  const actor = actorOf(ctx.switchToHttp().getRequest<Request>());
  if (!actor) throw new Error('CurrentActor used on a public route');
  return actor;
});

export const Meta = createParamDecorator((_: unknown, ctx: ExecutionContext) =>
  metaOf(ctx.switchToHttp().getRequest<Request>()),
);
