import { withRequestTransaction, type Pool } from '@propsquare/platform';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import { PLATFORM_DEFAULT_TEMPLATES, PLATFORM_WHATSAPP_MAPPINGS } from './platform-defaults';

/**
 * I7 slice 1 (COM-05, COM-15): writes the platform default templates and the WhatsApp mappings as platform rows (tenant NULL),
 * in platform scope, as the runtime role (RLS applies: only platform scope may write them). Idempotent: an existing row of the
 * same key, channel and language (or provider name and language) is left as it is. Used by the demo seed and the tests; a
 * deployed environment loads them by an operations step (proposed OQ).
 */
export async function seedPlatformTemplates(
  pool: Pool,
  deps: { readonly ids: IdGenerator; readonly clock: Clock },
): Promise<{ templates: number; mappings: number }> {
  return withRequestTransaction(pool, { tenantId: null, scope: 'platform' }, async ({ client }) => {
    const now = deps.clock.now();
    let mappings = 0;
    let templates = 0;
    for (const m of PLATFORM_WHATSAPP_MAPPINGS) {
      const r = await client.query(
        `INSERT INTO communications.whatsapp_template
           (id, tenant_id, template_key, provider, provider_template_name, language, variables, body_preview, approval_status,
            status_synced_at, created_at, updated_at)
         VALUES ($1, NULL, $2, 'touchbaze', $3, $4, $5, $6, $7, $8, $8, $8)
         ON CONFLICT ON CONSTRAINT whatsapp_template_provider_name DO NOTHING`,
        [
          deps.ids.next(),
          m.templateKey,
          m.providerTemplateName,
          m.language,
          [...m.variables],
          m.bodyPreview,
          m.approvalStatus,
          now,
        ],
      );
      mappings += r.rowCount ?? 0;
    }
    const insertDefault = async (values: unknown[]) => {
      const r = await client.query(
        `INSERT INTO communications.notification_template
           (id, tenant_id, property_id, template_key, channel, language, subject, body, whatsapp_template_id, created_at, updated_at)
         VALUES ($1, NULL, NULL, $2, $3, $4, $5, $6, $7, $8, $8)
         ON CONFLICT (tenant_id, property_id, template_key, channel, language) WHERE deleted_at IS NULL DO NOTHING`,
        values,
      );
      templates += r.rowCount ?? 0;
    };
    for (const t of PLATFORM_DEFAULT_TEMPLATES)
      await insertDefault([deps.ids.next(), t.templateKey, t.channel, t.language, t.subject, t.body, null, now]);
    for (const m of PLATFORM_WHATSAPP_MAPPINGS) {
      const { rows } = await client.query<{ id: string }>(
        `SELECT id FROM communications.whatsapp_template
          WHERE tenant_id IS NULL AND provider = 'touchbaze' AND provider_template_name = $1 AND language = $2`,
        [m.providerTemplateName, m.language],
      );
      const id = rows[0]?.id;
      if (!id) throw new Error(`mapping ${m.providerTemplateName} missing`);
      await insertDefault([deps.ids.next(), m.templateKey, 'whatsapp', m.language, null, null, id, now]);
    }
    return { templates, mappings };
  });
}
