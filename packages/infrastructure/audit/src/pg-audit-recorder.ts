import type { AuditEntry, AuditRecorder } from '@propsquare/application-kernel';
import { bigintReplacer, type PoolClient } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { encryptValue, PLATFORM_SCOPE } from './pii-crypto';
import { getOrCreateDataKey } from './subject-keys';

export interface AuditDeps {
  readonly kek: Buffer;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

/** Marker stored in before/after in place of an encrypted value. `null` = value withheld (subject erased). */
export type PiiRef = { $pii: number | null };

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * AuditRecorder bound to one transaction (ADR-0014). Writes the audit row and its PII side-car with
 * the same client as the business change, so both commit or roll back together.
 */
export class PgAuditRecorder implements AuditRecorder {
  constructor(
    private readonly client: PoolClient,
    private readonly deps: AuditDeps,
  ) {}

  async record(entry: AuditEntry): Promise<void> {
    const id = this.deps.ids.next();
    const occurredAt = this.deps.clock.now();
    const piiFields = new Set(entry.pii?.fields ?? []);
    const secrets: Array<{ idx: number; value: unknown }> = [];

    const split = (obj: Readonly<Record<string, unknown>> | null | undefined): Record<string, unknown> | null => {
      if (!obj) return null;
      if (!isPlainObject(obj)) throw new Error('audit before/after must be plain objects');
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (piiFields.has(k) && v !== null && v !== undefined) {
          const idx = secrets.length;
          secrets.push({ idx, value: v });
          out[k] = { $pii: idx } satisfies PiiRef;
        } else {
          out[k] = v;
        }
      }
      return out;
    };
    const before = split(entry.before);
    const after = split(entry.after);

    let dek: Buffer | null = null;
    if (secrets.length > 0) {
      if (!entry.pii) throw new Error('unreachable');
      const scope = entry.tenantId ?? PLATFORM_SCOPE;
      dek = await getOrCreateDataKey(this.client, this.deps.kek, scope, entry.pii.subjectId);
      if (dek === null) {
        // Subject already erased: never store new personal data for them.
        for (const obj of [before, after]) {
          if (!obj) continue;
          for (const [k, v] of Object.entries(obj))
            if (isPlainObject(v) && '$pii' in v) obj[k] = { $pii: null } satisfies PiiRef;
        }
        secrets.length = 0;
      }
    }

    await this.client.query(
      `INSERT INTO audit.audit_log
         (id, tenant_id, property_id, actor_user_id, actor_kind, action, entity_type, entity_id,
          request_id, ip, user_agent, before, after, pii_subject_id, occurred_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15)`,
      [
        id,
        entry.tenantId,
        entry.propertyId,
        entry.actorUserId,
        entry.actorKind,
        entry.action,
        entry.entityType,
        entry.entityId,
        entry.meta.requestId,
        entry.meta.ip,
        entry.meta.userAgent?.slice(0, 512) ?? null,
        before === null ? null : JSON.stringify(before, bigintReplacer),
        after === null ? null : JSON.stringify(after, bigintReplacer),
        entry.pii?.subjectId ?? null,
        occurredAt.toISOString(),
      ],
    );

    if (dek && secrets.length > 0 && entry.pii) {
      for (const s of secrets) {
        await this.client.query(
          `INSERT INTO audit.audit_pii (audit_id, occurred_at, idx, tenant_id, subject_id, ciphertext)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            id,
            occurredAt.toISOString(),
            s.idx,
            entry.tenantId,
            entry.pii.subjectId,
            encryptValue(dek, s.value, id, s.idx),
          ],
        );
      }
    }
  }
}
