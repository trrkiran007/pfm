import { describe, expect, it } from 'vitest';
import { formatRange } from './format';

describe('BR-BKG-07 periods are shown in the property timezone', () => {
  it('BR-BKG-07: Given a UTC period, When shown for Asia/Kolkata, Then it reads in local time on one day', () => {
    const shown = formatRange('2030-01-06T02:30:00.000Z', '2030-01-06T05:30:00.000Z', 'Asia/Kolkata');
    expect(shown).toBe('6 Jan 2030, 08:00–11:00');
  });

  it('BR-BKG-07: Given a period crossing local midnight, When shown, Then both local days appear', () => {
    const shown = formatRange('2030-01-06T17:30:00.000Z', '2030-01-06T20:30:00.000Z', 'Asia/Kolkata');
    expect(shown).toBe('6 Jan 2030, 23:00 – 7 Jan 2030, 02:00');
  });
});
