import type { ChannelKind } from './channels';

/**
 * BR-COM-02: one message per (source event, recipient, channel). The database enforces it with a unique key on `message`; this
 * is the same key in memory, for the intake decision and for fakes.
 */
export interface MessageKeyParts {
  readonly sourceEventId: string;
  readonly recipientKey: string;
  readonly channel: ChannelKind;
}

export const messageDedupeKey = (parts: MessageKeyParts): string =>
  [parts.sourceEventId, parts.recipientKey, parts.channel].join('|');
