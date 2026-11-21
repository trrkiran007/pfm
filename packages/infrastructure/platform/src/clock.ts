import type { Clock } from '@propsquare/shared-kernel';

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}
