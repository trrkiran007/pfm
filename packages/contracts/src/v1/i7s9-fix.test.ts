// I7 slice 9 fix pass (owner rulings R61, R63; arch M3, m3; CT D1, G1): the invitation delivery values and the retired
// UnitDetail.communications field, as the generated document shows them.
import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import { InvitationResponse, SharedInvitationResponse } from './auth';
import { InvitationsResponse } from './resources';
import { V1_ROUTES } from './routes';

type Prop = { description?: string; deprecated?: boolean; enum?: string[]; example?: unknown };
const doc = () =>
  generateOpenApiDocument('0.0.0-test') as unknown as {
    components: { schemas: Record<string, { properties: Record<string, Prop>; required?: string[] }> };
  };
const OP = (id: string) => V1_ROUTES.find((r) => r.operationId === id)!;

describe('R61 / OQ-461 invitation delivery: awaiting_in_person and shared_in_person (absent: sent)', () => {
  it('R61: Invitation.delivery documents both values with an example; version has a description and an example', () => {
    const props = doc().components.schemas.Invitation!.properties;
    expect(props.delivery?.enum).toEqual(['awaiting_in_person', 'shared_in_person']);
    expect(props.delivery?.description ?? '').toMatch(/shared_in_person/);
    expect(props.delivery?.example).toBeDefined();
    expect(props.version?.example).toBeDefined();
    expect(InvitationResponse.safeParse({ ...validInvitation(), delivery: 'shared_in_person' }).success).toBe(true);
  });

  it('R61 / G1: the listInvitations example shows an awaiting, a shared and a sent (no delivery) item, and parses', () => {
    const example = OP('listInvitations').examples?.response as { items: Array<Record<string, unknown>> } | undefined;
    expect(InvitationsResponse.safeParse(example).success).toBe(true);
    const deliveries = (example?.items ?? []).map((i) => i.delivery ?? null);
    expect(deliveries).toEqual(expect.arrayContaining(['awaiting_in_person', 'shared_in_person', null]));
  });

  it('R61: the share response records the share (delivery shared_in_person) and its example parses', () => {
    expect(doc().components.schemas.SharedInvitation!.properties.delivery?.enum).toEqual(['shared_in_person']);
    expect(SharedInvitationResponse.safeParse(OP('shareInvitation').examples?.response).success).toBe(true);
    expect((OP('shareInvitation').examples?.response as { delivery?: string }).delivery).toBe('shared_in_person');
  });
});

describe('R63 / OQ-462 UnitDetail.communications is retired', () => {
  it('R63: deprecated in the document, its description names the unit communication log (listPropertyMessages, unitId)', () => {
    // UnitDetail extends Unit: the generator emits allOf [Unit, own properties].
    const own = (
      doc().components.schemas.UnitDetail as unknown as {
        allOf: Array<{ properties?: Record<string, Prop>; required?: string[] }>;
      }
    ).allOf.find((x) => x.properties?.communications)!;
    const p = own.properties!.communications!;
    expect(p.deprecated).toBe(true);
    expect(p.description ?? '').toMatch(/\/properties\/\{propertyId\}\/messages\?unitId=/);
    // Still returned for one release (empty): the field stays required.
    expect(own.required).toContain('communications');
  });
});

function validInvitation() {
  return {
    id: '01936f00-0000-7000-8000-0000000000e1',
    targetKind: 'mobile',
    target: '+910000000001',
    role: 'ACCOUNTANT',
    propertyIds: ['01936f00-0000-7000-8000-0000000000e2'],
    status: 'pending',
    expiresAt: '2026-12-20T04:30:00.000Z',
    version: 1,
  };
}
