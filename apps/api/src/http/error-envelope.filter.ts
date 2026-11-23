import { Catch, HttpException, HttpStatus, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { PlatformErrorCodes, type ErrorEnvelope } from '@propsquare/contracts';
import type { Request, Response } from 'express';
import { ApiError } from './api-error';
import { requestIdOf } from './request-id';

const STATUS_TO_CODE: Record<number, string> = {
  400: PlatformErrorCodes.VALIDATION_FAILED,
  401: PlatformErrorCodes.UNAUTHENTICATED,
  403: PlatformErrorCodes.FORBIDDEN,
  404: PlatformErrorCodes.NOT_FOUND,
  409: PlatformErrorCodes.INVALID_STATE,
  422: PlatformErrorCodes.BUSINESS_RULE_VIOLATION,
  426: PlatformErrorCodes.CLIENT_UPDATE_REQUIRED,
  413: PlatformErrorCodes.PAYLOAD_TOO_LARGE,
  429: PlatformErrorCodes.RATE_LIMITED,
  503: PlatformErrorCodes.NOT_READY,
};

/** A body-parser refusal (express `raw-body`/`body-parser` error): a client error the parser has already classified. */
function isBodyParserError(error: unknown): error is { status: number; type: string } {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { status?: unknown; statusCode?: unknown; type?: unknown; expose?: unknown };
  return (
    typeof e.type === 'string' &&
    e.expose === true &&
    typeof e.status === 'number' &&
    e.status >= 400 &&
    e.status < 500
  );
}

/**
 * Every error leaves the API as the section 11 envelope. Unknown errors become 500 INTERNAL with a
 * generic message: internals and stack traces are never returned to clients.
 */
@Catch()
export class ErrorEnvelopeFilter implements ExceptionFilter {
  constructor(private readonly onUnexpected: (error: unknown, requestId: string) => void = () => undefined) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const requestId = requestIdOf(req);

    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let code: string = PlatformErrorCodes.INTERNAL;
    let message = 'Internal error';
    let details: Array<Record<string, unknown>> = [];

    if (exception instanceof ApiError) {
      status = exception.getStatus();
      code = exception.code;
      message = exception.message;
      details = [...exception.details];
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      code =
        STATUS_TO_CODE[status] ?? (status >= 500 ? PlatformErrorCodes.INTERNAL : PlatformErrorCodes.VALIDATION_FAILED);
      // Nest's own messages for 4xx (e.g. "Cannot GET /x") are safe; 5xx stays generic.
      message = status < 500 ? exception.message : 'Internal error';
    } else if (isBodyParserError(exception)) {
      // T1: express body-parser refuses a request before any route runs. Too large is 413, malformed or
      // otherwise refused input is 4xx. The parser's own text (it can quote the body) is never returned.
      status = exception.status;
      if (status === HttpStatus.PAYLOAD_TOO_LARGE) {
        code = PlatformErrorCodes.PAYLOAD_TOO_LARGE;
        message = 'Request body is too large';
      } else {
        code = STATUS_TO_CODE[status] ?? PlatformErrorCodes.VALIDATION_FAILED;
        message = 'Request body could not be read';
      }
    } else {
      this.onUnexpected(exception, requestId);
    }

    const body: ErrorEnvelope = { error: { code, message, details, requestId } };
    // Handlers such as the CSV export set content-type/disposition before they fail; errors are always JSON.
    res.removeHeader('content-disposition');
    res.status(status).type('application/json').json(body);
  }
}
