import { TEMPLATE_IMAGE_MAX_BYTES } from '@propsquare/domain-receivables';
import type { ImageFingerprint, TemplateImage, TemplateImageRow } from './document-ports';
import type { ReceivablesObjectStore } from './ports';

/**
 * RCT-04 / m2: one template image's bytes for a renderer (bounded), read only as fingerprinted when the template named it (the
 * store answers null for other bytes under the key); null when the store has none or cannot read. Shared by both renderers.
 */
export async function templateImageOf(
  objects: Pick<ReceivablesObjectStore, 'getObject'>,
  row: TemplateImageRow | null,
  expected: ImageFingerprint | null,
): Promise<TemplateImage | null> {
  if (!row || !objects.getObject) return null;
  const bytes = expected ? await objects.getObject(row.key, expected) : await objects.getObject(row.key);
  if (!bytes || bytes.length === 0 || bytes.length > TEMPLATE_IMAGE_MAX_BYTES) return null;
  return { contentType: row.contentType, bytes };
}
