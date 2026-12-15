// I7 slice 9 contract-tester proposal (OQ-396, IAM-03, CLAUDE.md section 16 "Endpoint documented in OpenAPI with examples").
// Documentation gap G1: fails on f89b7ba4. listInvitations gained `version` and `delivery` but carries no media-type example, and
// neither field has an OpenAPI description or example (the JSDoc comments in auth.ts do not reach the document). Fix: add
// `examples.response` to the listInvitations route (an email item without `delivery` and a mobile item with
// `delivery: 'awaiting_in_person'`, both with `version`) and `.openapi({ description, example })` on the two fields.
import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import { InvitationResponse } from './auth';
import { InvitationsResponse } from './resources';
import { V1_ROUTES } from './routes';

const OP = (id: string) => V1_ROUTES.find((r) => r.operationId === id)!;

describe('OQ-396 the invitation list documents version and delivery with examples', () => {
  it('OQ-396: listInvitations has a response example that parses and shows both fields', () => {
    const example = OP('listInvitations').examples?.response as { items?: Array<Record<string, unknown>> } | undefined;
    expect(InvitationsResponse.safeParse(example).success).toBe(true);
    const items = example?.items ?? [];
    expect(items.every((i) => typeof i.version === 'number')).toBe(true);
    expect(items.some((i) => i.targetKind === 'mobile' && i.delivery === 'awaiting_in_person')).toBe(true);
    expect(items.some((i) => i.targetKind === 'email' && !('delivery' in i))).toBe(true);
  });

  it('OQ-396: the Invitation schema describes version and delivery in the document', () => {
    expect(InvitationResponse.shape.version).toBeDefined();
    const doc = generateOpenApiDocument('0.0.0-test') as unknown as {
      components: { schemas: Record<string, { properties: Record<string, { description?: string }> }> };
    };
    const props = doc.components.schemas.Invitation!.properties;
    expect(props.version?.description ?? '').not.toBe('');
    expect(props.delivery?.description ?? '').not.toBe('');
  });
});
