import { checkedCursor } from '@propsquare/platform';
import type { PoolClient } from '@propsquare/platform';
import { decryptValue, PLATFORM_SCOPE } from './pii-crypto';
import { readDataKey } from './subject-keys';

export interface AuditSearchFilters {
  readonly scopes?: ReadonlyArray<{
    readonly propertyIds: readonly string[] | null;
    readonly actionPrefixes?: readonly string[];
  }>;
  readonly actorUserId?: string;
  readonly entityType?: string;
  readonly entityId?: string;
  /** Exact action or a prefix ending in '.' (e.g. `tenancy.property.`). */
  readonly action?: string;
  /** Restrict to these action prefixes (ACCOUNTANT `finance_events_only`). */
  readonly actionPrefixes?: readonly string[];
  readonly propertyId?: string;
  readonly from?: Date;
  readonly to?: Date;
}

export interface AuditRecord {
  readonly id: string;
  readonly tenantId: string | null;
  readonly propertyId: string | null;
  readonly actorUserId: string | null;
  readonly actorKind: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly requestId: string | null;
  readonly ip: string | null;
  readonly userAgent: string | null;
  readonly before: Record<string, unknown> | null;
  readonly after: Record<string, unknown> | null;
  readonly occurredAt: string;
}

export interface AuditPage {
  readonly items: AuditRecord[];
  readonly nextCursor: string | null;
}

export const ERASED = '[erased]';

interface Row {
  id: string;
  tenant_id: string | null;
  property_id: string | null;
  actor_user_id: string | null;
  actor_kind: string;
  action: string;
  entity_type: string;
  entity_id: string | null;
  request_id: string | null;
  ip: string | null;
  user_agent: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  pii_subject_id: string | null;
  occurred_at: Date;
}

const encodeCursor = (r: Row) => Buffer.from(`${r.occurred_at.toISOString()}|${r.id}`).toString('base64url');
function decodeCursor(c: string): { at: string; id: string } | null {
  const parts = checkedCursor(Buffer.from(c, 'base64url').toString('utf8').split('|'), ['instant', 'uuid']);
  return parts ? { at: parts[0] as string, id: parts[1] as string } : null;
}

/**
 * ADM-02 search, newest first, keyset-paginated. Runs under the caller's RLS context, so it only
 * ever sees the active tenant's rows (or platform rows in platform scope). PII is decrypted when the
 * subject key exists, otherwise replaced by `[erased]`.
 */
export async function searchAuditLog(
  client: PoolClient,
  kek: Buffer,
  filters: AuditSearchFilters,
  page: { limit: number; cursor?: string },
): Promise<AuditPage> {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replace('?', `$${params.length}`));
  };
  if (filters.actorUserId) add('actor_user_id = ?', filters.actorUserId);
  if (filters.entityType) add('entity_type = ?', filters.entityType);
  if (filters.entityId) add('entity_id = ?', filters.entityId);
  if (filters.propertyId) add('property_id = ?', filters.propertyId);
  if (filters.action) {
    if (filters.action.endsWith('.')) add("action LIKE ? || '%'", filters.action.replace(/[%_\\]/g, '\\$&'));
    else add('action = ?', filters.action);
  }
  if (filters.actionPrefixes) {
    params.push(filters.actionPrefixes.map((p) => `${p.replace(/[%_\\]/g, '\\$&')}%`));
    where.push(`action LIKE ANY($${params.length}::text[])`);
  }
  if (filters.scopes) {
    const ors: string[] = [];
    for (const sc of filters.scopes) {
      const parts: string[] = [];
      if (sc.propertyIds) {
        params.push([...sc.propertyIds]);
        parts.push(`property_id = ANY($${params.length}::uuid[])`);
      }
      if (sc.actionPrefixes) {
        params.push(sc.actionPrefixes.map((x) => `${x.replace(/[%_\\]/g, '\\$&')}%`));
        parts.push(`action LIKE ANY($${params.length}::text[])`);
      }
      ors.push(parts.length ? `(${parts.join(' AND ')})` : 'TRUE');
    }
    where.push(ors.length ? `(${ors.join(' OR ')})` : 'FALSE');
  }
  if (filters.from) add('occurred_at >= ?', filters.from.toISOString());
  if (filters.to) add('occurred_at < ?', filters.to.toISOString());
  if (page.cursor) {
    const c = decodeCursor(page.cursor);
    if (c) {
      params.push(c.at, c.id);
      where.push(`(occurred_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
  }
  const limit = Math.min(Math.max(page.limit, 1), 10_000);
  params.push(limit + 1);
  const { rows } = await client.query<Row>(
    `SELECT id, tenant_id, property_id, actor_user_id, actor_kind, action, entity_type, entity_id,
            request_id, host(ip) AS ip, user_agent, before, after, pii_subject_id, occurred_at
       FROM audit.audit_log
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY occurred_at DESC, id DESC
      LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = await revealPii(client, kek, pageRows);
  const last = pageRows[pageRows.length - 1];
  return { items, nextCursor: hasMore && last ? encodeCursor(last) : null };
}

async function revealPii(client: PoolClient, kek: Buffer, rows: Row[]): Promise<AuditRecord[]> {
  const withPii = rows.filter((r) => r.pii_subject_id);
  const secrets = new Map<string, Map<number, Buffer>>();
  if (withPii.length) {
    const { rows: pii } = await client.query<{ audit_id: string; idx: number; ciphertext: Buffer }>(
      'SELECT audit_id, idx, ciphertext FROM audit.audit_pii WHERE audit_id = ANY($1::uuid[])',
      [withPii.map((r) => r.id)],
    );
    for (const p of pii) {
      const m = secrets.get(p.audit_id) ?? new Map<number, Buffer>();
      m.set(p.idx, p.ciphertext);
      secrets.set(p.audit_id, m);
    }
  }
  const keyCache = new Map<string, Buffer | null>();
  const keyFor = async (scope: string, subject: string) => {
    const k = `${scope}:${subject}`;
    if (!keyCache.has(k)) {
      // An unreadable key (corrupt, or wrapped under an unknown KEK) reads as erased; one bad key must
      // never make the whole audit search fail.
      let dek: Buffer | null = null;
      try {
        dek = (await readDataKey(client, kek, scope, subject)) ?? null;
      } catch {
        dek = null;
      }
      keyCache.set(k, dek);
    }
    return keyCache.get(k) ?? null;
  };

  const out: AuditRecord[] = [];
  for (const r of rows) {
    let before = r.before;
    let after = r.after;
    if (r.pii_subject_id) {
      const dek = await keyFor(r.tenant_id ?? PLATFORM_SCOPE, r.pii_subject_id);
      const cts = secrets.get(r.id);
      const reveal = (obj: Record<string, unknown> | null) => {
        if (!obj) return obj;
        const o: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(obj)) {
          if (v && typeof v === 'object' && '$pii' in (v as object)) {
            const idx = (v as { $pii: number | null }).$pii;
            const ct = idx === null ? undefined : cts?.get(idx);
            o[k] = dek && ct && idx !== null ? safeDecrypt(dek, ct, r.id, idx) : ERASED;
          } else o[k] = v;
        }
        return o;
      };
      before = reveal(before);
      after = reveal(after);
    }
    out.push({
      id: r.id,
      tenantId: r.tenant_id,
      propertyId: r.property_id,
      actorUserId: r.actor_user_id,
      actorKind: r.actor_kind,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      requestId: r.request_id,
      ip: r.ip,
      userAgent: r.user_agent,
      before,
      after,
      occurredAt: new Date(r.occurred_at).toISOString(),
    });
  }
  return out;
}

function safeDecrypt(dek: Buffer, ct: Buffer, auditId: string, idx: number): unknown {
  try {
    return decryptValue(dek, ct, auditId, idx);
  } catch {
    return ERASED;
  }
}

/** ADM-02 export: RFC 4180 CSV. Spreadsheet formula injection is neutralised (=, +, -, @ prefixes). */
export function auditRecordsToCsv(records: readonly AuditRecord[]): string {
  const cols: Array<keyof AuditRecord> = [
    'occurredAt',
    'action',
    'entityType',
    'entityId',
    'actorUserId',
    'actorKind',
    'propertyId',
    'ip',
    'requestId',
    'before',
    'after',
  ];
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...records.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n') + '\r\n';
}
