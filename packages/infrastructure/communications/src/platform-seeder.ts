import { withRequestTransaction, type Pool } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { PLATFORM_WHATSAPP_MAPPINGS } from './platform-defaults';

/**
 * Development and tests only (COM-15; owner ruling R6 / OQ-348). The platform defaults and mappings are loaded by migration 0117,
 * every mapping `pending`. This seeder plays the fake provider's answer: it sets each mapping's approval status to the one the
 * fake reports (most approved; a few pending, paused or rejected so the skip path is visible). It inserts nothing and never
 * writes a secret notice (R8). Idempotent: a mapping already in that status is left alone. A deployed environment approves
 * mappings only through the platform admin's provider sync (WhatsAppTemplateAdminService).
 */
export async function seedPlatformTemplates(
  pool: Pool,
  deps: { readonly ids: IdGenerator; readonly clock: Clock },
): Promise<{ mappings: number }> {
  return withRequestTransaction(pool, { tenantId: null, scope: 'platform' }, async ({ client }) => {
    const now = deps.clock.now();
    let mappings = 0;
    for (const m of PLATFORM_WHATSAPP_MAPPINGS) {
      const r = await client.query(
        `UPDATE communications.whatsapp_template
            SET approval_status = $3, status_synced_at = $4, updated_at = $4, version = version + 1
          WHERE tenant_id IS NULL AND provider = 'touchbaze' AND provider_template_name = $1 AND language = $2
            AND approval_status <> $3`,
        [m.providerTemplateName, m.language, m.approvalStatus, now],
      );
      mappings += r.rowCount ?? 0;
    }
    return { mappings };
  });
}
