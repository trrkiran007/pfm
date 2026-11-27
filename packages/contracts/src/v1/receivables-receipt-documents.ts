import { UuidV7Schema } from '../common';
import { z } from '../zod';
import { ReceivablesParams } from './receivables';

/**
 * Receivables contract, I5 slice 6 (RCT-01, RCT-03 to RCT-05, RCT-08, OQ-98, OQ-100, API-07; ADR-0007, ADR-0008 with
 * Addendum A2): the per-property document template of receipts and invoices, its signed image uploads, and the public receipt
 * verification. Images are named by their UUID only; an object key never leaves the server. The public answer has exactly five
 * fields.
 */

const FooterText = z.string().max(500).nullable().openapi({
  description:
    'RCT-04: printed at the foot of receipts and invoices; trimmed, empty means none, at most 500 characters, no control characters but line breaks.',
  example: 'Thank you. This is a computer-generated receipt.',
});

/** RCT-04 / OQ-100: the template in force for the property (version 0 with nothing set until the first change). */
export const DocumentTemplateView = z
  .object({
    propertyId: UuidV7Schema,
    version: z.number().int().min(0).openapi({
      description:
        'OQ-100: every change is a new version; a document prints the version in force when it was issued and records it. 0 until the first change.',
    }),
    footerText: z.string().nullable(),
    logoImageId: UuidV7Schema.nullable(),
    signatureImageId: UuidV7Schema.nullable(),
    updatedAt: z.string().datetime().nullable(),
  })
  .strict()
  .openapi('DocumentTemplate');

/** RCT-04: the whole template at the version last read (0 for the first). An image id names an upload of this property. */
export const PutDocumentTemplateBody = z
  .object({
    version: z
      .number()
      .int()
      .min(0)
      .openapi({ description: 'The version last read (0 before the first change).', example: 0 }),
    footerText: FooterText,
    logoImageId: UuidV7Schema.nullable(),
    signatureImageId: UuidV7Schema.nullable(),
  })
  .strict()
  .openapi('PutDocumentTemplate');

/** RCT-04 / API-07: a PNG or a JPEG for the logo or the signature. */
export const TemplateImageUploadBody = z
  .object({
    purpose: z.enum(['logo', 'signature']),
    contentType: z.enum(['image/png', 'image/jpeg']),
  })
  .strict()
  .openapi('DocumentTemplateImageUploadRequest');

export const TemplateImageUploadView = z
  .object({
    imageId: UuidV7Schema,
    url: z.string(),
    fields: z.record(z.string()),
    expiresAt: z.string(),
    maxBytes: z.number().int(),
  })
  .openapi('DocumentTemplateImageUpload', {
    description:
      'API-07 / RCT-04: POST the image as multipart form-data to `url` with `fields` before `expiresAt`, then name `imageId` in the template.',
  });

export const MyReceiptParams = z.object({ receiptId: UuidV7Schema });
export const DocumentTemplateParams = ReceivablesParams;

/**
 * RCT-08 / OQ-160: the token from the printed code or QR, in a POST body (never a path or query, so no access log or trace
 * holds it). Anything else (a malformed body, an extra key, a malformed or unknown token) is answered 404 exactly alike.
 */
export const ReceiptVerificationBody = z
  .object({
    token: z.string().max(256).openapi({
      description:
        'RCT-08 / ADR-0008 Addendum B: the receipt’s verification token (44 characters, base64url), from the printed code without spaces or from the fragment of the printed link. It is not an id or a number and grants nothing else.',
      example: 'AQAbCdEfGhIjKlMnOpQrSt_-AbCdEfGhIjKlMnOpQrSt',
    }),
  })
  .strict()
  .openapi('ReceiptVerificationRequest');

/** RCT-08 / ADR-0008 A2 / OQ-98: exactly five fields; nothing of the payer, the unit, the tenant or any id. */
export const PublicReceiptVerificationView = z
  .object({
    number: z.string().openapi({ description: 'The receipt number (display only).', example: 'RCT/2627/000001' }),
    date: z
      .string()
      .openapi({ format: 'date', description: 'The property-local day of issue.', example: '2026-11-26' }),
    amount: z
      .object({
        minor: z.number().int().openapi({ description: 'Paise.', example: 150000 }),
        currency: z.literal('INR'),
      })
      .strict(),
    propertyName: z.string().openapi({ example: 'Green Meadows' }),
    status: z.enum(['VALID', 'CANCELLED', 'SUBJECT_TO_REALISATION']).openapi({
      description:
        'VALID (issued), SUBJECT_TO_REALISATION (a cheque receipt before the cheque clears) or CANCELLED (a bounced cheque or a reversed payment; the number is kept).',
    }),
  })
  .strict()
  .openapi('PublicReceiptVerification');
