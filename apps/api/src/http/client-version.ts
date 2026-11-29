import { API_BASE_PATH, CLIENT_VERSION_HEADER, PlatformErrorCodes, type ErrorEnvelope } from '@propsquare/contracts';
import type { NextFunction, Request, Response } from 'express';
import { requestIdOf } from './request-id';
import { parseSemver, satisfiesMinimum } from './semver';

/**
 * Paths that must answer every client, however old: load balancer probes and inbound webhooks (H-4). I5 slice 4 fix (OQ-143,
 * contract-tester D4, architect m8): the payment webhook is served under `/api/v1/webhooks/`, so that prefix is exempt as well
 * as the root `/webhooks/` (look-alike prefixes are not).
 */
const EXEMPT = [`${API_BASE_PATH}/health`, '/webhooks/', `${API_BASE_PATH}/webhooks/`];

/**
 * API-05: clients send X-Client-Version; below the configured minimum the server answers
 * 426 CLIENT_UPDATE_REQUIRED. A missing header is allowed (scripts, E2E-09) but a malformed one is not.
 */
export function clientVersionMiddleware(minimum: string) {
  const min = parseSemver(minimum);
  if (!min) throw new Error(`MIN_CLIENT_VERSION is not semver: ${minimum}`);
  return (req: Request, res: Response, next: NextFunction): void => {
    const path = req.path;
    if (EXEMPT.some((p) => path === p || (p.endsWith('/') && path.startsWith(p)))) return next();
    const header = req.header(CLIENT_VERSION_HEADER);
    if (header === undefined) return next();
    const v = parseSemver(header);
    if (v && satisfiesMinimum(v, min)) return next();
    const body: ErrorEnvelope = {
      error: {
        code: v ? PlatformErrorCodes.CLIENT_UPDATE_REQUIRED : PlatformErrorCodes.VALIDATION_FAILED,
        message: v
          ? `Client version ${header} is no longer supported; update to ${minimum} or later`
          : 'X-Client-Version must be semver',
        details: v ? [{ minimumVersion: minimum }] : [],
        requestId: requestIdOf(req),
      },
    };
    res.status(v ? 426 : 400).json(body);
  };
}
