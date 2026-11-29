/**
 * C1 and C2 for the I5 slice 6 operations (RCT-01, RCT-04, RCT-05, RCT-08, API-07): the stable codes each answers on its status
 * and synthetic examples (no real person, key or token).
 */
const PROPERTY = '0196f4e0-7777-7fff-8aaa-000000000001';
const TENANT = '0196f4e0-7777-7fff-8aaa-000000000009';
const IMAGE = '0196f4e0-7777-7fff-8aaa-000000000041';
const SIGNATURE = '0196f4e0-7777-7fff-8aaa-000000000042';

const read = {
  400: ['VALIDATION_FAILED'],
  403: ['FORBIDDEN', 'MODULE_DISABLED'],
  404: ['NOT_FOUND'],
} as const;

const pdf = { ...read, 409: ['INVALID_STATE'] } as const;

export const codes: Readonly<Record<string, Readonly<Record<number, readonly string[]>>>> = {
  getDocumentTemplate: read,
  putDocumentTemplate: {
    ...read,
    409: ['VERSION_CONFLICT'],
    422: ['PROPERTY_ARCHIVED'],
  },
  requestDocumentTemplateImageUpload: {
    ...read,
    // OQ-135 precedent: the required Idempotency-Key reused for another request (also added by codesOf).
    422: ['PROPERTY_ARCHIVED', 'IDEMPOTENCY_KEY_REUSED'],
    429: ['RATE_LIMITED'],
  },
  getReceiptPdfLink: pdf,
  getPaymentInstrumentLink: pdf,
  getMyReceiptPdfLink: pdf,
  // RCT-08 / F4: a malformed body or token and an unknown one are the same 404 with no detail; the limit is per source address.
  verifyReceipt: { 404: ['NOT_FOUND'], 429: ['RATE_LIMITED'] },
};

const LINK = {
  url: `https://objects.example.invalid/receivables/${TENANT}/${PROPERTY}/receipts/${IMAGE}.pdf?X-Expires=300`,
  expiresAt: '2026-11-27T10:05:00.000Z',
};

const template = {
  propertyId: PROPERTY,
  version: 1,
  footerText: 'Thank you. This is a computer-generated receipt.',
  logoImageId: IMAGE,
  signatureImageId: SIGNATURE,
  updatedAt: '2026-11-27T10:00:00.000Z',
};

export const examples = {
  getDocumentTemplate: { response: template },
  putDocumentTemplate: {
    request: {
      version: 0,
      footerText: 'Thank you. This is a computer-generated receipt.',
      logoImageId: IMAGE,
      signatureImageId: SIGNATURE,
    },
    response: template,
  },
  requestDocumentTemplateImageUpload: {
    request: { purpose: 'logo', contentType: 'image/png' },
    response: {
      imageId: IMAGE,
      url: 'https://objects.example.invalid/uploads',
      fields: { key: `receivables/${TENANT}/${PROPERTY}/templates/${IMAGE}`, 'Content-Type': 'image/png' },
      expiresAt: '2026-11-27T10:10:00.000Z',
      maxBytes: 524288,
    },
  },
  getReceiptPdfLink: { response: LINK },
  getPaymentInstrumentLink: { response: { ...LINK, url: LINK.url.replace('/receipts/', '/instruments/') } },
  getMyReceiptPdfLink: { response: LINK },
  verifyReceipt: {
    request: { token: 'AQAbCdEfGhIjKlMnOpQrSt_-AbCdEfGhIjKlMnOpQrSt' },
    response: {
      number: 'RCT/2627/000001',
      date: '2026-11-26',
      amount: { minor: 150000, currency: 'INR' },
      propertyName: 'Green Meadows',
      status: 'VALID',
    },
  },
} as const;
