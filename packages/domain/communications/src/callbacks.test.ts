import { describe, expect, it } from 'vitest';
import {
  CallbackStatuses,
  DEFAULT_BACKFILL_WAIT_ALERT_MINUTES,
  DEFAULT_UNMATCHED_GRACE_MINUTES,
  MessageStatuses,
  backfillWaitExceeded,
  callbackChannelOf,
  callbackEventKey,
  callbackProviderOfChannel,
  decideCallback,
  isCallbackProvider,
  isOpsMinutes,
  messageMachine,
  orderPendingCallbacks,
  sesStatusOf,
  touchbazeStatusOf,
  unmatchedCutoff,
  touchbazeErrorCode,
  callbackPurgeCutoffs,
  isUntrackedReference,
  untrackedReference,
  UNMATCHED_RETENTION_DAYS,
  MATCHED_RETENTION_DAYS,
  TOUCHBAZE_MAX_EVENTS,
  type CallbackStatus,
  type MessageStatus,
} from './index';

/**
 * I7 slice 4 (COM-07, COM-15, ADR-0018 "Webhooks", OQ-333): the pure rules of provider status callbacks. The status moves only
 * forward by rank (`queued < sent < delivered < read`; `failed` only from `queued` or `sent`); a late or repeated callback changes
 * nothing; a callback that arrives while the message is still `queued` waits for transaction 2 of dispatch; a callback that skips a
 * step is applied as the legal moves of the message machine, never as an illegal transition.
 */

describe('ADR-0018 / OQ-333 providers and channels', () => {
  it('COM-15 / COM-01: touchbaze reports on WhatsApp and ses on email; nothing else is a callback provider', () => {
    expect(isCallbackProvider('touchbaze')).toBe(true);
    expect(isCallbackProvider('ses')).toBe(true);
    for (const v of ['smtp', 'TOUCHBAZE', '', 'meta', null, 1]) expect(isCallbackProvider(v)).toBe(false);
    expect(callbackChannelOf('touchbaze')).toBe('whatsapp');
    expect(callbackChannelOf('ses')).toBe('email');
  });

  it('ADR-0018: the provider whose callbacks a channel receives (SMTP reports sent only, so email callbacks are SES)', () => {
    expect(callbackProviderOfChannel('email')).toBe('ses');
    expect(callbackProviderOfChannel('whatsapp')).toBe('touchbaze');
    expect(callbackProviderOfChannel('sms')).toBeNull();
    expect(callbackProviderOfChannel('push')).toBeNull();
  });
});

describe('COM-07 / OQ-367 Touchbaze status normalisation (provisional shape)', () => {
  const cases: ReadonlyArray<readonly [string, CallbackStatus]> = [
    ['sent', 'sent'],
    ['accepted', 'sent'],
    ['submitted', 'sent'],
    ['delivered', 'delivered'],
    ['read', 'read'],
    ['seen', 'read'],
    ['failed', 'failed'],
    ['undelivered', 'failed'],
    ['rejected', 'failed'],
    ['expired', 'failed'],
    ['DELIVERED', 'delivered'],
    ['queued', 'other'],
    ['something-new', 'other'],
  ];
  for (const [raw, status] of cases)
    it(`COM-15: "${raw}" is ${status}`, () => {
      expect(touchbazeStatusOf(raw)).toBe(status);
    });
});

describe('COM-07 SES event normalisation (SES events through SNS)', () => {
  it('COM-07: Send, Delivery, Open and Click', () => {
    expect(sesStatusOf('Send', null)).toEqual({ status: 'sent', errorCode: null });
    expect(sesStatusOf('Delivery', null)).toEqual({ status: 'delivered', errorCode: null });
    expect(sesStatusOf('Open', null)).toEqual({ status: 'read', errorCode: null });
    expect(sesStatusOf('Click', null)).toEqual({ status: 'read', errorCode: null });
  });

  it('BR-COM-04 / COM-07: a permanent bounce fails the message with its reason; a transient one changes nothing', () => {
    expect(sesStatusOf('Bounce', 'Permanent')).toEqual({ status: 'failed', errorCode: 'ses_bounce_permanent' });
    expect(sesStatusOf('Bounce', 'Transient')).toEqual({ status: 'other', errorCode: 'ses_bounce_transient' });
    expect(sesStatusOf('Bounce', 'Undetermined')).toEqual({ status: 'other', errorCode: 'ses_bounce_undetermined' });
    expect(sesStatusOf('Bounce', null)).toEqual({ status: 'other', errorCode: 'ses_bounce_undetermined' });
  });

  it('COM-07: a complaint is recorded with its code and moves no status; a rejection or rendering failure fails', () => {
    expect(sesStatusOf('Complaint', null)).toEqual({ status: 'complaint', errorCode: 'ses_complaint' });
    expect(sesStatusOf('Reject', null)).toEqual({ status: 'failed', errorCode: 'ses_reject' });
    expect(sesStatusOf('Rendering Failure', null)).toEqual({ status: 'failed', errorCode: 'ses_rendering_failure' });
    expect(sesStatusOf('DeliveryDelay', null)).toEqual({ status: 'other', errorCode: 'ses_delivery_delay' });
    expect(sesStatusOf('Subscription', null)).toEqual({ status: 'other', errorCode: null });
    expect(sesStatusOf('NotAThing', null)).toEqual({ status: 'other', errorCode: null });
  });
});

describe('BR-COM-02 / ADR-0018 the idempotency key of a callback', () => {
  const hash = 'a'.repeat(64);
  it('BR-COM-02: the provider event id when the provider names one, else the hash of the body', () => {
    expect(callbackEventKey('ses', 'f3b1c2d4-0000-0000-0000-000000000001', hash)).toBe(
      'id:f3b1c2d4-0000-0000-0000-000000000001',
    );
    expect(callbackEventKey('touchbaze', null, hash)).toBe(`sha256:${hash}`);
    expect(callbackEventKey('touchbaze', '', hash)).toBe(`sha256:${hash}`);
  });

  it('BR-COM-02: an event id outside the safe shape (spaces, too long) falls back to the hash', () => {
    expect(callbackEventKey('touchbaze', 'has space', hash)).toBe(`sha256:${hash}`);
    expect(callbackEventKey('touchbaze', 'x'.repeat(201), hash)).toBe(`sha256:${hash}`);
  });
});

describe('ADR-0018 / COM-07 forward-only status by rank', () => {
  const reported = ['sent', 'delivered', 'read', 'failed'] as const;

  it('ADR-0018: anything reported while the message is still queued waits for transaction 2 (never queued -> delivered)', () => {
    for (const r of reported) expect(decideCallback('queued', r)).toEqual({ kind: 'wait' });
  });

  it('ADR-0018: sent -> delivered, delivered -> read and sent -> failed are applied as one move each', () => {
    expect(decideCallback('sent', 'delivered')).toEqual({ kind: 'apply', moves: [{ from: 'sent', to: 'delivered' }] });
    expect(decideCallback('delivered', 'read')).toEqual({ kind: 'apply', moves: [{ from: 'delivered', to: 'read' }] });
    expect(decideCallback('sent', 'failed')).toEqual({ kind: 'apply', moves: [{ from: 'sent', to: 'failed' }] });
  });

  it('ADR-0018: a read while sent skips a step: applied as sent -> delivered then delivered -> read (two legal moves)', () => {
    const d = decideCallback('sent', 'read');
    expect(d).toEqual({
      kind: 'apply',
      moves: [
        { from: 'sent', to: 'delivered' },
        { from: 'delivered', to: 'read' },
      ],
    });
    if (d.kind === 'apply') for (const m of d.moves) expect(messageMachine.transition(m.from, m.to).ok).toBe(true);
  });

  it('ADR-0018: a late or repeated callback (not above the current rank) changes nothing', () => {
    expect(decideCallback('sent', 'sent')).toEqual({ kind: 'unchanged', reason: 'late' });
    expect(decideCallback('delivered', 'sent')).toEqual({ kind: 'unchanged', reason: 'late' });
    expect(decideCallback('delivered', 'delivered')).toEqual({ kind: 'unchanged', reason: 'late' });
    expect(decideCallback('read', 'delivered')).toEqual({ kind: 'unchanged', reason: 'late' });
    expect(decideCallback('read', 'read')).toEqual({ kind: 'unchanged', reason: 'late' });
  });

  it('ADR-0018: failed is reachable only from queued (by waiting) or sent; after delivered or read it is late', () => {
    expect(decideCallback('delivered', 'failed')).toEqual({ kind: 'unchanged', reason: 'late' });
    expect(decideCallback('read', 'failed')).toEqual({ kind: 'unchanged', reason: 'late' });
  });

  it('OQ-335: a failed or cancelled message is final: no callback moves it', () => {
    for (const current of ['failed', 'cancelled'] as const)
      for (const r of reported) expect(decideCallback(current, r)).toEqual({ kind: 'unchanged', reason: 'terminal' });
  });

  it('COM-07: a complaint or another provider event records the callback and moves no status, whatever the state', () => {
    for (const current of MessageStatuses)
      for (const r of ['complaint', 'other'] as const)
        expect(decideCallback(current, r)).toEqual({ kind: 'unchanged', reason: 'not_a_status' });
  });

  it('ADR-0018: every move ever returned is a legal move of the message machine (exhaustive)', () => {
    for (const current of MessageStatuses)
      for (const r of CallbackStatuses) {
        const d = decideCallback(current, r);
        if (d.kind !== 'apply') continue;
        let at: MessageStatus = current;
        for (const m of d.moves) {
          expect(m.from).toBe(at);
          expect(messageMachine.transition(m.from, m.to).ok).toBe(true);
          at = m.to;
        }
      }
  });
});

describe('ADR-0018 the order in which waiting callbacks are applied after sent', () => {
  it('ADR-0018: by rank (sent, failed, delivered, read), then by the provider instant, then by id; others last', () => {
    const t = (iso: string) => new Date(iso);
    const list = [
      { id: 'c5', status: 'read' as const, providerAt: t('2026-12-12T10:00:03Z') },
      { id: 'c4', status: 'complaint' as const, providerAt: t('2026-12-12T10:00:00Z') },
      { id: 'c3', status: 'delivered' as const, providerAt: t('2026-12-12T10:00:02Z') },
      { id: 'c2', status: 'delivered' as const, providerAt: t('2026-12-12T10:00:01Z') },
      { id: 'c1', status: 'sent' as const, providerAt: null },
      { id: 'c0', status: 'failed' as const, providerAt: null },
    ];
    expect(orderPendingCallbacks(list).map((c) => c.id)).toEqual(['c1', 'c0', 'c2', 'c3', 'c5', 'c4']);
    // The input is not mutated.
    expect(list.map((c) => c.id)).toEqual(['c5', 'c4', 'c3', 'c2', 'c1', 'c0']);
  });

  it('ADR-0018: a waiting delivered and read applied in that order end at read with one move per step', () => {
    let at: MessageStatus = 'sent';
    const moves: string[] = [];
    for (const c of orderPendingCallbacks([
      { id: 'r', status: 'read' as const, providerAt: null },
      { id: 'd', status: 'delivered' as const, providerAt: null },
      { id: 'd2', status: 'delivered' as const, providerAt: null },
    ])) {
      const d = decideCallback(at, c.status);
      if (d.kind === 'apply')
        for (const m of d.moves) {
          moves.push(`${m.from}->${m.to}`);
          at = m.to;
        }
    }
    expect(at).toBe('read');
    expect(moves).toEqual(['sent->delivered', 'delivered->read']);
  });
});

describe('ADR-0018 / OQ-371 operational thresholds (stored settings with these defaults)', () => {
  it('ADR-0018: an unmatched callback is alerted after a grace period of 15 minutes by default', () => {
    expect(DEFAULT_UNMATCHED_GRACE_MINUTES).toBe(15);
    const now = new Date('2026-12-12T10:15:00.000Z');
    expect(unmatchedCutoff(now, 15).toISOString()).toBe('2026-12-12T10:00:00.000Z');
    expect(unmatchedCutoff(now, 1).toISOString()).toBe('2026-12-12T10:14:00.000Z');
  });

  it('OQ-371 (R26): notices waiting on the preference backfill alert past 30 minutes by default (strictly more)', () => {
    expect(DEFAULT_BACKFILL_WAIT_ALERT_MINUTES).toBe(30);
    const occurredAt = new Date('2026-12-12T10:00:00.000Z');
    expect(backfillWaitExceeded(occurredAt, new Date('2026-12-12T10:30:00.000Z'), 30)).toBe(false);
    expect(backfillWaitExceeded(occurredAt, new Date('2026-12-12T10:30:00.001Z'), 30)).toBe(true);
    expect(backfillWaitExceeded(occurredAt, new Date('2026-12-12T10:05:00.000Z'), 5)).toBe(false);
    expect(backfillWaitExceeded(occurredAt, new Date('2026-12-12T10:05:01.000Z'), 5)).toBe(true);
  });

  it('CLAUDE.md 1.12: a stored threshold is a whole number of minutes from 1 to 1440', () => {
    for (const ok of [1, 15, 30, 1440]) expect(isOpsMinutes(ok)).toBe(true);
    for (const bad of [0, -1, 1441, 1.5, Number.NaN, '15', null]) expect(isOpsMinutes(bad)).toBe(false);
  });
});

describe('ADR-0018 waiting-callback order (contract-tester additions, slice 4)', () => {
  it('ADR-0018: within one rank a callback without a provider instant is applied after those with one (unknown last)', () => {
    const list = [
      { id: 'a', status: 'delivered' as const, providerAt: null },
      { id: 'b', status: 'delivered' as const, providerAt: new Date('2026-12-12T10:00:00Z') },
    ];
    expect(orderPendingCallbacks(list).map((c) => c.id)).toEqual(['b', 'a']);
  });
});

describe('R28 M3 one event key per item of a batch without provider ids', () => {
  it('BR-COM-02: an item of a batch without an id is keyed by the body hash and its index; a single item keeps the body hash', () => {
    const h = 'a'.repeat(64);
    expect(callbackEventKey('touchbaze', null, h, 0)).toBe(`sha256:${h}:0`);
    expect(callbackEventKey('touchbaze', null, h, 1)).toBe(`sha256:${h}:1`);
    expect(callbackEventKey('touchbaze', null, h)).toBe(`sha256:${h}`);
    // A provider event id still wins (the provider's own dedupe key).
    expect(callbackEventKey('touchbaze', 'evt-1', h, 3)).toBe('id:evt-1');
    expect(TOUCHBAZE_MAX_EVENTS).toBe(100);
  });
});

describe('R28 M2 / CLAUDE.md 10 a Touchbaze failure code never carries free text', () => {
  it('COM-15: a short code token is kept (prefixed); anything else, or a run of 4 or more digits, is touchbaze_failed', () => {
    expect(touchbazeErrorCode('INVALID_TEMPLATE')).toBe('touchbaze_invalid_template');
    expect(touchbazeErrorCode('rate.limit-1')).toBe('touchbaze_rate.limit-1');
    expect(touchbazeErrorCode('131026')).toBe('touchbaze_failed');
    expect(touchbazeErrorCode('err_9800000001')).toBe('touchbaze_failed');
    expect(touchbazeErrorCode('Recipient +919800000001 is not a WhatsApp user')).toBe('touchbaze_failed');
    expect(touchbazeErrorCode('a'.repeat(41))).toBe('touchbaze_failed');
    expect(touchbazeErrorCode('')).toBe('touchbaze_failed');
    expect(touchbazeErrorCode(null)).toBe('touchbaze_failed');
    expect(touchbazeErrorCode(42)).toBe('touchbaze_failed');
  });
});

describe('R28 M5 untracked sends are marked', () => {
  it('ADR-0018: an untracked reference carries the prefix and is recognised; our message ids are not untracked', () => {
    const ref = untrackedReference('0193a1c2-7b4e-7c1d-9f00-000000000001');
    expect(ref).toBe('untracked-0193a1c2-7b4e-7c1d-9f00-000000000001');
    expect(isUntrackedReference(ref)).toBe(true);
    expect(isUntrackedReference('0193a1c2-7b4e-7c1d-9f00-000000000001')).toBe(false);
    expect(isUntrackedReference(null)).toBe(false);
  });
});

describe('R30 / OQ-381 callback retention', () => {
  it('OQ-381: unmatched callbacks are purged 30 days after their alert, matched ones 90 days after processing', () => {
    const now = new Date('2026-12-13T00:00:00Z');
    expect([UNMATCHED_RETENTION_DAYS, MATCHED_RETENTION_DAYS]).toEqual([30, 90]);
    expect(callbackPurgeCutoffs(now)).toEqual({
      unmatchedAlertedBefore: new Date('2026-11-13T00:00:00Z'),
      matchedBefore: new Date('2026-09-14T00:00:00Z'),
    });
  });
});
