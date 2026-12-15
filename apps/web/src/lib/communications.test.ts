import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import messages from '../messages/en.json';
import {
  ANNOUNCEMENT_STATUSES,
  APPROVAL_STATUSES,
  AUDIENCE_KINDS,
  CANCEL_REASONS,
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
  cancelFailureKey,
  invitationDeliveryKey,
  isoToLocalInput,
  listReadState,
  localInputToIso,
  missingPicks,
  sendBlockedKey,
  shareStep,
  parseOffsets,
  pickedOf,
  preferenceChanges,
  preferenceRows,
  cellKey,
} from './communications';

/**
 * I7 slice 9 (COM-01..COM-09, OQ-338, OQ-356, OQ-428, R33, NFR-15): the communications screens' helpers. Who is offered which
 * screen follows the BRD matrix row (OQ-338); nothing here computes a rule the server owns (API-04).
 */
const keys = messages as Record<string, string>;
const APP = resolve(__dirname, '../app');

describe('OQ-338 who is offered which communications screen', () => {
  it('OQ-338: staff read; only tenant admin and property manager edit templates and settings; the consumer reads none', () => {
    for (const r of ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR'])
      expect(canReadComms([r]), r).toBe(true);
    expect(canReadComms(['CONSUMER'])).toBe(false);
    expect(
      ['TENANT_ADMIN', 'PROPERTY_MANAGER', 'ACCOUNTANT', 'FRONT_DESK', 'AUDITOR'].filter((r) => canEditComms([r])),
    ).toEqual(['TENANT_ADMIN', 'PROPERTY_MANAGER']);
  });

  it('OQ-338 / R43: accountant and front desk create announcements; the auditor does not; the accountant edits reminders', () => {
    expect(canCreateAnnouncements(['ACCOUNTANT'])).toBe(true);
    expect(canCreateAnnouncements(['FRONT_DESK'])).toBe(true);
    expect(canCreateAnnouncements(['AUDITOR'])).toBe(false);
    expect(canCancelAnnouncements(['FRONT_DESK'])).toBe(false);
    expect(canEditReminders(['ACCOUNTANT'])).toBe(true);
    expect(canEditReminders(['FRONT_DESK'])).toBe(false);
  });

  it('BR-COM-06 / R34: usage is the tenant admin’s; the in-person share is a staff update', () => {
    expect(canSeeUsage(['TENANT_ADMIN'])).toBe(true);
    expect(canSeeUsage(['PROPERTY_MANAGER'])).toBe(false);
    expect(canShareInvitations(['PROPERTY_MANAGER'])).toBe(true);
    expect(canShareInvitations(['ACCOUNTANT'])).toBe(false);
  });
});

describe('COM-06 preferences as the server sent them', () => {
  const entries = [
    { type: 'invoice_posted', category: 'financial', channel: 'in_app', enabled: true },
    { type: 'invoice_posted', category: 'financial', channel: 'email', enabled: true },
    { type: 'announcement', category: 'announcement', channel: 'email', enabled: true },
  ];

  it('COM-06: one row per type in the server’s order; a channel the server did not send stays absent (not invented)', () => {
    expect(preferenceRows(entries)).toEqual([
      { type: 'invoice_posted', category: 'financial', channels: { in_app: true, email: true } },
      { type: 'announcement', category: 'announcement', channels: { email: true } },
    ]);
  });

  it('COM-06: a save sends only the changed cells (the floor is the server’s 422, not checked here)', () => {
    const edited = new Map([
      [cellKey('announcement', 'email'), false],
      [cellKey('invoice_posted', 'email'), true],
      [cellKey('invoice_posted', 'in_app'), false],
    ]);
    expect(preferenceChanges(entries, edited)).toEqual([
      { type: 'invoice_posted', channel: 'in_app', enabled: false },
      { type: 'announcement', channel: 'email', enabled: false },
    ]);
  });
});

describe('COM-03 / COM-04 form values (no rule in the client)', () => {
  it('COM-03: offsets parse as whole numbers; anything else is sent as not-a-number for the server to refuse', () => {
    expect(parseOffsets('-3, 0,3 , 7,15')).toEqual([-3, 0, 3, 7, 15]);
    expect(parseOffsets('1, x')[1]).toBeNaN();
    expect(parseOffsets('')).toEqual([]);
  });

  it('COM-04: the audience body per kind carries only the picked ids; occupancy keeps only known types', () => {
    expect(audienceOf('property', ['x'])).toEqual({ kind: 'property' });
    expect(audienceOf('structure_nodes', ['a', 'b'])).toEqual({
      kind: 'structure_nodes',
      structureNodeIds: ['a', 'b'],
    });
    expect(audienceOf('occupancy_types', ['owner', 'bogus'])).toEqual({
      kind: 'occupancy_types',
      occupancyTypes: ['owner'],
    });
    expect(audienceOf('defaulters', [])).toEqual({ kind: 'defaulters' });
    expect(pickedOf({ kind: 'members', memberIds: ['m1'] })).toEqual(['m1']);
    expect(pickedOf({ kind: 'property' })).toEqual([]);
  });

  it('COM-04: an empty or bad schedule time is no instant', () => {
    // A15 (R64 m1): the wall time is read in the property's zone (the second argument), never the browser's.
    expect(localInputToIso('', 'Asia/Kolkata')).toBeNull();
    expect(localInputToIso('not a time', 'Asia/Kolkata')).toBeNull();
    expect(localInputToIso('2030-01-02T10:00', 'Asia/Kolkata')).toBe('2030-01-02T04:30:00.000Z');
  });

  it('OQ-428: a cancel that loses to the send (409) shows its own message; anything else the generic one', () => {
    expect(cancelFailureKey('INVALID_STATE')).toBe('comms.announcements.cancelLost');
    // A15 (R64 m2): a VERSION_CONFLICT means the announcement changed (reload), not that it went out first.
    expect(cancelFailureKey('VERSION_CONFLICT')).toBe('comms.announcements.changedReload');
    expect(cancelFailureKey('FORBIDDEN')).toBeNull();
    expect(keys['comms.announcements.cancelLost']).toBeTruthy();
    expect(keys['comms.announcements.changedReload']).toBeTruthy();
  });
});

describe('NFR-15 / R33 the communications screens', () => {
  it('NFR-15: every value of each closed set has its en.json string', () => {
    const sets: Array<[string, readonly string[]]> = [
      ['comms.channel', CHANNELS],
      ['comms.messageStatus', MESSAGE_STATUSES],
      ['comms.announcementStatus', ANNOUNCEMENT_STATUSES],
      ['comms.approval', APPROVAL_STATUSES],
      ['comms.audience.kinds', AUDIENCE_KINDS],
      ['comms.audience.occupancy', OCCUPANCY_TYPES],
      ['comms.cancelReason', CANCEL_REASONS],
      ['comms.type', NOTIFICATION_TYPES],
    ];
    const missing = sets.flatMap(([prefix, values]) => values.map((v) => `${prefix}.${v}`)).filter((k) => !(k in keys));
    expect(missing).toEqual([]);
  });

  /** Every page.tsx under a folder. */
  const pages = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? pages(p) : n === 'page.tsx' ? [p] : [];
    });

  it('R33: every communications link in the shell, the hub and the area navigation is a real page', () => {
    const sources = ['app/layout.tsx', 'app/communications/page.tsx']
      .map((f) => readFileSync(join(APP, f), 'utf8'))
      .concat(readFileSync(resolve(__dirname, '../components/communications-ui.tsx'), 'utf8'));
    const links = new Set(
      sources.flatMap((s) =>
        [
          ...s.matchAll(
            /['"`](\/app\/(?:communications|my-announcements|notification-preferences|notifications)[\w/-]*)['"`#]/g,
          ),
        ].map((m) => m[1]!),
      ),
    );
    expect(links.size).toBeGreaterThanOrEqual(9);
    for (const l of links) expect(existsSync(join(APP, l, 'page.tsx')), l).toBe(true);
  });

  it('OQ-356: every communications page reads through the latest-answer hook (a stale answer is ignored)', () => {
    const files = [
      ...pages(join(APP, 'app', 'communications')),
      ...pages(join(APP, 'app', 'my-announcements')),
      join(APP, 'app', 'notifications', 'page.tsx'),
      join(APP, 'app', 'notification-preferences', 'page.tsx'),
      join(APP, 'app', 'units', '[unitId]', 'communications', 'page.tsx'),
      join(APP, 'app', 'staff', 'invitations', '[invitationId]', 'share', 'page.tsx'),
    ];
    expect(files.length).toBeGreaterThanOrEqual(13);
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      // A page either reads through useLatestRead or only composes components that do (the hub, the log page).
      const reads = /api\.GET\(/.test(src);
      if (reads) expect(src, f).toMatch(/useLatestRead\(/);
      expect(src, f).not.toMatch(/useEffect\(\s*\(\)\s*=>\s*void\s+api\./);
    }
  });
});

describe('I7 slice 9 fix pass (R61, R64 M1, m1, m5, m9) the communications screen helpers', () => {
  it('R64 m1: schedule and log filter times are read and shown in the property zone, whatever the browser zone', () => {
    expect(localInputToIso('2026-12-15T22:00', 'Asia/Kolkata')).toBe('2026-12-15T16:30:00.000Z');
    expect(localInputToIso('2026-12-15T22:00', 'America/New_York')).toBe('2026-12-16T03:00:00.000Z');
    expect(isoToLocalInput('2026-12-15T16:30:00.000Z', 'Asia/Kolkata')).toBe('2026-12-15T22:00');
    expect(isoToLocalInput(null, 'Asia/Kolkata')).toBe('');
  });

  it('R64 M1: Count, Send now and Schedule are refused while the form has unsaved changes (they act on the saved version)', () => {
    expect(sendBlockedKey(true)).toBe('comms.announcements.unsaved');
    expect(sendBlockedKey(false)).toBeNull();
    expect(keys['comms.announcements.unsaved']).toBeTruthy();
  });

  it('R61: the invitation list and share screen say awaiting, shared or sent from the server’s delivery', () => {
    expect(invitationDeliveryKey('awaiting_in_person')).toBe('comms.share.awaiting');
    expect(invitationDeliveryKey('shared_in_person')).toBe('comms.share.shared');
    expect(invitationDeliveryKey(undefined)).toBe('comms.share.sent');
    for (const k of [
      'comms.share.shared',
      'comms.share.reissue',
      'comms.share.reissueConfirm',
      'comms.share.reissueWarning',
    ])
      expect(keys[k], k).toBeTruthy();
  });

  it('R61: a shared invitation is re-issued only after a confirmation; an awaiting one is issued at once; a sent one never', () => {
    expect(shareStep('awaiting_in_person', false)).toBe('issue');
    expect(shareStep('shared_in_person', false)).toBe('confirm');
    expect(shareStep('shared_in_person', true)).toBe('issue');
    expect(shareStep(undefined, true)).toBe('none');
  });

  it('R64 m5 / OQ-356: a list shows its rows only while they answer the current query; a later page keeps them', () => {
    expect(listReadState({ rows: 3, appending: false, state: 'loading' })).toBe('loading');
    expect(listReadState({ rows: 3, appending: true, state: 'loading' })).toBe('ready');
    expect(listReadState({ rows: 3, appending: true, state: 'error' })).toBe('ready');
    expect(listReadState({ rows: 0, appending: false, state: 'error' })).toBe('error');
    expect(listReadState({ rows: 2, appending: false, state: 'ready' })).toBe('ready');
  });

  it('R64 m9: picks not on the loaded pages are listed so an edit can see and remove them', () => {
    expect(missingPicks(['a', 'b', 'c'], [{ id: 'b' }])).toEqual(['a', 'c']);
    expect(missingPicks([], [{ id: 'b' }])).toEqual([]);
  });
});
