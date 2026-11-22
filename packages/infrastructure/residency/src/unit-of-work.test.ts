import { describe, expect, it } from 'vitest';
import { pgErrorOf, uniqueViolationMessage } from './unit-of-work';

describe('m2 / residency unique violations map by constraint name', () => {
  it('m2 / IAM-04: a join request collision gets the pending-request message, not the member contact message', () => {
    expect(uniqueViolationMessage('join_request_pending_per_user')).toMatch(/pending request/);
    expect(uniqueViolationMessage('join_request_pending_per_user')).not.toMatch(/mobile|email/);
  });

  it('m2 / IAM-04: a join code collision gets the active-code message', () => {
    expect(uniqueViolationMessage('join_code_active_per_property')).toMatch(/join code/);
  });

  it('m2 / MEM-07: a pending family invitation collision gets its own message', () => {
    expect(uniqueViolationMessage('family_invitation_pending_target')).toMatch(/family invitation/);
  });

  it('m2 / MEM-01: member contact, number and user collisions keep their own messages', () => {
    expect(uniqueViolationMessage('member_mobile_per_property')).toMatch(/mobile or email/);
    expect(uniqueViolationMessage('member_email_per_property')).toMatch(/mobile or email/);
    expect(uniqueViolationMessage('member_no_per_property')).toMatch(/member number/);
    expect(uniqueViolationMessage('member_user_per_property')).toMatch(/already a member/);
  });

  it('m2 / ADR-0004: the code and constraint are read from a wrapped driver error (drizzle keeps them on the cause)', () => {
    const wrapped = Object.assign(new Error('Failed query: insert into "residency"."family_invitation"'), {
      cause: Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint: 'family_invitation_pending_target',
      }),
    });
    expect(pgErrorOf(wrapped)).toEqual({ code: '23505', constraint: 'family_invitation_pending_target' });
    expect(pgErrorOf(Object.assign(new Error('x'), { code: '23505', constraint: 'member_user_per_property' }))).toEqual(
      {
        code: '23505',
        constraint: 'member_user_per_property',
      },
    );
  });

  it('m2: an unknown constraint gets a generic conflict message that names no contact data', () => {
    const message = uniqueViolationMessage('some_other_key');
    expect(message).toMatch(/conflicts/);
    expect(message).not.toMatch(/mobile|email/);
    expect(uniqueViolationMessage(undefined)).toMatch(/conflicts/);
  });
});
