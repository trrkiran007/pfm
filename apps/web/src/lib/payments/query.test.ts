import { describe, expect, it } from 'vitest';
import { paymentListQuery, receiptListQuery, reversalQueueQuery } from './query';

describe('PAY-05 / API-08 the payment list query', () => {
  it('only known states and modes are sent; mode=cheque is the cheque register', () => {
    expect(paymentListQuery({ state: 'pending_confirmation', mode: '' }, { limit: 50 })).toEqual({
      state: 'pending_confirmation',
      limit: 50,
    });
    expect(paymentListQuery({ state: '', mode: 'cheque' }, { cursor: 'c1' })).toEqual({ mode: 'cheque', cursor: 'c1' });
    expect(paymentListQuery({ state: 'nonsense', mode: 'card' })).toEqual({});
  });
});

describe('RCT-02 / ADR-0008 A1 and C / OQ-170 the receipt number search', () => {
  it('OQ-170: the number is sent trimmed, with or without its prefix, as an exact search; the state filter is a known value', () => {
    expect(receiptListQuery({ number: ' RCT/2627/000001 ', state: '' })).toEqual({ number: 'RCT/2627/000001' });
    expect(receiptListQuery({ number: '2627/000001', state: 'cancelled' }, { limit: 50 })).toEqual({
      number: '2627/000001',
      state: 'cancelled',
      limit: 50,
    });
    expect(receiptListQuery({ number: '', state: 'void' })).toEqual({});
  });
});

describe('PAY-07 / OQ-07 the reversal queue query (coordinator default Q5)', () => {
  it('PAY-07: the queue asks the server for the waiting requests, one normal cursor page at a time', () => {
    expect(reversalQueueQuery()).toEqual({ reversalRequest: 'pending', limit: 50 });
    expect(reversalQueueQuery('c2')).toEqual({ reversalRequest: 'pending', limit: 50, cursor: 'c2' });
  });
});
