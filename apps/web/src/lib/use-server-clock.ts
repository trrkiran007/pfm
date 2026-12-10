'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { serverOffsetMs } from './bookings/paid';

/** The offset learnt once per page load (the server's own time, from the documented health answer, API-01). */
let learnt: Promise<number> | null = null;

function learnOffset(): Promise<number> {
  learnt ??= (async () => {
    try {
      const sent = performance.now();
      const sentAt = Date.now();
      const { data } = await api.GET('/api/v1/health', {});
      const receivedAt = sentAt + (performance.now() - sent);
      return data?.time ? serverOffsetMs(data.time, sentAt, receivedAt) : 0;
    } catch {
      learnt = null;
      return 0;
    }
  })();
  return learnt;
}

/**
 * I6 slice 10 fix (F4, F5; BKG-04, BKG-12, OQ-218): "now" on the server's clock, so a device clock that is ahead or behind
 * never shows a live hold as lapsed (or a lapsed one as live) and never decides when a deposit may be decided. Until the offset
 * is known the device clock is used; the server checks every action again.
 */
export function useServerNow(): () => number {
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    let live = true;
    void learnOffset().then((o) => live && setOffset(o));
    return () => {
      live = false;
    };
  }, []);
  return useCallback(() => Date.now() + offset, [offset]);
}
