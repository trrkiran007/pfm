import { describe, expect, it } from 'vitest';
import { mask } from './access-service';

describe('IAM-03 invitation target masking', () => {
  it('IAM-03: an email shows its first letter and domain only', () => {
    expect(mask('jane.doe@example.test')).toBe('j***@example.test');
  });

  it('IAM-03: a mobile number keeps the country prefix and the last four digits', () => {
    expect(mask('+919876543210')).toBe('+91******3210');
  });

  it('IAM-03: the full identifier never appears in the masked form', () => {
    for (const v of ['jane.doe@example.test', '+919876543210']) expect(mask(v)).not.toBe(v);
    expect(mask('+919876543210')).not.toContain('98765');
  });
});
