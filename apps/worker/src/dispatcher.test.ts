import type { EventEnvelope } from '@propsquare/contracts';
import { describe, expect, it, vi } from 'vitest';
import { loadEnv } from '@propsquare/platform';
import { assertOutboxCoverage, contextSchemaOf, EventDispatcher, type EventHandler } from './dispatcher';

const event = (type: string): EventEnvelope => ({
  id: '0193a1c2-7b4e-7c1d-9f00-1a2b3c4d5e6f',
  type,
  occurredAt: '2026-04-01T00:00:00.000Z',
  tenantId: '0193a1c2-7b4e-7c1d-9f00-1a2b3c4d5e60',
  propertyId: null,
  aggregateId: '0193a1c2-7b4e-7c1d-9f00-1a2b3c4d5e61',
  payload: {},
  traceparent: null,
});

const handler = (consumer: string, eventType: string, impl?: () => Promise<void>): EventHandler => ({
  consumer,
  eventType,
  handle: vi.fn(impl ?? (async () => undefined)),
});

describe('ADR-0006 event dispatcher', () => {
  it('ADR-0006: routes an event to every handler of its type, in registration order', async () => {
    const order: string[] = [];
    const a = handler('a.one', 'x.y.z.v1', async () => void order.push('a'));
    const b = handler('b.two', 'x.y.z.v1', async () => void order.push('b'));
    const other = handler('c.three', 'x.y.other.v1');
    const d = new EventDispatcher().register(a).register(b).register(other);
    const out = await d.dispatch(event('x.y.z.v1'));
    expect(out).toEqual({ handled: ['a.one', 'b.two'], unrouted: false });
    expect(order).toEqual(['a', 'b']);
    expect(other.handle).not.toHaveBeenCalled();
    expect(d.eventTypes).toEqual(['x.y.z.v1', 'x.y.other.v1']);
  });

  it('ADR-0006: rejects a duplicate consumer name for the same event type', () => {
    const d = new EventDispatcher().register(handler('a.one', 'x.y.z.v1'));
    expect(() => d.register(handler('a.one', 'x.y.z.v1'))).toThrow(/duplicate consumer a.one/);
  });

  it('ADR-0006: the same consumer name may serve a different event type', () => {
    expect(() =>
      new EventDispatcher().register(handler('a.one', 'x.y.z.v1')).register(handler('a.one', 'x.y.w.v1')),
    ).not.toThrow();
  });

  it('ADR-0006: an event with no handlers is reported unrouted, not an error', async () => {
    const out = await new EventDispatcher().dispatch(event('x.y.z.v1'));
    expect(out).toEqual({ handled: [], unrouted: true });
  });

  it('ADR-0006: the first handler failure rejects and later handlers do not run', async () => {
    const a = handler('a.one', 'x.y.z.v1', async () => {
      throw new Error('boom');
    });
    const b = handler('b.two', 'x.y.z.v1');
    const d = new EventDispatcher().register(a).register(b);
    await expect(d.dispatch(event('x.y.z.v1'))).rejects.toThrow('boom');
    expect(b.handle).not.toHaveBeenCalled();
  });
});

describe('m6 / ADR-0006 outbox coverage at worker startup', () => {
  it('m6 / ADR-0006: a consumer whose source schema is not drained by OUTBOX_SCHEMAS stops the worker from starting', () => {
    const d = new EventDispatcher().register(
      handler('residency.invitation-accepted-linker', 'identity.invitation.accepted.v1'),
    );
    expect(d.sourceSchemas).toEqual(['identity']);
    expect(() => assertOutboxCoverage(d.sourceSchemas, ['residency'])).toThrow(/identity/);
    expect(() => assertOutboxCoverage(d.sourceSchemas, ['tenancy', 'identity'])).not.toThrow();
  });

  it('m6 / ADR-0006: hyphenated context names map to their schema (property-registry → property_registry)', () => {
    expect(contextSchemaOf('property-registry.unit.created.v1')).toBe('property_registry');
    expect(() => assertOutboxCoverage(['property_registry'], ['property_registry'])).not.toThrow();
  });

  it('m6 / ADR-0006: the default OUTBOX_SCHEMAS lists every context that publishes events', () => {
    const env = loadEnv({ NODE_ENV: 'test', DATABASE_URL: 'postgres://a/b', REDIS_URL: 'redis://localhost:6379' });
    // I4 slice 1 adds receivables: it publishes collecting-entity.changed.v1 (RWA-01).
    // A15 (I7 slice 3, brief item 6, ADR-0018): communications publishes message.queued.v1 and the plan-limit alert.
    expect(env.OUTBOX_SCHEMAS).toEqual([
      'tenancy',
      'identity',
      'property_registry',
      'residency',
      'bookings',
      'receivables',
      'communications',
    ]);
  });
});
