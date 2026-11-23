import { BadRequestException, HttpException, type ArgumentsHost } from '@nestjs/common';
import { ErrorEnvelopeSchema } from '@propsquare/contracts';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-error';
import { ErrorEnvelopeFilter } from './error-envelope.filter';

function run(filter: ErrorEnvelopeFilter, exception: unknown) {
  const json = vi.fn();
  const type = vi.fn().mockReturnValue({ json });
  const status = vi.fn().mockReturnValue({ type });
  const removeHeader = vi.fn();
  const req = { [Symbol.for('propsquare.requestId')]: 'req-123' };
  const host = {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({ status, removeHeader }) }),
  } as unknown as ArgumentsHost;
  filter.catch(exception, host);
  return {
    status: status.mock.calls[0]?.[0] as number,
    body: json.mock.calls[0]?.[0] as unknown,
    contentType: type.mock.calls[0]?.[0] as string | undefined,
    removed: removeHeader.mock.calls.map((c) => c[0] as string),
  };
}

describe('Section 11 error envelope filter', () => {
  it('API-01: errors are always JSON, even when the handler had set a CSV content type or attachment header (audit export)', () => {
    const { contentType, removed } = run(new ErrorEnvelopeFilter(), new ApiError(403, 'FORBIDDEN', 'no'));
    expect(contentType).toBe('application/json');
    expect(removed).toContain('content-disposition');
  });

  it('Section 11: unexpected Error becomes 500 INTERNAL with a generic message and no stack', () => {
    const seen: unknown[] = [];
    const filter = new ErrorEnvelopeFilter((e, id) => seen.push([e, id]));
    const boom = new Error('connection string postgres://secret@host leaked');
    const { status, body } = run(filter, boom);
    expect(status).toBe(500);
    expect(ErrorEnvelopeSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({ error: { code: 'INTERNAL', message: 'Internal error', details: [], requestId: 'req-123' } });
    const text = JSON.stringify(body);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('at ');
    expect(seen).toEqual([[boom, 'req-123']]);
  });

  it('Section 11: non-Error throwables are also INTERNAL', () => {
    const { status, body } = run(new ErrorEnvelopeFilter(), 'a string');
    expect(status).toBe(500);
    expect(ErrorEnvelopeSchema.safeParse(body).success).toBe(true);
  });

  it('Section 11: ApiError keeps its code, status, message and details', () => {
    const { status, body } = run(
      new ErrorEnvelopeFilter(),
      new ApiError(409, 'BOOKING_SLOT_TAKEN', 'slot taken', [{ slot: 'a' }]),
    );
    expect(status).toBe(409);
    expect(body).toEqual({
      error: { code: 'BOOKING_SLOT_TAKEN', message: 'slot taken', details: [{ slot: 'a' }], requestId: 'req-123' },
    });
  });

  it('Section 11: HttpException statuses map to stable codes', () => {
    const cases: Array<[number, string]> = [
      [400, 'VALIDATION_FAILED'],
      [401, 'UNAUTHENTICATED'],
      [403, 'FORBIDDEN'],
      [404, 'NOT_FOUND'],
      [409, 'INVALID_STATE'],
      [422, 'BUSINESS_RULE_VIOLATION'],
      [426, 'CLIENT_UPDATE_REQUIRED'],
      [429, 'RATE_LIMITED'],
      [503, 'NOT_READY'],
      [418, 'VALIDATION_FAILED'],
      [502, 'INTERNAL'],
    ];
    for (const [s, code] of cases) {
      const { status, body } = run(new ErrorEnvelopeFilter(), new HttpException('m', s));
      expect(status).toBe(s);
      expect((body as { error: { code: string } }).error.code, String(s)).toBe(code);
      expect(ErrorEnvelopeSchema.safeParse(body).success).toBe(true);
    }
  });

  it('T1 / API-01: a body-parser error is an envelope, never 500: too large is 413 PAYLOAD_TOO_LARGE, malformed JSON is 400', () => {
    const tooLarge = Object.assign(new Error('request entity too large'), {
      type: 'entity.too.large',
      status: 413,
      statusCode: 413,
      expose: true,
    });
    const parse = Object.assign(new SyntaxError('Unexpected token } in JSON'), {
      type: 'entity.parse.failed',
      status: 400,
      statusCode: 400,
      expose: true,
      body: '{"a":}',
    });
    const big = run(new ErrorEnvelopeFilter(), tooLarge);
    expect(big.status).toBe(413);
    expect(big.body).toEqual({
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large', details: [], requestId: 'req-123' },
    });
    const malformed = run(new ErrorEnvelopeFilter(), parse);
    expect(malformed.status).toBe(400);
    expect((malformed.body as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(malformed.body)).not.toContain('Unexpected token');
    expect(JSON.stringify(malformed.body)).not.toContain('{"a":}');
  });

  it('Section 11: 5xx HttpException messages are not exposed; 4xx messages are', () => {
    expect(
      (
        run(new ErrorEnvelopeFilter(), new HttpException('db down at 10.0.0.1', 502)).body as never as {
          error: { message: string };
        }
      ).error.message,
    ).toBe('Internal error');
    expect(
      (
        run(new ErrorEnvelopeFilter(), new BadRequestException('bad input')).body as never as {
          error: { message: string };
        }
      ).error.message,
    ).toBe('bad input');
  });
});
