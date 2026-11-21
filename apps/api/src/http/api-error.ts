import { HttpException } from '@nestjs/common';

/** HTTP error carrying a stable API error code (section 11). Rendered by ErrorEnvelopeFilter. */
export class ApiError extends HttpException {
  constructor(
    status: number,
    readonly code: string,
    message: string,
    readonly details: ReadonlyArray<Record<string, unknown>> = [],
  ) {
    super({ code, message, details }, status);
  }
}
