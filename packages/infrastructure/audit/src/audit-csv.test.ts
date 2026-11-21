import { describe, expect, it } from 'vitest';
import { auditRecordsToCsv, ERASED, type AuditRecord } from './audit-query';

const rec = (over: Partial<AuditRecord> = {}): AuditRecord => ({
  id: '0193a1c2-7b4e-7c1d-9f00-0000000000a1',
  tenantId: null,
  propertyId: null,
  actorUserId: null,
  actorKind: 'user',
  action: 'tenancy.property.created',
  entityType: 'property',
  entityId: null,
  requestId: null,
  ip: null,
  userAgent: null,
  before: null,
  after: null,
  occurredAt: '2026-04-01T10:00:00.000Z',
  ...over,
});
const HEADER = 'occurredAt,action,entityType,entityId,actorUserId,actorKind,propertyId,ip,requestId,before,after';

describe('ADM-02 CSV export format', () => {
  it('ADM-02: an empty export is the header row only, CRLF terminated (RFC 4180)', () => {
    expect(auditRecordsToCsv([])).toBe(`${HEADER}\r\n`);
  });

  it('ADM-02: one record per line with nulls as empty cells and JSON for before/after', () => {
    const csv = auditRecordsToCsv([
      rec({ before: { a: 1 }, after: { a: 2, b: 'x' }, ip: '10.0.0.1', requestId: 'req-1' }),
    ]);
    const [header, line, end] = csv.split('\r\n');
    expect(header).toBe(HEADER);
    expect(line).toBe(
      '2026-04-01T10:00:00.000Z,tenancy.property.created,property,,,user,,10.0.0.1,req-1,"{""a"":1}","{""a"":2,""b"":""x""}"',
    );
    expect(end).toBe('');
  });

  it('ADM-02: commas, quotes and line breaks are quoted and escaped', () => {
    const csv = auditRecordsToCsv([rec({ requestId: 'a,b', ip: 'say "hi"' }), rec({ requestId: 'line\nbreak' })]);
    expect(csv).toContain('"a,b"');
    expect(csv).toContain('"say ""hi"""');
    expect(csv).toContain('"line\nbreak"');
  });

  it.each(['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\tx', '\rx'])(
    'ADM-02: spreadsheet formula injection is neutralised: %j is prefixed with an apostrophe',
    (v) => {
      const csv = auditRecordsToCsv([rec({ requestId: v })]);
      const cell = csv.split('\r\n')[1]?.split(',')[8] as string;
      expect(cell.replace(/^"/, '')).toMatch(/^'/);
      expect(csv).not.toMatch(/,[=+\-@]/);
    },
  );

  it('OQ-16: erased personal data appears as [erased] in the export', () => {
    expect(ERASED).toBe('[erased]');
    expect(auditRecordsToCsv([rec({ after: { email: ERASED } })])).toContain('[erased]');
  });
});
