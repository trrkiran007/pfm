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
  EXTERNAL_CHANNELS,
  MESSAGE_STATUSES,
  OCCUPANCY_TYPES,
} from './communications';

/** The committed OpenAPI document (packages/contracts), the one contract the screens follow (API-01, API-03). */
const doc = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../packages/contracts/openapi/openapi.json'), 'utf8'),
) as {
  components: {
    schemas: Record<string, { enum?: string[]; oneOf?: Array<{ properties: { kind: { enum: string[] } } }> }>;
  };
  paths: Record<string, Record<string, { parameters?: Array<{ name: string; schema: { enum?: string[] } }> }>>;
};
const schemas = doc.components.schemas;
const sorted = (xs: readonly string[]) => [...xs].sort();

describe('R64 n2 the closed sets the communications screens offer are the contract’s', () => {
  it('API-03: every closed set equals its enum in the committed OpenAPI document (a new server value fails here, not on screen)', () => {
    const logChannels = doc.paths['/api/v1/properties/{propertyId}/messages']!.get!.parameters!.find(
      (p) => p.name === 'channel',
    )!.schema.enum!;
    const pairs: Array<[string, readonly string[], readonly string[]]> = [
      ['TemplateChannel', CHANNELS, schemas.TemplateChannel!.enum!],
      ['messages?channel', EXTERNAL_CHANNELS, logChannels],
      ['MessageStatus', MESSAGE_STATUSES, schemas.MessageStatus!.enum!],
      ['AnnouncementStatus', ANNOUNCEMENT_STATUSES, schemas.AnnouncementStatus!.enum!],
      ['WhatsAppApprovalStatus', APPROVAL_STATUSES, schemas.WhatsAppApprovalStatus!.enum!],
      ['NotificationCategory', CATEGORIES, schemas.NotificationCategory!.enum!],
      ['OccupancyType', OCCUPANCY_TYPES, schemas.OccupancyType!.enum!],
      [
        'AnnouncementAudience.kind',
        AUDIENCE_KINDS,
        schemas.AnnouncementAudience!.oneOf!.flatMap((o) => o.properties.kind.enum),
      ],
      [
        'Announcement.cancelReason',
        CANCEL_REASONS,
        (schemas.Announcement as unknown as { properties: { cancelReason: { enum: string[] } } }).properties
          .cancelReason.enum,
      ],
    ];
    for (const [name, ours, contract] of pairs) expect(sorted(ours), name).toEqual(sorted(contract));
  });
});
