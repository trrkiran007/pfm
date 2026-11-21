import type { RequestMeta } from '@propsquare/application-kernel';
import type { Actor } from '@propsquare/shared-kernel';
import type { Request } from 'express';
import { requestIdOf } from './request-id';

const ACTOR = Symbol.for('propsquare.actor');
type WithActor = Request & { [ACTOR]?: Actor };

export const setActor = (req: Request, actor: Actor): void => {
  (req as WithActor)[ACTOR] = actor;
};

export const actorOf = (req: Request): Actor | undefined => (req as WithActor)[ACTOR];

/** Who/when/where for audit (ADM-01). IP honours `trust proxy` configured on the app. */
export const metaOf = (req: Request): RequestMeta => ({
  requestId: requestIdOf(req),
  ip: req.ip ?? null,
  userAgent: req.header('user-agent')?.slice(0, 512) ?? null,
});
