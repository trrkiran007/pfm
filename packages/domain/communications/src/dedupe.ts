import type { ChannelKind } from './channels';
import type { RecipientKey } from './recipient';

/**
 * BR-COM-02: one message per (source event, recipient, channel). The database enforces it with a unique key on `message`; this
 * is the same key in memory, for the intake decision and for fakes.
 */
export interface MessageKeyParts {
  readonly sourceEventId: string;
  /** A person's key (`recipientKey`); an audience key is a type error (m12). */
  readonly recipientKey: RecipientKey;
  readonly channel: ChannelKind;
}

export const messageDedupeKey = (parts: MessageKeyParts): string =>
  [parts.sourceEventId, parts.recipientKey, parts.channel].join('|');
