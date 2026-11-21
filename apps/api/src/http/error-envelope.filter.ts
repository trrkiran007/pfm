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
  429: PlatformErrorCodes.RATE_LIMITED,
  503: PlatformErrorCodes.NOT_READY,
};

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
    } else {
      this.onUnexpected(exception, requestId);
    }

    const body: ErrorEnvelope = { error: { code, message, details, requestId } };
    // Handlers such as the CSV export set content-type/disposition before they fail; errors are always JSON.
    res.removeHeader('content-disposition');
    res.status(status).type('application/json').json(body);
  }
}
