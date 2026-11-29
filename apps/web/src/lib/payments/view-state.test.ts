import { describe, expect, it } from 'vitest';
import { itemState, listState, pdfOutcome } from './view-state';

/** CLAUDE.md section 16: every screen has its loading, empty and error states. */
describe('NFR-15 / CLAUDE.md 16 loading, empty and error states of the payment screens', () => {
  it('NFR-15: a list is loading until it answers, an error when the first page failed, empty with no item, else ready', () => {
    expect(listState(null, null)).toBe('loading');
    expect(listState(null, { error: { code: 'NETWORK' } })).toBe('error');
    expect(listState([], null)).toBe('empty');
    expect(listState([1], null)).toBe('ready');
    // A later page that fails keeps the items already shown (the error is shown beside them).
    expect(listState([1], { error: { code: 'NETWORK' } })).toBe('ready');
  });

  it('NFR-15: a single record is loading, an error or ready', () => {
    expect(itemState(null, null)).toBe('loading');
    expect(itemState(null, { error: { code: 'NOT_FOUND' } })).toBe('error');
    expect(itemState({ id: 'x' }, null)).toBe('ready');
  });
});

describe('RCT-01 / API-07 the receipt PDF link', () => {
  it('RCT-01: a link opens; 409 pdf_not_rendered is "being prepared" (retry); anything else is an error; no answer is the network error', () => {
    expect(pdfOutcome({ data: { url: 'https://objects.invalid/x.pdf' }, response: { status: 200 } })).toEqual({
      kind: 'open',
      url: 'https://objects.invalid/x.pdf',
    });
    expect(
      pdfOutcome({
        error: { error: { code: 'INVALID_STATE', details: [{ reason: 'pdf_not_rendered' }] } },
        response: { status: 409 },
      }),
    ).toEqual({ kind: 'preparing' });
    expect(
      pdfOutcome({
        error: { error: { code: 'INVALID_STATE', details: [{ reason: 'other' }] } },
        response: { status: 409 },
      }),
    ).toMatchObject({ kind: 'error' });
    expect(pdfOutcome({ error: { error: { code: 'NOT_FOUND' } }, response: { status: 404 } })).toMatchObject({
      kind: 'error',
    });
    expect(pdfOutcome(null)).toEqual({ kind: 'error', error: { error: { code: 'NETWORK' } } });
  });
});
