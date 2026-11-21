import type { PoolClient } from '@propsquare/platform';
import { newDataKey, unwrapDataKey, wrapDataKey } from './pii-crypto';

/** null = the subject's key was shredded (erased); values can no longer be decrypted. */
export type DataKey = Buffer | null;

/**
 * Get the subject's data key in a scope, creating it on first use. Concurrent first uses converge
 * on one key (INSERT … ON CONFLICT DO NOTHING, then re-read).
 */
export async function getOrCreateDataKey(
  client: PoolClient,
  kek: Buffer,
  scope: string,
  subjectId: string,
): Promise<DataKey> {
  const existing = await readDataKey(client, kek, scope, subjectId);
  if (existing !== undefined) return existing;
  const dek = newDataKey();
  await client.query(
    `INSERT INTO audit.pii_subject_key (tenant_scope, subject_id, wrapped_dek) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_scope, subject_id) DO NOTHING`,
    [scope, subjectId, wrapDataKey(kek, dek, scope, subjectId)],
  );
  const stored = await readDataKey(client, kek, scope, subjectId);
  if (stored === undefined) throw new Error('pii subject key not visible after insert (RLS context?)');
  return stored;
}

/** undefined = no key yet; null = shredded. */
export async function readDataKey(
  client: PoolClient,
  kek: Buffer,
  scope: string,
  subjectId: string,
): Promise<DataKey | undefined> {
  const { rows } = await client.query<{ wrapped_dek: Buffer | null }>(
    'SELECT wrapped_dek FROM audit.pii_subject_key WHERE tenant_scope = $1 AND subject_id = $2',
    [scope, subjectId],
  );
  const row = rows[0];
  if (!row) return undefined;
  return row.wrapped_dek ? unwrapDataKey(kek, row.wrapped_dek, scope, subjectId) : null;
}

/**
 * Erase a data subject (ADM-08, R1): destroy every wrapped key of the subject visible to this
 * connection (one tenant under tenant context, all scopes under ps_system). Audit rows are untouched.
 * Returns the number of keys shredded.
 */
export async function shredSubject(client: PoolClient, subjectId: string): Promise<number> {
  const res = await client.query(
    `UPDATE audit.pii_subject_key SET wrapped_dek = NULL, shredded_at = now()
      WHERE subject_id = $1 AND wrapped_dek IS NOT NULL`,
    [subjectId],
  );
  return res.rowCount ?? 0;
}
