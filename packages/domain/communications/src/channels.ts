/**
 * COM-01 (ADR-0018): the channel kinds. In-app, email and WhatsApp are built in MVP; SMS and push are R1 (COM-10, COM-11) and
 * exist here as shape only, so stored rows and events never need a breaking change to carry them.
 */
export const MvpChannels = ['in_app', 'email', 'whatsapp'] as const;

export const ChannelKinds = [...MvpChannels, 'sms', 'push'] as const;
export type ChannelKind = (typeof ChannelKinds)[number];

export const isChannelKind = (value: unknown): value is ChannelKind =>
  typeof value === 'string' && (ChannelKinds as readonly string[]).includes(value);

/** In-app is internal to Communications; every other channel is sent through a provider port. */
export const isExternalChannel = (channel: ChannelKind): boolean => channel !== 'in_app';
