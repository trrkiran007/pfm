/**
 * BIL-07 / RCT-03 / RCT-04: the escaping of every document value and the template block shared by invoices and receipts.
 * Pure, with no import of either document, so neither imports the other.
 */
const ESCAPES: Readonly<Record<string, string>> = {
  '<': '&lt;',
  '>': '&gt;',
  '&': '&amp;',
  '"': '&quot;',
  "'": '&#39;',
};

/** The one escaping function of every document value (BIL-07). Escapes `&` first in effect, since each character maps once. */
export function escapeHtml(value: string): string {
  return value.replace(/[<>&"']/g, (ch) => ESCAPES[ch] ?? ch);
}

/** RCT-04: a template image as the document embeds it. */
export interface DocumentTemplateImageView {
  readonly contentType: 'image/png' | 'image/jpeg';
  /** The stored bytes, base64. */
  readonly base64: string;
}

/** RCT-04 / OQ-100: the template block shared by receipts and invoices. */
export interface DocumentTemplateView {
  readonly footerText: string | null;
  readonly logo: DocumentTemplateImageView | null;
  readonly signature: DocumentTemplateImageView | null;
}

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg']);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function imageHtml(image: DocumentTemplateImageView | null, alt: 'Logo' | 'Signature', cls: string): string {
  if (!image || !IMAGE_TYPES.has(image.contentType) || !BASE64.test(image.base64)) return '';
  return `<img class="${cls}" alt="${alt}" src="data:${image.contentType};base64,${image.base64}">`;
}

/** RCT-04: the logo for the top of a document (empty without a template or logo). */
export function templateHeaderHtml(t: DocumentTemplateView | null | undefined): string {
  return t ? imageHtml(t.logo, 'Logo', 'logo') : '';
}

/** RCT-04: the signature image and the footer text (line breaks kept) for the foot of a document. */
export function templateFooterHtml(t: DocumentTemplateView | null | undefined): string {
  if (!t) return '';
  const signature = imageHtml(t.signature, 'Signature', 'signature');
  const footer = t.footerText
    ? `<p class="footer-text">${t.footerText.split('\n').map(escapeHtml).join('<br>')}</p>`
    : '';
  return `${signature ? `<div class="sign">${signature}<p>Authorised signatory</p></div>` : ''}${footer}`;
}
