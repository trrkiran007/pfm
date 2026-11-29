import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RazorpaySettlementReportParser, SETTLEMENT_REPORT_COLUMNS } from './settlement-report';

/**
 * I5 slice 9 (PAY-11, OQ-99, BR-MNY-01; CLAUDE.md section 4: Zod parses external payloads in infrastructure): the gateway's
 * settlement report as Razorpay's settlement reconciliation lists it, one entry per row with a header: `entity_id`, `type`,
 * `amount`, `fee`, `tax` (integer paise, as the reconciliation API reports them), optionally `currency` (INR only) and any other
 * column (ignored). Synthetic rows only. A refusal names the line and the column, never the content.
 */
const parser = new RazorpaySettlementReportParser();
const bytes = (text: string) => new TextEncoder().encode(text);
const HEADER =
  'entity_id,type,debit,credit,amount,currency,fee,tax,on_hold,settled,created_at,settled_at,settlement_id';

describe('PAY-11 settlement report parser', () => {
  it('PAY-11: the required columns are fixed', () => {
    expect([...SETTLEMENT_REPORT_COLUMNS]).toEqual(['entity_id', 'type', 'amount', 'fee', 'tax']);
  });

  it('PAY-11: payment and other rows parse to lines with their file row numbers and paise as bigint; the hash is the bytes', () => {
    const text = [
      HEADER,
      'pay_SYNTH00000001,payment,0,115640,118000,INR,2000,360,0,1,1764230400,1764316800,setl_SYNTH0001',
      'rfnd_SYNTH0000001,refund,5000,0,5000,INR,0,0,0,1,1764230400,1764316800,setl_SYNTH0001',
      '',
    ].join('\r\n');
    const r = parser.parse(bytes(text));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.sha256).toBe(createHash('sha256').update(bytes(text)).digest('hex'));
    expect(r.value.lines).toEqual([
      {
        lineNo: 2,
        type: 'payment',
        gatewayPaymentId: 'pay_SYNTH00000001',
        amountMinor: 118_000n,
        feeMinor: 2_000n,
        taxMinor: 360n,
      },
      { lineNo: 3, type: 'refund', gatewayPaymentId: null, amountMinor: 5_000n, feeMinor: 0n, taxMinor: 0n },
    ]);
  });

  it('PAY-11: columns may come in any order, quoted, with a BOM; extra columns are ignored', () => {
    const text =
      '﻿"type","notes","entity_id","tax","fee","amount"\n"payment","a, b ""quoted""",pay_SYNTH00000002,0,10,500\n';
    const r = parser.parse(bytes(text));
    expect(r.ok && r.value.lines).toEqual([
      {
        lineNo: 2,
        type: 'payment',
        gatewayPaymentId: 'pay_SYNTH00000002',
        amountMinor: 500n,
        feeMinor: 10n,
        taxMinor: 0n,
      },
    ]);
  });

  it('PAY-11: a header alone is an empty report', () => {
    const r = parser.parse(bytes(`${HEADER}\n`));
    expect(r.ok && r.value.lines).toEqual([]);
  });

  it.each([
    ['no header', '', 'file'],
    ['a missing required column', 'entity_id,type,amount,fee\npay_SYNTH00000001,payment,1,0', 'amount|fee|tax'],
    [
      'an amount in rupees with decimals',
      `entity_id,type,amount,fee,tax\npay_SYNTH00000001,payment,1180.00,0,0`,
      'amount',
    ],
    ['another currency', `entity_id,type,amount,fee,tax,currency\npay_SYNTH00000001,payment,100,0,0,USD`, 'currency'],
    ['a malformed entity id', `entity_id,type,amount,fee,tax\npay SYNTH,payment,100,0,0`, 'entity_id'],
    ['a payment row without its id', `entity_id,type,amount,fee,tax\n,payment,100,0,0`, 'entity_id'],
    ['a row with too few cells', `entity_id,type,amount,fee,tax\npay_SYNTH00000001,payment,100`, 'row'],
    ['an unterminated quote', `entity_id,type,amount,fee,tax\n"pay_SYNTH00000001,payment,100,0,0`, 'file'],
    [
      'an amount past 2^53-1',
      `entity_id,type,amount,fee,tax\npay_SYNTH00000001,payment,9007199254740992,0,0`,
      'amount',
    ],
  ])('PAY-11: %s is refused VALIDATION_FAILED naming the line and column, never the content', (_label, text, field) => {
    const r = parser.parse(bytes(text));
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
    if (r.ok) return;
    const detail = (r.error.details ?? [])[0] as { field: string; message: string };
    expect(detail.field).toBe('file');
    expect(detail.message).toMatch(new RegExp(field));
    expect(JSON.stringify(r.error)).not.toContain('SYNTH');
  });

  it('PAY-11: a file that is not UTF-8 text is refused', () => {
    const r = parser.parse(Uint8Array.of(0xff, 0xfe, 0x00, 0x41));
    expect(!r.ok && r.error.code).toBe('VALIDATION_FAILED');
  });
});
