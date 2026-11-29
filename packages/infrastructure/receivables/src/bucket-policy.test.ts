import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * I5 slice 0 (BIL-07, ADR-0008, NFR-08): the intended production bucket policy of the receivables documents, a reviewed JSON
 * document that Terraform attaches with the bucket name substituted for BUCKET_NAME. It is never applied from a Claude Code
 * session (CLAUDE.md section 15); this test reads the document and checks the properties the policy must keep.
 */
const POLICY_PATH = resolve(__dirname, '../../../../infra/terraform/object-storage/receivables-bucket-policy.json');

type Statement = {
  Sid?: string;
  Effect: string;
  Principal?: unknown;
  NotPrincipal?: unknown;
  Action: string | string[];
  Resource: string | string[];
  Condition?: Record<string, Record<string, unknown>>;
};

function policy(): { Version: string; Statement: Statement[] } {
  return JSON.parse(readFileSync(POLICY_PATH, 'utf8')) as { Version: string; Statement: Statement[] };
}

const asList = (v: string | string[]): string[] => (Array.isArray(v) ? v : [v]);
const isWildcardPrincipal = (p: unknown): boolean =>
  p === '*' || (typeof p === 'object' && p !== null && (p as { AWS?: unknown }).AWS === '*');

describe('BIL-07 receivables bucket policy (intended production document, reviewed, never applied from here)', () => {
  it('BIL-07: the policy is a parseable IAM document for the bucket and its objects, names no account', () => {
    const doc = policy();
    expect(doc.Version).toBe('2012-10-17');
    expect(doc.Statement.length).toBeGreaterThan(0);
    for (const st of doc.Statement) {
      for (const r of asList(st.Resource)) expect(r).toMatch(/^arn:aws:s3:::BUCKET_NAME(\/\*)?$/);
    }
  });

  it('BIL-07 / NFR-08: no statement grants access to a wildcard principal (only denials name "*")', () => {
    const doc = policy();
    for (const st of doc.Statement) {
      if (isWildcardPrincipal(st.Principal)) expect(st.Effect, `${st.Sid} grants to *`).toBe('Deny');
      expect(st.NotPrincipal, `${st.Sid} uses NotPrincipal`).toBeUndefined();
    }
    expect(doc.Statement.some((st) => st.Effect === 'Allow')).toBe(false);
  });

  it('BIL-07 / API-07: anonymous reads and listing are refused (public access blocked)', () => {
    const denied = policy().Statement.filter(
      (st) =>
        st.Effect === 'Deny' &&
        isWildcardPrincipal(st.Principal) &&
        st.Condition?.Null?.['aws:PrincipalArn'] === 'true',
    );
    const actions = denied.flatMap((st) => asList(st.Action));
    expect(actions).toEqual(expect.arrayContaining(['s3:GetObject', 's3:ListBucket']));
  });

  it('BIL-07 / API-07: TLS only (aws:SecureTransport must be true for every request)', () => {
    const tls = policy().Statement.find(
      (st) =>
        st.Effect === 'Deny' &&
        isWildcardPrincipal(st.Principal) &&
        st.Condition?.Bool?.['aws:SecureTransport'] === 'false',
    );
    expect(tls).toBeDefined();
    expect(asList(tls!.Action)).toContain('s3:*');
    expect(asList(tls!.Resource)).toEqual(
      expect.arrayContaining(['arn:aws:s3:::BUCKET_NAME', 'arn:aws:s3:::BUCKET_NAME/*']),
    );
  });

  it('BIL-07 / CLAUDE.md section 11 (encryption at rest): an upload without server-side encryption is refused', () => {
    const enc = policy().Statement.find(
      (st) =>
        st.Effect === 'Deny' &&
        asList(st.Action).includes('s3:PutObject') &&
        st.Condition?.Null?.['s3:x-amz-server-side-encryption'] === 'true',
    );
    expect(enc).toBeDefined();
    expect(asList(enc!.Resource)).toEqual(['arn:aws:s3:::BUCKET_NAME/*']);
  });
});
