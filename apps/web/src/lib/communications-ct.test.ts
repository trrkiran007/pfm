// I7 slice 9 contract-tester proposal (OQ-338, R43, R34, BR-COM-06, COM-03, COM-04, COM-06, NFR-15). Kills W03-W08, W12, W16,
// W18, W19, W22, W23, W26, W29-W32. The server sources are read as text (clients never import the domain, API-04), as
// notice-routes.test.ts does: the role helpers must offer exactly what the server permission matrix allows, and each closed set
// must equal the enum the API documents.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ANNOUNCEMENT_STATUSES,
  APPROVAL_STATUSES,
  AUDIENCE_KINDS,
  CANCEL_REASONS,
  CATEGORIES,
  CHANNELS,
  MESSAGE_STATUSES,
  NOTIFICATION_TYPES,
  OCCUPANCY_TYPES,
  audienceOf,
  canCancelAnnouncements,
  canCreateAnnouncements,
  canEditComms,
  canEditReminders,
  canReadComms,
  canSeeUsage,
  canShareInvitations,
  cellKey,
  parseOffsets,
  pickedOf,
  preferenceChanges,
} from './communications';

const REPO = resolve(__dirname, '../../../..');
const ROLES = ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR', 'CONSUMER'] as const;

/** One row of the server's permission matrix (packages/domain/shared-kernel/src/access/permissions.ts), read as text. */
function matrixRow(resource: string): Record<string, string> {
  const src = readFileSync(resolve(REPO, 'packages/domain/shared-kernel/src/access/permissions.ts'), 'utf8');
  const block = new RegExp(`\\n  ${resource}: \\{([^}]*)\\}`).exec(src);
  if (!block) throw new Error(`no ${resource} row`);
  return Object.fromEntries([...block[1]!.matchAll(/(\w+): '([^']*)'/g)].map((m) => [m[1]!, m[2]!.split(' ')[0]!]));
}
const holds = (resource: string, letter: string) => {
  const row = matrixRow(resource);
  return ROLES.filter((r) => (row[r] ?? '').includes(letter));
};

describe('OQ-338 / R43 / R34 the screens offered follow the server permission matrix exactly', () => {
  it('OQ-338: each helper offers exactly the roles the server matrix allows', () => {
    const offered = (fn: (roles: readonly string[]) => boolean) => ROLES.filter((r) => fn([r]));
    expect(offered(canReadComms)).toEqual(holds('notification_message', 'R'));
    expect(offered(canEditComms)).toEqual(holds('notification_template', 'U'));
    expect(offered(canEditReminders)).toEqual(holds('notification_rule', 'U'));
    expect(offered(canCreateAnnouncements)).toEqual(holds('announcement', 'C'));
    expect(offered(canCancelAnnouncements)).toEqual(holds('announcement', 'D'));
    expect(offered(canShareInvitations)).toEqual(holds('staff', 'U'));
    expect(offered(canSeeUsage)).toEqual(['TENANT_ADMIN']);
  });

  it('OQ-338: a user holding several roles is offered what any of them allows', () => {
    expect(canReadComms(['CONSUMER', 'ACCOUNTANT'])).toBe(true);
    expect(canCreateAnnouncements(['AUDITOR', 'FRONT_DESK'])).toBe(true);
    expect(canEditComms(['ACCOUNTANT', 'PROPERTY_MANAGER'])).toBe(true);
  });
});

describe('COM-06 / COM-03 / COM-04 form values (no rule in the client)', () => {
  it('COM-06: a cell the user never touched is never sent, whatever its value', () => {
    const entries = [
      { type: 'announcement', category: 'announcement', channel: 'email', enabled: false },
      { type: 'announcement', category: 'announcement', channel: 'in_app', enabled: true },
    ];
    expect(preferenceChanges(entries, new Map([[cellKey('announcement', 'in_app'), false]]))).toEqual([
      { type: 'announcement', channel: 'in_app', enabled: false },
    ]);
    expect(preferenceChanges(entries, new Map())).toEqual([]);
  });

  it('COM-03: only whole numbers parse; decimals, hex, exponents and signs inside are sent as not-a-number', () => {
    const out = parseOffsets('1.5, 0x10, 1e1, 3-, +2, -7');
    expect(out.slice(0, 5).every((n) => Number.isNaN(n))).toBe(true);
    expect(out[5]).toBe(-7);
  });

  it('COM-04: the unit type and member audiences carry the picked ids; a stored occupancy audience shows as picked', () => {
    expect(audienceOf('unit_types', ['u1', 'u2'])).toEqual({ kind: 'unit_types', unitTypeIds: ['u1', 'u2'] });
    expect(audienceOf('members', ['m1'])).toEqual({ kind: 'members', memberIds: ['m1'] });
    expect(pickedOf({ kind: 'occupancy_types', occupancyTypes: ['owner', 'lessee'] })).toEqual(['owner', 'lessee']);
    expect(pickedOf({ kind: 'unit_types', unitTypeIds: ['u1'] })).toEqual(['u1']);
  });
});

describe('NFR-15 the closed sets equal what the API documents', () => {
  const doc = JSON.parse(readFileSync(resolve(REPO, 'packages/contracts/openapi/openapi.json'), 'utf8')) as {
    components: {
      schemas: Record<string, { enum?: string[]; oneOf?: unknown[]; properties?: Record<string, unknown> }>;
    };
  };
  const s = doc.components.schemas;
  const enumOf = (name: string) => s[name]?.enum ?? [];

  it('NFR-15: channels, statuses, approvals, categories, occupancy, cancel reasons and audience kinds match the OpenAPI enums', () => {
    expect([...CHANNELS]).toEqual(enumOf('TemplateChannel'));
    expect([...MESSAGE_STATUSES]).toEqual(enumOf('MessageStatus'));
    expect([...ANNOUNCEMENT_STATUSES]).toEqual(enumOf('AnnouncementStatus'));
    expect([...APPROVAL_STATUSES]).toEqual(enumOf('WhatsAppApprovalStatus'));
    expect([...CATEGORIES]).toEqual(enumOf('NotificationCategory'));
    expect([...OCCUPANCY_TYPES]).toEqual(enumOf('OccupancyType'));
    const cancel = s.Announcement?.properties?.cancelReason as { enum?: (string | null)[] } | undefined;
    expect([...CANCEL_REASONS]).toEqual((cancel?.enum ?? []).filter((v) => v !== null));
    const kinds =
      JSON.stringify(s.AnnouncementAudience?.oneOf ?? []).match(/"kind":\{"type":"string","enum":\["(\w+)"\]/g) ?? [];
    expect([...AUDIENCE_KINDS].sort()).toEqual(kinds.map((k) => /\["(\w+)"\]/.exec(k)![1]).sort());
  });

  it('NFR-15: the notification types are the domain catalogue’s set (packages/domain/communications/src/notice-catalogue.ts)', () => {
    const src = readFileSync(resolve(REPO, 'packages/domain/communications/src/notice-catalogue.ts'), 'utf8');
    const list = /export const NotificationTypes = \[([\s\S]*?)\]/.exec(src)?.[1] ?? '';
    expect([...NOTIFICATION_TYPES].sort()).toEqual([...list.matchAll(/'(\w+)'/g)].map((m) => m[1]).sort());
  });
});
