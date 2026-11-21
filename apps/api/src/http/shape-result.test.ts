import { PlatformErrorCodes } from '@propsquare/contracts';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { ApiError } from './api-error';
import { parse, unwrap } from './result';
import { pageInfo, parseList, shape } from './shape';
import { ParseUuidV7Pipe } from './uuid-v7.pipe';

describe('API-08 field trimming helpers', () => {
  it('API-08: parseList splits, trims and drops blanks', () => {
    expect([...parseList(' name , type,,  ')].sort()).toEqual(['name', 'type']);
    expect(parseList(undefined).size).toBe(0);
  });

  it('API-08: shape keeps id and the requested fields, ignores unknown names, and returns the object untouched when no fields are asked', () => {
    const obj = { id: '1', name: 'n', type: 't', secret: 's' };
    expect(shape(obj, new Set())).toBe(obj);
    expect(shape(obj, new Set(['name', 'nope']))).toEqual({ id: '1', name: 'n' });
  });

  it('API-01: pageInfo is connection style', () => {
    expect(pageInfo('abc')).toEqual({ nextCursor: 'abc', hasNextPage: true });
    expect(pageInfo(null)).toEqual({ nextCursor: null, hasNextPage: false });
  });
});

describe('Section 11 Result mapping', () => {
  it('Section 11: unwrap returns values and maps error codes to HTTP statuses', () => {
    expect(unwrap({ ok: true, value: 5 })).toBe(5);
    const map: Array<[string, number]> = [
      ['NOT_FOUND', 404],
      ['FORBIDDEN', 403],
      ['MODULE_DISABLED', 403],
      ['FEATURE_DISABLED', 404],
      ['UNAUTHENTICATED', 401],
      ['MFA_REQUIRED', 401],
      ['VALIDATION_FAILED', 400],
      ['VERSION_CONFLICT', 409],
      ['INVALID_STATE', 409],
      ['RATE_LIMITED', 429],
      ['OTP_ATTEMPTS_EXCEEDED', 429],
      ['ACCOUNT_LOCKED', 423],
      ['PLAN_LIMIT_REACHED', 422],
      ['PROPERTY_ARCHIVED', 422],
      ['SOMETHING_ELSE', 422],
    ];
    for (const [code, status] of map) {
      try {
        unwrap({ ok: false, error: { code, message: 'm', details: [{ a: 1 }] } });
        throw new Error('should throw');
      } catch (e) {
        expect(e, code).toBeInstanceOf(ApiError);
        expect((e as ApiError).getStatus(), code).toBe(status);
        expect((e as ApiError).code).toBe(code);
        expect((e as ApiError).details).toEqual([{ a: 1 }]);
      }
    }
  });

  it('Section 11: parse validates against the contract schema and reports field paths as 400', () => {
    const schema = z.object({ a: z.number(), b: z.object({ c: z.string() }) });
    expect(parse(schema, { a: 1, b: { c: 'x' } })).toEqual({ a: 1, b: { c: 'x' } });
    try {
      parse(schema, { a: 'no', b: {} });
      throw new Error('should throw');
    } catch (e) {
      expect((e as ApiError).getStatus()).toBe(400);
      expect((e as ApiError).details.map((d) => d.field).sort()).toEqual(['a', 'b.c']);
    }
    expect(() => parse(schema, undefined)).toThrow(ApiError);
    expect(parse(z.object({}), undefined)).toEqual({});
  });
});

describe('H-2 ParseUuidV7Pipe', () => {
  const pipe = new ParseUuidV7Pipe();
  it('H-2: a lower-case UUID v7 passes', () => {
    const id = '0193a1c2-7b4e-7c1d-9f00-0000000000a1';
    expect(pipe.transform(id)).toBe(id);
  });

  it.each([
    '',
    'abc',
    'f47ac10b-58cc-4372-a567-0e02b2c3d479',
    '0193A1C2-7B4E-7C1D-9F00-0000000000A1',
    '0193a1c2-7b4e-6c1d-9f00-0000000000a1',
    '0193a1c2-7b4e-7c1d-1f00-0000000000a1',
    42,
    null,
    undefined,
    {},
  ])('H-2: %j is 404 NOT_FOUND (indistinguishable from a missing record)', (v) => {
    try {
      pipe.transform(v);
      throw new Error('should throw');
    } catch (e) {
      expect((e as ApiError).getStatus()).toBe(404);
      expect((e as ApiError).code).toBe(PlatformErrorCodes.NOT_FOUND);
      expect((e as ApiError).message).toBe('Not found');
    }
  });
});
