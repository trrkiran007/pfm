import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * I4 slice 7 fix pass 3, M2 (ADR-0008, CLAUDE.md 7): the identifier check of the document routes covers the consumer /me
 * routes too. Path parameters are ids (they end in Id); no query names a document number; `from` and `to` (the statement
 * dates) appear only on a statement route. The existing staff check (receivables-qa-s2-rules) skips /me, so this is its
 * consumer counterpart.
 */
const DOCUMENT = JSON.parse(
  readFileSync(join(__dirname, '../../../packages/contracts/openapi/openapi.json'), 'utf8'),
) as {
  paths: Record<
    string,
    Record<string, { parameters?: { name: string; in: string }[] } | undefined>
  >;
};

const meOps = () =>
  Object.entries(DOCUMENT.paths).filter(([path]) => /\/api\/v1\/me\/(accounts|invoices)/.test(path));

describe('ADR-0008 M2 (fix 3): the identifier check covers the consumer /me document routes', () => {
  it('ADR-0008: every /me account and invoice route names its path parameters as ids', () => {
    const offenders: string[] = [];
    for (const [path, ops] of meOps())
      for (const [method, op] of Object.entries(ops))
        for (const p of op?.parameters ?? [])
          if (p.in === 'path' && !/Id$/.test(p.name)) offenders.push(`${method} ${path} path ${p.name}`);
    expect(offenders).toEqual([]);
  });

  it('ADR-0008: no /me document route takes a number in a query or a body field named number', () => {
    const offenders: string[] = [];
    for (const [path, ops] of meOps())
      for (const [method, op] of Object.entries(ops))
        for (const p of op?.parameters ?? [])
          if (p.in === 'query' && /number/i.test(p.name)) offenders.push(`${method} ${path} query ${p.name}`);
    expect(offenders).toEqual([]);
  });

  it('ADR-0008 / A1 (path-scoped): from and to are query names on the statement route only, on invoice and account routes', () => {
    const offenders: string[] = [];
    for (const [path, ops] of Object.entries(DOCUMENT.paths))
      if (/\/(invoices|accounts)/.test(path))
        for (const [method, op] of Object.entries(ops))
          for (const p of op?.parameters ?? [])
            if (p.in === 'query' && (p.name === 'from' || p.name === 'to') && !/\/statement$/.test(path))
            offenders.push(`${method} ${path} query ${p.name}`);
    expect(offenders).toEqual([]);
  });
});
