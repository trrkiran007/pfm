import { describe, expect, it } from 'vitest';
import { AppErrorCodes, httpStatusFor } from './errors';

/**
 * I7 slice 1 (COM-05, COM-15, OQ-330, OQ-334; I7.md "Endpoints"): the template codes are stable section 11 codes. An unknown
 * merge field, an unapproved WhatsApp mapping and a missing WhatsApp consent are business rules (422); a channel that cannot send
 * now is a retryable 503.
 */
describe('COM-05 / COM-15 communications error codes', () => {
  it.each([
    ['TEMPLATE_MERGE_FIELD_UNKNOWN', 422],
    ['TEMPLATE_NOT_APPROVED', 422],
    ['WHATSAPP_CONSENT_REQUIRED', 422],
    ['CHANNEL_UNAVAILABLE', 503],
  ] as const)('COM-05: %s is a documented code answered %i', (code, status) => {
    expect(AppErrorCodes[code]).toBe(code);
    expect(httpStatusFor(code)).toBe(status);
  });
});
