import { REQUEST_ID_HEADER } from '@propsquare/contracts';
import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const KEY = Symbol.for('propsquare.requestId');

type WithId = Request & { [KEY]?: string };

/** Accept a well-formed inbound x-request-id, otherwise generate one; echo it on the response. */
export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const inbound = req.header(REQUEST_ID_HEADER);
  const id = inbound && SAFE_ID.test(inbound) ? inbound : randomUUID();
  (req as WithId)[KEY] = id;
  res.setHeader(REQUEST_ID_HEADER, id);
  next();
}

export function requestIdOf(req: Request): string {
  return (req as WithId)[KEY] ?? 'unknown';
}
