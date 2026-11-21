/** Port: the current instant. Domain code never reads the system clock (CLAUDE.md §4). */
export interface Clock {
  now(): Date;
}

/** Deterministic clock for tests and simulations (e.g. reminder schedules, BR-COM-03). */
export class FixedClock implements Clock {
  private current: Date;

  constructor(start: Date) {
    this.current = new Date(start.getTime());
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  set(instant: Date): void {
    this.current = new Date(instant.getTime());
  }

  advanceMs(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}
