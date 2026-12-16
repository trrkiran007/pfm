import { describe, expect, it } from 'vitest';
import { BoundedExecutor } from './bounded-executor';
import { memberInvitationIdentifier, memberInvitationMobile } from './member-invitation-request';

/**
 * I7 slice 5 fix pass (R32 M2, R34): the bounded in-process executor the email OTP is sent on after the commit (the response
 * never waits on the provider, so a known and an unknown account do the same awaited work), and the identifier a member is
 * invited on (email when the member has one, else the mobile, shared in person).
 */
describe('M2 (R32) the bounded executor of after-commit sends', () => {
  it('M2: submit returns at once; the task runs in the background; at most `concurrency` run together', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const started: number[] = [];
    const ex = new BoundedExecutor({ concurrency: 2, maxQueued: 10, onError: () => undefined });
    for (const n of [1, 2, 3])
      ex.submit(async () => {
        started.push(n);
        await gate;
      });
    expect(started).toEqual([1, 2]);
    release();
    await ex.idle();
    expect(started).toEqual([1, 2, 3]);
  });

  it('M2: an error goes to onError (counted), never to the caller; a full queue drops and reports queue_full', async () => {
    const errors: string[] = [];
    const ex = new BoundedExecutor({
      concurrency: 1,
      maxQueued: 1,
      onError: (code) => void errors.push(code),
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    ex.submit(async () => gate);
    ex.submit(async () => {
      throw new Error('provider down');
    });
    ex.submit(async () => undefined);
    expect(errors).toEqual(['queue_full']);
    release();
    await ex.idle();
    expect(errors).toEqual(['queue_full', 'task_failed']);
  });
});

describe('R34 the identifier a member is invited on', () => {
  it('R34: email when the member has one (sent by email); else the mobile (awaiting in person)', () => {
    expect(memberInvitationIdentifier({ mobile: '+919700000001', email: 'member@example.test' })).toEqual({
      kind: 'email',
      value: 'member@example.test',
    });
    expect(memberInvitationIdentifier({ mobile: '+919700000001', email: null })).toEqual({
      kind: 'mobile',
      value: '+919700000001',
    });
    expect(memberInvitationIdentifier({ mobile: null, email: null })).toBeNull();
  });
});

describe('OQ-398 (R36) the member mobile kept with an email invitation', () => {
  it('OQ-398: an invitation sent by email keeps the member mobile, to attach as a login identifier on acceptance', () => {
    expect(memberInvitationMobile({ mobile: ' +919700000001 ', email: 'member@example.test' })).toBe('+919700000001');
  });
  it('OQ-398: nothing is kept without an email (the mobile is the target), without a mobile, or for a malformed one', () => {
    expect(memberInvitationMobile({ mobile: '+919700000001', email: null })).toBeNull();
    expect(memberInvitationMobile({ mobile: null, email: 'member@example.test' })).toBeNull();
    expect(memberInvitationMobile({ mobile: '9700000001', email: 'member@example.test' })).toBeNull();
    expect(memberInvitationMobile({ mobile: '+919700000001', email: 'not-an-email' })).toBeNull();
    expect(memberInvitationMobile(null)).toBeNull();
  });
});
