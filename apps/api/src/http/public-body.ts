import type { NextFunction, Request, Response } from 'express';

/** OQ-160 / F4: the public receipt verification route reads its own body (with or without a query string). */
export const PUBLIC_VERIFICATION_PATH = /^\/api\/v1\/public\/receipts\/verifications\/?(\?|$)/;
/** The most of a verification body that is kept: a token is 44 characters; anything longer is no token. */
export const PUBLIC_VERIFICATION_BODY_LIMIT = 4096;

/**
 * F4 (I5 slice 6 fix): the verification route's body is read here as text, bounded, and never refused: a body over the limit is
 * dropped (null) and read to its end, so no parser answers 400 or 413 and every malformed input reaches the route, which answers
 * the same bare 404 after counting its source (NFR-07). The body is marked read, so the JSON and form parsers skip it. Nothing
 * of it is logged.
 */
export function boundedPublicBody() {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (req.method !== 'POST' || !PUBLIC_VERIFICATION_PATH.test(req.url ?? '')) return next();
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (body: string | null) => {
      if (done) return;
      done = true;
      const r = req as Request & { body: unknown; _body?: boolean };
      r.body = body;
      r._body = true;
      next();
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= PUBLIC_VERIFICATION_BODY_LIMIT) chunks.push(chunk);
    });
    req.on('end', () => finish(size <= PUBLIC_VERIFICATION_BODY_LIMIT ? Buffer.concat(chunks).toString('utf8') : null));
    req.on('error', () => finish(null));
  };
}
