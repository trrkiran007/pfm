import { ApiError } from '../http/api-error';
import { PlatformErrorCodes } from '@propsquare/contracts';

/** CSV import bodies arrive as `text/csv` (raw text, up to 2 MB); anything else is a validation error. */
export function ImportBody(body: unknown): string {
  if (typeof body !== 'string' || body.trim() === '')
    throw new ApiError(400, PlatformErrorCodes.VALIDATION_FAILED, 'Send the CSV file as text/csv', [
      { field: 'body', message: 'is required' },
    ]);
  return body;
}
