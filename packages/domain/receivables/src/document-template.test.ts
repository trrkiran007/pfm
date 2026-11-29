import { describe, expect, it } from 'vitest';
import {
  footerTextOf,
  TEMPLATE_FOOTER_MAX_CHARS,
  TEMPLATE_IMAGE_MAX_BYTES,
  TEMPLATE_IMAGE_TYPES,
  templateImageAcceptable,
  templateVersionInForce,
} from './document-template';

describe('RCT-04 / OQ-100 per-property document template (pure)', () => {
  it('RCT-04: footer text is trimmed, empty becomes none, at most 500 characters, no control characters but line breaks', () => {
    expect(footerTextOf('  Thank you.  ')).toEqual({ ok: true, value: 'Thank you.' });
    expect(footerTextOf('')).toEqual({ ok: true, value: null });
    expect(footerTextOf(null)).toEqual({ ok: true, value: null });
    expect(footerTextOf('Line one\nLine two')).toEqual({ ok: true, value: 'Line one\nLine two' });
    expect(footerTextOf('x'.repeat(TEMPLATE_FOOTER_MAX_CHARS)).ok).toBe(true);
    expect(footerTextOf('x'.repeat(TEMPLATE_FOOTER_MAX_CHARS + 1)).ok).toBe(false);
    expect(footerTextOf('bell\u0007').ok).toBe(false);
    expect(footerTextOf(42).ok).toBe(false);
  });

  it('RCT-04: logo and signature images are PNG or JPEG of at most 512 KiB, of the type they were issued for', () => {
    expect([...TEMPLATE_IMAGE_TYPES]).toEqual(['image/png', 'image/jpeg']);
    expect(TEMPLATE_IMAGE_MAX_BYTES).toBe(512 * 1024);
    expect(templateImageAcceptable({ contentType: 'image/png', sizeBytes: 1200 }, 'image/png')).toBe(true);
    expect(templateImageAcceptable({ contentType: 'image/jpeg', sizeBytes: 512 * 1024 }, 'image/jpeg')).toBe(true);
    expect(templateImageAcceptable({ contentType: 'image/jpeg', sizeBytes: 512 * 1024 + 1 }, 'image/jpeg')).toBe(false);
    expect(templateImageAcceptable({ contentType: 'image/png', sizeBytes: 0 }, 'image/png')).toBe(false);
    expect(templateImageAcceptable({ contentType: 'image/svg+xml', sizeBytes: 10 }, 'image/svg+xml')).toBe(false);
    expect(templateImageAcceptable({ contentType: 'image/jpeg', sizeBytes: 10 }, 'image/png')).toBe(false);
    expect(templateImageAcceptable(null, 'image/png')).toBe(false);
  });

  it('OQ-100: a document uses the template version in force when it was issued; an earlier document uses none', () => {
    const versions = [
      { version: 1, createdAt: new Date('2026-11-01T00:00:00Z') },
      { version: 3, createdAt: new Date('2026-11-20T00:00:00Z') },
      { version: 2, createdAt: new Date('2026-11-10T00:00:00Z') },
    ];
    expect(templateVersionInForce(versions, new Date('2026-10-31T23:59:59Z'))).toBeNull();
    expect(templateVersionInForce(versions, new Date('2026-11-01T00:00:00Z'))).toBe(1);
    expect(templateVersionInForce(versions, new Date('2026-11-15T00:00:00Z'))).toBe(2);
    expect(templateVersionInForce(versions, new Date('2026-12-01T00:00:00Z'))).toBe(3);
    expect(templateVersionInForce([], new Date('2026-12-01T00:00:00Z'))).toBeNull();
  });
});
