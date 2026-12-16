import { describe, expect, it } from 'vitest';
import { onUnreadChanged, unreadChanged } from './unread-signal';

describe('R64 m6 / COM-01 the unread signal the bell listens to', () => {
  it('COM-01: a mark read tells every listening bell to read the count again; an unsubscribed one hears nothing', () => {
    const heard: string[] = [];
    const offA = onUnreadChanged(() => heard.push('a'));
    const offB = onUnreadChanged(() => heard.push('b'));
    unreadChanged();
    offB();
    unreadChanged();
    offA();
    unreadChanged();
    expect(heard).toEqual(['a', 'b', 'a']);
  });
});
