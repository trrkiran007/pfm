import type { IdGenerator, Uuid } from '@propsquare/shared-kernel';
import { v7 as uuidv7 } from 'uuid';

/** UUID v7 (time-ordered) ids generated in the application (ADR-0004). */
export class UuidV7Generator implements IdGenerator {
  next(): Uuid {
    return uuidv7() as Uuid;
  }
}
