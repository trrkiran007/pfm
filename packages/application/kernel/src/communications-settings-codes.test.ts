import { describe, expect, it } from 'vitest';
import { AppErrorCodes, httpStatusFor } from './errors';

/**
 * I7 slice 2 (COM-06, COM-08, I7.md "Endpoints"): the preference and channel-setting refusals are business rules (422). A
 * financial notice left without a channel is FINANCIAL_NOTICE_CHANNEL_REQUIRED (I7.md); a channel the plan does not include is
 * CHANNEL_NOT_IN_PLAN (proposed in the slice report: no code of the catalogue names it).
 */
describe('COM-06 / COM-08 communications settings error codes', () => {
  it.each([
    ['FINANCIAL_NOTICE_CHANNEL_REQUIRED', 422],
    ['CHANNEL_NOT_IN_PLAN', 422],
    ['WHATSAPP_CONSENT_REQUIRED', 422],
    // R14 m3 (proposed code): a consumer with no member in an active property has no preference matrix to read or change.
    ['ACTIVE_PROPERTY_REQUIRED', 422],
  ] as const)('COM-06: %s is a documented code answered %i', (code, status) => {
    expect(AppErrorCodes[code]).toBe(code);
    expect(httpStatusFor(code)).toBe(status);
  });
});
