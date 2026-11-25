import { describe, expect, it } from 'vitest';
import { invoiceListQuery, isIsoDay, statementQuery, type InvoiceFilterForm, type InvoiceListQuery } from './query';

const blank: InvoiceFilterForm = {
  number: '',
  status: '',
  isOverdue: '',
  source: '',
  accountId: '',
  issuedFrom: '',
  issuedTo: '',
  dueFrom: '',
  dueTo: '',
  sort: '',
};

describe('BIL-07 invoice list query', () => {
  it('BIL-07: blank filters are omitted and the number search is trimmed', () => {
    expect(invoiceListQuery({ ...blank, number: '  INV/2627/000001 ' })).toEqual({ number: 'INV/2627/000001' });
  });

  it('BIL-07: the number search is the only document-number key, and only as a query filter', () => {
    const query = invoiceListQuery({ ...blank, number: 'INV/2627/000001', status: 'posted' });
    expect(Object.keys(query).sort()).toEqual(['number', 'status']);
  });

  it('BIL-07: isOverdue is sent only when the staff chose true or false', () => {
    expect(invoiceListQuery({ ...blank, isOverdue: '' })).not.toHaveProperty('isOverdue');
    expect(invoiceListQuery({ ...blank, isOverdue: 'true' })).toEqual({ isOverdue: 'true' });
    expect(invoiceListQuery({ ...blank, isOverdue: 'maybe' })).not.toHaveProperty('isOverdue');
  });

  it('BIL-07: paging parameters are added to the filters', () => {
    expect(invoiceListQuery(blank, { cursor: 'abc', limit: 50 })).toEqual({ cursor: 'abc', limit: 50 });
  });
});

describe('BIL-07 typed invoice list query', () => {
  it('BIL-07: the list query is typed from the generated client, so the staff screen sends it without a cast', () => {
    const query: InvoiceListQuery = invoiceListQuery(
      { ...blank, status: 'posted', isOverdue: 'false', source: 'recurring', sort: '-dueDate' },
      { limit: 50 },
    );
    expect(query).toEqual({ status: 'posted', isOverdue: 'false', source: 'recurring', sort: '-dueDate', limit: 50 });
  });
});

describe('BIL-06 calendar days', () => {
  it('BIL-06: only real YYYY-MM-DD calendar days are accepted', () => {
    expect(isIsoDay('2026-04-01')).toBe(true);
    expect(isIsoDay('2026-02-30')).toBe(false);
    expect(isIsoDay('01/04/2026')).toBe(false);
    expect(isIsoDay('')).toBe(false);
  });
});

describe('BIL-13 statement range', () => {
  it('BIL-13: a statement range needs both ends in order', () => {
    expect(statementQuery('2026-04-01', '2026-04-30')).toEqual({ from: '2026-04-01', to: '2026-04-30' });
    expect(statementQuery('2026-04-30', '2026-04-01')).toBeNull();
    expect(statementQuery('2026-04-01', '')).toBeNull();
  });
});
