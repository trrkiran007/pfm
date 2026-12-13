import { UuidV7Generator } from '@propsquare/platform';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLATFORM_DEFAULT_TEMPLATES } from '../src';
import { startDbAt, type TestDb } from './support/db';

/**
 * I7 slice 5 (OQ-296, R23 / OQ-370, OQ-349): migration 0127 on data written before it. The deposit released defaults (in-app and
 * email) name {{deposit.applied}} and move to their next version with a `loaded` revision; a property override is untouched;
 * the WhatsApp mapping is unchanged.
 */
let db: TestDb & { readonly migrate: () => Promise<string[]> };
const ids = new UuidV7Generator();

beforeAll(async () => {
  db = await startDbAt('0126');
}, 240_000);
afterAll(async () => {
  await db?.stop();
});

describe('OQ-370 migration 0127: the deposit released wording', () => {
  it('OQ-370: the two platform defaults equal the catalogue text at version 2 with a loaded revision; an override is untouched', async () => {
    const [tenant, property, override] = [ids.next(), ids.next(), ids.next()];
    const before = await db.superPool.query<{ id: string; version: number }>(
      `SELECT id, version FROM communications.notification_template
        WHERE tenant_id IS NULL AND template_key = 'booking.deposit_released' AND channel IN ('in_app', 'email')`,
    );
    expect(before.rows.map((r) => r.version)).toEqual([1, 1]);
    await db.superPool.query(
      `INSERT INTO communications.notification_template (id, tenant_id, property_id, template_key, channel, language, subject,
         body, version)
       VALUES ($1, $2, $3, 'booking.deposit_released', 'in_app', 'en', 'Deposit back', 'Our own wording {{booking.link}}', 1)`,
      [override, tenant, property],
    );
    const applied = await db.migrate();
    expect(applied[0]).toMatch(/^0127_/);
    const after = await db.superPool.query<{ channel: string; subject: string; body: string; version: number }>(
      `SELECT channel, subject, body, version FROM communications.notification_template
        WHERE tenant_id IS NULL AND template_key = 'booking.deposit_released' AND channel IN ('in_app', 'email')
        ORDER BY channel`,
    );
    const expected = PLATFORM_DEFAULT_TEMPLATES.filter((t) => t.templateKey === 'booking.deposit_released')
      .map((t) => ({ channel: t.channel, subject: t.subject, body: t.body, version: 2 }))
      .sort((x, y) => x.channel.localeCompare(y.channel));
    expect(after.rows).toEqual(expected);
    expect(after.rows.every((r) => r.body.includes('{{deposit.applied}}'))).toBe(true);
    const revisions = await db.superPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM communications.notification_template_revision r
         JOIN communications.notification_template t ON t.id = r.template_id
        WHERE t.tenant_id IS NULL AND t.template_key = 'booking.deposit_released' AND r.template_version = 2
          AND r.change = 'loaded' AND r.body = t.body`,
    );
    expect(revisions.rows[0]!.n).toBe(2);
    const own = await db.superPool.query(
      `SELECT body, version FROM communications.notification_template WHERE id = $1`,
      [override],
    );
    expect(own.rows).toEqual([{ body: 'Our own wording {{booking.link}}', version: 1 }]);
  });
});

// ---- contract-tester additions (I7 slice 5 mutation review) ----
describe('OQ-370 migration 0127 leaves a default that already names the field (mutation review)', () => {
  it('OQ-370: a platform default already naming {{deposit.applied}} keeps its text and version; FORCE RLS is restored (N01, N04)', async () => {
    const own = await startDbAt('0126');
    try {
      const body = 'Already applied {{deposit.applied}} {{booking.link}}';
      await own.superPool.query(
        `UPDATE communications.notification_template SET body = $1
          WHERE tenant_id IS NULL AND template_key = 'booking.deposit_released' AND channel = 'email'`,
        [body],
      );
      await own.migrate();
      const rows = await own.superPool.query<{ channel: string; body: string; version: number }>(
        `SELECT channel, body, version FROM communications.notification_template
          WHERE tenant_id IS NULL AND template_key = 'booking.deposit_released' AND channel IN ('in_app', 'email')
          ORDER BY channel`,
      );
      expect(rows.rows.map((r) => [r.channel, r.version])).toEqual([
        ['email', 1],
        ['in_app', 2],
      ]);
      expect(rows.rows[0]!.body).toBe(body);
      const forced = await own.superPool.query<{ relname: string; forced: boolean }>(
        `SELECT relname, relforcerowsecurity AS forced FROM pg_class
          WHERE relnamespace = 'communications'::regnamespace
            AND relname IN ('notification_template', 'notification_template_revision') ORDER BY relname`,
      );
      expect(forced.rows).toEqual([
        { relname: 'notification_template', forced: true },
        { relname: 'notification_template_revision', forced: true },
      ]);
    } finally {
      await own.stop();
    }
  }, 240_000);
});
