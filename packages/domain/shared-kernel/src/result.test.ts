import { describe, expect, it } from 'vitest';
import { domainError, ErrorCodes } from './domain-error';
import { err, flatMap, isErr, isOk, map, ok, unwrap } from './result';

describe('ADR-0003 Result helper', () => {
  it('ADR-0003: ok and err construct discriminated values', () => {
    expect(ok(1)).toEqual({ ok: true, value: 1 });
    expect(err('x')).toEqual({ ok: false, error: 'x' });
    expect(isOk(ok(1))).toBe(true);
    expect(isErr(err('x'))).toBe(true);
    expect(isOk(err('x'))).toBe(false);
  });

  it('ADR-0003: map transforms Ok and passes Err through', () => {
    expect(map(ok(2), (n) => n * 2)).toEqual(ok(4));
    const e = err('bad');
    expect(map(e, (n: number) => n * 2)).toBe(e);
  });

  it('ADR-0003: flatMap chains and short-circuits', () => {
    expect(flatMap(ok(2), (n) => ok(n + 1))).toEqual(ok(3));
    expect(flatMap(ok(2), () => err('no'))).toEqual(err('no'));
    expect(flatMap(err('first'), () => ok(1))).toEqual(err('first'));
  });

  it('ADR-0003: unwrap returns the value or throws with the error code', () => {
    expect(unwrap(ok(5))).toBe(5);
    expect(() => unwrap(err(domainError('BOOKING_SLOT_TAKEN', 'taken')))).toThrow(/BOOKING_SLOT_TAKEN/);
    expect(() => unwrap(err('plain'))).toThrow(/plain/);
  });

  it('ADR-0003: domainError includes details only when given', () => {
    expect(domainError(ErrorCodes.INVALID_STATE, 'm')).toEqual({ code: 'INVALID_STATE', message: 'm' });
    expect(domainError('X', 'm', [{ a: 1 }]).details).toEqual([{ a: 1 }]);
  });
});
