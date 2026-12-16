import { describe, expect, it } from 'vitest';
import { AppErrorCodes, httpStatusFor } from './errors';

/**
 * I7 slice 1 (COM-05, COM-15, OQ-330, OQ-334; I7.md "Endpoints"): the template codes are stable section 11 codes. An unknown
 * merge field is a validation error (400, owner ruling R11 / OQ-353, as I7.md); an unapproved WhatsApp mapping and a missing
 * WhatsApp consent are business rules (422); a reset whose platform default is missing is a conflict (409, R6 / OQ-348); a
 * channel that cannot send now is a retryable 503.
 */
describe('COM-05 / COM-15 communications error codes', () => {
  it.each([
    ['TEMPLATE_MERGE_FIELD_UNKNOWN', 400],
    ['TEMPLATE_NOT_APPROVED', 422],
    ['WHATSAPP_CONSENT_REQUIRED', 422],
    ['CHANNEL_UNAVAILABLE', 503],
    ['TEMPLATE_DEFAULT_MISSING', 409],
  ] as const)('COM-05: %s is a documented code answered %i', (code, status) => {
    expect(AppErrorCodes[code]).toBe(code);
    expect(httpStatusFor(code)).toBe(status);
  });
});

/**
 * I7 slice 6 fix pass (COM-03, OQ-400, owner ruling R42): a PUT on the platform default once the property has its own rule is a
 * conflict with the stored state, answered with the override's id in details (the client then reads or changes that rule).
 */
describe('R42 / OQ-400 the notification rule override code', () => {
  it('R42: NOTIFICATION_RULE_OVERRIDDEN is a documented code answered 409', () => {
    expect(AppErrorCodes.NOTIFICATION_RULE_OVERRIDDEN).toBe('NOTIFICATION_RULE_OVERRIDDEN');
    expect(httpStatusFor('NOTIFICATION_RULE_OVERRIDDEN')).toBe(409);
  });
});

/**
 * I7 slice 7 (COM-04; I7.md "Endpoints"): an announcement whose audience resolves to nobody (after the property's members are
 * read) cannot be previewed or sent: a business rule violation (422, the default), never a validation error.
 */
describe('COM-04 the empty audience code', () => {
  it('COM-04: AUDIENCE_EMPTY is a documented code answered 422', () => {
    expect(AppErrorCodes.AUDIENCE_EMPTY).toBe('AUDIENCE_EMPTY');
    expect(httpStatusFor('AUDIENCE_EMPTY')).toBe(422);
  });
});

/**
 * I7 slice 7 fix pass (COM-04, owner ruling R50 M3): a property whose stored timezone is not a valid IANA zone cannot have an
 * announcement previewed or sent (its property day is undefined): a business rule violation (422, the default).
 */
describe('R50 M3 the invalid property timezone code', () => {
  it('R50 M3: PROPERTY_TIMEZONE_INVALID is a documented code answered 422, appended after AUDIENCE_EMPTY', () => {
    expect(AppErrorCodes.PROPERTY_TIMEZONE_INVALID).toBe('PROPERTY_TIMEZONE_INVALID');
    expect(httpStatusFor('PROPERTY_TIMEZONE_INVALID')).toBe(422);
    const codes = Object.keys(AppErrorCodes);
    expect(codes.indexOf('PROPERTY_TIMEZONE_INVALID')).toBe(codes.indexOf('AUDIENCE_EMPTY') + 1);
  });
});
