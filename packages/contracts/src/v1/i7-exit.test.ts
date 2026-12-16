// I7 exit fix pass (owner ruling R68; security review S-M1): the invitation issuance limits are tenant settings, and an issuance
// over them is 429 RATE_LIMITED on both issuing routes. Additive only (oasdiff against v0.1.0-i6.1).
import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import { PatchTenantBody, TenantSettingsSchema } from './resources';
import { V1_ROUTES } from './routes';

type Prop = { description?: string; minimum?: number; maximum?: number };
const doc = () =>
  generateOpenApiDocument('0.0.0-test') as unknown as {
    components: { schemas: Record<string, { properties: Record<string, Prop>; required?: string[] }> };
    paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
  };
const OP = (id: string) => V1_ROUTES.find((r) => r.operationId === id)!;

describe('R68 / S-M1 the invitation issuance limits', () => {
  it('R68: TenantSettings carries both hourly limits (documented, bounded); a PATCH may set either', () => {
    const props = doc().components.schemas.TenantSettings!.properties;
    expect(props.invitationIssuesPerUserPerHour).toMatchObject({ minimum: 1, maximum: 1000 });
    expect(props.invitationIssuesPerTenantPerHour).toMatchObject({ minimum: 1, maximum: 10000 });
    expect(props.invitationIssuesPerUserPerHour?.description ?? '').toMatch(/20/);
    expect(props.invitationIssuesPerTenantPerHour?.description ?? '').toMatch(/100/);
    expect(
      TenantSettingsSchema.safeParse({
        invitationExpiryDays: 7,
        mfaRequiredForStaff: false,
        invitationIssuesPerUserPerHour: 20,
        invitationIssuesPerTenantPerHour: 100,
      }).success,
    ).toBe(true);
    expect(PatchTenantBody.safeParse({ version: 1, settings: { invitationIssuesPerUserPerHour: 5 } }).success).toBe(
      true,
    );
    expect(PatchTenantBody.safeParse({ version: 1, settings: { invitationIssuesPerTenantPerHour: 0 } }).success).toBe(
      false,
    );
  });

  it('R68: the PATCH /tenant settings are documented as a partial (no setting is required in a PATCH)', () => {
    const patch = doc().components.schemas.TenantSettingsPatch!;
    expect(Object.keys(patch.properties)).toEqual(
      expect.arrayContaining(['invitationIssuesPerUserPerHour', 'invitationIssuesPerTenantPerHour']),
    );
    expect(patch.required ?? []).toEqual([]);
  });

  it('R68: createInvitation and shareInvitation answer 429 RATE_LIMITED over the limit', () => {
    const paths = doc().paths;
    expect(Object.keys(paths['/api/v1/tenant/invitations']!.post!.responses)).toContain('429');
    expect(Object.keys(paths['/api/v1/tenant/invitations/{invitationId}/share']!.post!.responses)).toContain('429');
    expect((OP('shareInvitation') as { codes?: Record<number, string[]> }).codes?.[429]).toEqual(['RATE_LIMITED']);
  });
});
