import {
  applyDecorators,
  createParamDecorator,
  Inject,
  Injectable,
  SetMetadata,
  type ExecutionContext,
  type NestInterceptor,
  type CallHandler,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { requestFingerprint, validateIdempotencyKey } from '@propsquare/platform';
import type { Request } from 'express';
import type { Observable } from 'rxjs';
import { ApiError } from './api-error';

/**
 * ADR-0007 Idempotency-Key, HTTP side. The use case does the replay (inside its transaction, see
 * `idempotentWrite` in application-kernel); this interceptor only validates the header and binds
 * `{ key, requestHash }` to the request for the controller.
 *
 * How to mark a write (slice 3 marks `POST /bookings`):
 *   - the route entry in the contract table has `idempotent: true` (documents the header in OpenAPI);
 *   - the controller method has `@Idempotent()` and takes `@IdempotencyKey() idem: BoundIdempotency`.
 *
 * Checks, in order, after authentication (guards run first, so an anonymous caller gets 401, not 400):
 *   missing or empty header   -> 400 IDEMPOTENCY_KEY_REQUIRED
 *   malformed header          -> 400 IDEMPOTENCY_KEY_INVALID
 * The request hash covers method, the concrete path (path parameters included, query string excluded) and the
 * canonical body. The same key on another booking, amenity or property is therefore a reuse (M1), and a replay
 * returns only the first response for that same resource. Tenant and actor scope the stored key
 * (see PgIdempotencyLedger), so a key never crosses users or tenants.
 */
export const IDEMPOTENT = 'propsquare:idempotent';
/** OQ-85: the route's controller computes the request hash (a keyed one); the interceptor computes none. */
export const IDEMPOTENT_HASHED_BY_CONTROLLER = 'propsquare:idempotent:hashed-by-controller';
export const Idempotent = (options: { readonly hashedByController?: boolean } = {}) =>
  applyDecorators(
    SetMetadata(IDEMPOTENT, true),
    SetMetadata(IDEMPOTENT_HASHED_BY_CONTROLLER, options.hashedByController === true),
  );

const BOUND = Symbol.for('propsquare.idempotency');
export interface BoundIdempotency {
  readonly key: string;
  readonly requestHash: string;
}
type WithBinding = Request & { [BOUND]?: BoundIdempotency };

/** The validated key and request hash; the route must be `@Idempotent()`. */
export const IdempotencyKey = createParamDecorator((_: unknown, ctx: ExecutionContext): BoundIdempotency => {
  const bound = ctx.switchToHttp().getRequest<WithBinding>()[BOUND];
  if (!bound) throw new Error('IdempotencyKey used on a route without @Idempotent()');
  return bound;
});

/**
 * The Idempotency-Key of a route that accepts a request without one (a dry run, a commit needs it). The same validation
 * and the same 400 codes as the decorator apply (ADR-0007).
 */
export function requiredIdempotencyKey(raw: string | undefined): string {
  const check = validateIdempotencyKey(raw);
  if (!check.ok) throw new ApiError(400, check.code, MESSAGES[check.code]);
  return check.key;
}

const MESSAGES: Record<'IDEMPOTENCY_KEY_REQUIRED' | 'IDEMPOTENCY_KEY_INVALID', string> = {
  IDEMPOTENCY_KEY_REQUIRED: 'This request needs an Idempotency-Key header',
  IDEMPOTENCY_KEY_INVALID: 'The Idempotency-Key header must be a UUID or 16 to 128 letters, digits, "_", "." or "-"',
};

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const marked = this.reflector.getAllAndOverride<boolean>(IDEMPOTENT, [ctx.getHandler(), ctx.getClass()]);
    if (!marked) return next.handle();

    const req = ctx.switchToHttp().getRequest<WithBinding>();
    const check = validateIdempotencyKey(req.header('idempotency-key') ?? undefined);
    if (!check.ok) {
      throw new ApiError(400, check.code, MESSAGES[check.code]);
    }
    const byController = this.reflector.getAllAndOverride<boolean>(IDEMPOTENT_HASHED_BY_CONTROLLER, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    req[BOUND] = {
      key: check.key,
      // OQ-85: a controller that sets byController replaces this value with its keyed hash before any write.
      requestHash: byController
        ? ''
        : requestFingerprint({
            method: req.method,
            // The concrete path, parameters included (M1): the same key on another resource is a reuse. req.path has no query.
            route: req.path,
            body: req.body,
          }),
    };
    return next.handle();
  }
}
