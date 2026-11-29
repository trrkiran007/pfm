import { domainError, err, ok, type DomainError, type Result } from '@propsquare/shared-kernel';

/**
 * I5 slice 6 (RCT-04, OQ-100): the per-property document template of receipts and invoices: a logo, a signature image and a
 * footer text. Each change is a new version; a document prints the version in force when it was issued and records it, so a
 * later change never alters a document already issued (posted invoice PDFs are never re-rendered for a template change).
 */

/** RCT-04: the images are raster only (no SVG, which could carry script or external references). */
export const TEMPLATE_IMAGE_TYPES = ['image/png', 'image/jpeg'] as const;
export type TemplateImageType = (typeof TEMPLATE_IMAGE_TYPES)[number];
/** The images are embedded in every PDF, so each is bounded (512 KiB). */
export const TEMPLATE_IMAGE_MAX_BYTES = 512 * 1024;
export const TEMPLATE_FOOTER_MAX_CHARS = 500;
export const TEMPLATE_IMAGE_PURPOSES = ['logo', 'signature'] as const;
export type TemplateImagePurpose = (typeof TEMPLATE_IMAGE_PURPOSES)[number];

const invalid = (message: string): DomainError =>
  domainError('VALIDATION_FAILED', 'Validation failed', [{ field: 'footerText', message }]);

// Control characters other than the line feed.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F]/;

/** RCT-04: the footer text, trimmed; empty means none; at most 500 characters and no control character but a line break. */
export function footerTextOf(value: unknown): Result<string | null, DomainError> {
  if (value === null || value === undefined) return ok(null);
  if (typeof value !== 'string') return err(invalid('must be text'));
  const text = value.trim();
  if (text.length === 0) return ok(null);
  if (text.length > TEMPLATE_FOOTER_MAX_CHARS)
    return err(invalid(`must be at most ${TEMPLATE_FOOTER_MAX_CHARS} characters`));
  if (CONTROL.test(text)) return err(invalid('must not contain control characters'));
  return ok(text);
}

export function isTemplateImageType(value: unknown): value is TemplateImageType {
  return typeof value === 'string' && (TEMPLATE_IMAGE_TYPES as readonly string[]).includes(value);
}

/** RCT-04 / API-07: a stored image is usable when it exists, has the type it was issued for, and is 1 byte to 512 KiB. */
export function templateImageAcceptable(
  object: { readonly contentType: string; readonly sizeBytes: number } | null,
  issuedType: string,
): boolean {
  if (!object || !isTemplateImageType(issuedType)) return false;
  return object.contentType === issuedType && object.sizeBytes >= 1 && object.sizeBytes <= TEMPLATE_IMAGE_MAX_BYTES;
}

/** OQ-100: the highest template version created at or before the instant a document was issued, or null (none yet). */
export function templateVersionInForce(
  versions: readonly { readonly version: number; readonly createdAt: Date }[],
  at: Date,
): number | null {
  let best: number | null = null;
  for (const v of versions)
    if (v.createdAt.getTime() <= at.getTime() && (best === null || v.version > best)) best = v.version;
  return best;
}
