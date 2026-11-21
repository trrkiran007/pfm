import { domainError, err, ok } from '@propsquare/shared-kernel';
import { describe, expect, it } from 'vitest';
import { appError, AppErrorCodes, HTTP_STATUS_BY_CODE, httpStatusFor } from './errors';
import { abort, abortable, must, UseCaseAbort } from './use-case';

describe('Section 11 application error codes and HTTP statuses', () => {
  it.each([
    ['NOT_FOUND', 404],
    ['FORBIDDEN', 403],
    ['MODULE_DISABLED', 403],
    ['FEATURE_DISABLED', 404],
    ['UNAUTHENTICATED', 401],
    ['SESSION_REVOKED', 401],
    ['INVALID_CREDENTIALS', 401],
    ['MFA_REQUIRED', 401],
    ['VALIDATION_FAILED', 400],
    ['CONFLICT', 409],
    ['VERSION_CONFLICT', 409],
    ['INVALID_STATE', 409],
    ['RATE_LIMITED', 429],
    ['OTP_ATTEMPTS_EXCEEDED', 429],
    ['ACCOUNT_LOCKED', 423],
    ['PLAN_LIMIT_REACHED', 422],
    ['PROPERTY_ARCHIVED', 422],
    ['OTP_INVALID', 422],
    ['OTP_EXPIRED', 422],
    ['INVITATION_INVALID', 422],
    ['UNVERIFIED_IDENTIFIER', 422],
    ['SOMETHING_NEW', 422],
  ])('Section 11: %s -> %i', (code, status) => {
    expect(httpStatusFor(code)).toBe(status);
  });

  it('Section 11: every documented code has a stable string value equal to its key, and mapped codes are known', () => {
    for (const [k, v] of Object.entries(AppErrorCodes)) expect(v).toBe(k);
    for (const code of Object.keys(HTTP_STATUS_BY_CODE)) expect(Object.keys(AppErrorCodes)).toContain(code);
  });

  it('Section 11: appError builds a domain error with optional details', () => {
    expect(appError('NOT_FOUND', 'x')).toEqual({ code: 'NOT_FOUND', message: 'x' });
    expect(appError('VALIDATION_FAILED', 'x', [{ field: 'a' }]).details).toEqual([{ field: 'a' }]);
  });
});

describe('use-case helpers (transaction rollback on rule failure)', () => {
  it('ORG-06: must unwraps Ok and throws UseCaseAbort on Err so the surrounding transaction rolls back', () => {
    expect(must(ok(5))).toBe(5);
    expect(() => must(err(domainError('PLAN_LIMIT_REACHED', 'full')))).toThrow(UseCaseAbort);
    expect(() => abort(domainError('X', 'y'))).toThrow(UseCaseAbort);
  });

  it('ORG-06: abortable converts an abort back to an Err Result and passes everything else through', async () => {
    const aborted = await abortable(async () => {
      must(err(domainError('PLAN_LIMIT_REACHED', 'full')));
      return ok(1);
    });
    expect(aborted).toEqual({ ok: false, error: { code: 'PLAN_LIMIT_REACHED', message: 'full' } });
    expect(await abortable(async () => ok(1))).toEqual({ ok: true, value: 1 });
    expect(await abortable(async () => err(domainError('E', 'm')))).toEqual({
      ok: false,
      error: { code: 'E', message: 'm' },
    });
  });

  it('ORG-06: unexpected errors are NOT swallowed by abortable', async () => {
    await expect(
      abortable(async (): Promise<ReturnType<typeof ok<number>>> => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });
});
