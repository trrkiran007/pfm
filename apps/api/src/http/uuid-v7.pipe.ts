import { Injectable, type PipeTransform } from '@nestjs/common';
import { PlatformErrorCodes, UUID_V7_RE } from '@propsquare/contracts';
import { ApiError } from './api-error';

/**
 * H-2: path ids must be lower-case UUID v7. Anything else answers 404 NOT_FOUND — the same as a
 * missing or other-tenant record, so malformed ids reveal nothing (BR-ACC-01, ADR-0008).
 */
@Injectable()
export class ParseUuidV7Pipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (typeof value === 'string' && UUID_V7_RE.test(value)) return value;
    throw new ApiError(404, PlatformErrorCodes.NOT_FOUND, 'Not found');
  }
}
