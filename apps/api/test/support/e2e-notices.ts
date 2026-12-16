import { expect } from 'vitest';
import type { BrowserPage, Journey } from './browser-journey';
import type { Harness } from './harness';
import { sql } from './receivables-s2';

/**
 * I7 slice 9 (I7.md "Journeys": E2E-02, E2E-03 and E2E-06 notice steps through the real pipeline). One notice of one member, as
 * Communications decided and delivered it: each external message with its status and status history, and the in-app items.
 * Ids, keys and statuses only (no address, number or text).
 */
export async function noticeTrail(
  h: Harness,
  n: { tenantId: string; memberId: string; templateKey: string; dataKey: string; id: string },
) {
  const recipient = `member:${n.memberId}`;
  const external = await sql<{ id: string; channel: string; status: string; history: string[] }>(
    h,
    `SELECT m.id, m.channel, m.status,
            coalesce((SELECT array_agg(e.to_status ORDER BY e.at, e.id) FROM communications.message_event e
                       WHERE e.message_id = m.id), '{}') AS history
       FROM communications.message m JOIN communications.notification n ON n.id = m.notification_id
      WHERE m.tenant_id = $1 AND m.template_key = $2 AND n.data->>$3 = $4 AND n.recipient_key = $5
      ORDER BY m.channel`,
    [n.tenantId, n.templateKey, n.dataKey, n.id, recipient],
  );
  const [inApp] = await sql<{ n: number }>(
    h,
    `SELECT count(*)::int AS n FROM communications.in_app_item i JOIN communications.notification n ON n.id = i.notification_id
      WHERE i.tenant_id = $1 AND i.template_key = $2 AND n.data->>$3 = $4 AND n.recipient_key = $5`,
    [n.tenantId, n.templateKey, n.dataKey, n.id, recipient],
  );
  return { external, inApp: inApp!.n };
}

/**
 * The notice went through the real pipeline: its email was queued and then sent by the fake provider (no message failed), and
 * an in-app item was written; the member's centre (`GET /me/notifications`, the member's own token) lists it with a rendered
 * title. With a page, the centre screen shows that title. Returns the titles.
 */
export async function expectNoticeDelivered(
  h: Harness,
  n: {
    tenantId: string;
    memberId: string;
    templateKey: string;
    dataKey: string;
    id: string;
    token: string;
    page?: { j: Journey; page: BrowserPage };
  },
): Promise<string[]> {
  const t = await noticeTrail(h, n);
  const email = t.external.find((m) => m.channel === 'email');
  expect(email, `${n.templateKey}: an email message`).toBeDefined();
  // CT O1: the email was queued first, then sent by the fake provider.
  expect(email!.history[0], `${n.templateKey}: email queued first`).toBe('queued');
  expect(email!.history.indexOf('sent'), `${n.templateKey}: email sent after queued`).toBeGreaterThan(0);
  for (const m of t.external)
    expect(['sent', 'delivered', 'read'], `${n.templateKey} ${m.channel}`).toContain(m.status);
  expect(t.inApp, `${n.templateKey}: in-app`).toBeGreaterThanOrEqual(1);
  const items = (await h.get('/me/notifications', n.token, { limit: 50 })).body.items as Array<{
    templateKey: string;
    title: string | null;
  }>;
  const titles = items.filter((i) => i.templateKey === n.templateKey).map((i) => i.title);
  expect(titles.length, `${n.templateKey}: in the member's centre`).toBeGreaterThan(0);
  expect(
    titles.every((x) => typeof x === 'string' && x.length > 0),
    `${n.templateKey}: titled`,
  ).toBe(true);
  if (n.page) {
    const { j, page } = n.page;
    await page.goto(`${j.webOrigin}/app/notifications`);
    await j.waitIdle(page);
    await j.waitForText(page, titles[0]!);
  }
  return titles as string[];
}
