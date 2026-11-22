import { describe, expect, it } from 'vitest';
import {
  approveJoinRequest,
  createJoinCode,
  createJoinRequest,
  disableJoinCode,
  isValidJoinCode,
  rejectJoinRequest,
  rotateJoinCode,
  generateJoinCode,
  type JoinRequest,
} from './join';

const id = (n: number) => `0193a1c2-7b4e-7000-8000-${n.toString(16).padStart(12, '0')}`;
const scope = { id: id(1), tenantId: id(2), propertyId: id(3) };

describe('IAM-04 join code format', () => {
  it('IAM-04: a join code is at least 10 URL-safe characters', () => {
    expect(isValidJoinCode('ABCDEFGH23')).toBe(true);
    expect(isValidJoinCode('ABC123')).toBe(false);
    expect(isValidJoinCode('ABCDEFGH2!')).toBe(false);
    expect(isValidJoinCode('abcdefgh23')).toBe(true);
  });

  it('IAM-04: generated codes use the unambiguous alphabet and are valid', () => {
    const bytes = new Uint8Array(64).map((_, i) => (i * 37 + 11) % 256);
    const r = generateJoinCode(bytes, 12);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toHaveLength(12);
      expect(r.value).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{12}$/);
      expect(isValidJoinCode(r.value)).toBe(true);
    }
  });

  it('IAM-04: rejection sampling skips bytes that would bias the alphabet', () => {
    const r = generateJoinCode(new Uint8Array(40).fill(255), 10);
    expect(r.ok).toBe(false);
  });

  it('IAM-04: a length outside 10..32 is refused', () => {
    expect(generateJoinCode(new Uint8Array(64), 9).ok).toBe(false);
    expect(generateJoinCode(new Uint8Array(64), 33).ok).toBe(false);
  });

  it('IAM-04: staff can rotate and disable a join code; a disabled code is not usable', () => {
    const c = createJoinCode(scope, 'ABCDEFGH23', id(9));
    expect(c.ok && c.value.status).toBe('active');
    const d = c.ok ? disableJoinCode(c.value) : c;
    expect(d.ok && d.value.status).toBe('disabled');
    const rot = c.ok ? rotateJoinCode(c.value, 'JKMNPQRSTU2') : c;
    expect(rot.ok && rot.value.code).toBe('JKMNPQRSTU2');
    expect(rot.ok && rot.value.status).toBe('active');
  });
});

describe('IAM-04 join requests', () => {
  const input = {
    userId: id(5),
    joinCodeId: id(9),
    unitCode: 'A-101',
    name: 'Asha Rao',
    mobile: '+919812345678',
    email: null,
  };

  it('IAM-04: a request needs a claimed unit code and a name', () => {
    expect(createJoinRequest({ ...scope, id: id(20) }, { ...input, unitCode: '  ' }).ok).toBe(false);
    expect(createJoinRequest({ ...scope, id: id(20) }, { ...input, name: '' }).ok).toBe(false);
  });

  it('IAM-04: a request may name no unit; a unit that is given must not be blank', () => {
    const none = createJoinRequest({ ...scope, id: id(20) }, { ...input, unitCode: null });
    expect(none.ok && none.value.unitCode).toBe(null);
    const omitted = createJoinRequest({ ...scope, id: id(20) }, { ...input, unitCode: undefined });
    expect(omitted.ok && omitted.value.unitCode).toBe(null);
    expect(createJoinRequest({ ...scope, id: id(20) }, { ...input, unitCode: ' A-101 ' })).toMatchObject({
      ok: true,
      value: { unitCode: 'A-101' },
    });
  });

  it('IAM-04: a new request is pending and must have a contact channel', () => {
    const r = createJoinRequest({ ...scope, id: id(20) }, input);
    expect(r.ok && r.value.status).toBe('pending');
    expect(createJoinRequest({ ...scope, id: id(20) }, { ...input, mobile: null, email: null }).ok).toBe(false);
  });

  it('IAM-04: approve and reject are only legal from pending', () => {
    const req = createJoinRequest({ ...scope, id: id(20) }, input);
    if (!req.ok) throw new Error('setup');
    const approved = approveJoinRequest(req.value);
    expect(approved.ok && approved.value.status).toBe('approved');
    const rejected = rejectJoinRequest(req.value, 'Unit not found');
    expect(rejected.ok && rejected.value.status).toBe('rejected');
    const again = approveJoinRequest(approved.ok ? (approved.value as JoinRequest) : req.value);
    expect(again.ok).toBe(false);
  });
});
