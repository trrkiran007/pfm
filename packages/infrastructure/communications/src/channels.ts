import type {
  ChannelSendResult,
  EmailChannel,
  EmailMessage,
  WhatsAppChannel,
  WhatsAppConsentQuery,
  WhatsAppMessage,
  WhatsAppTemplateDirectory,
} from '@propsquare/application-communications';
import type { WhatsAppApprovalStatus } from '@propsquare/domain-communications';

type Failure = 'transient' | 'permanent';

/**
 * COM-01 / ADR-0018: the fake email channel of development and every automated test. It records each accepted message (the
 * test's view of "what would have been sent") and answers a provider id; a failure can be armed for the next send. Never bound
 * in a deployed environment.
 */
export class FakeEmailChannel implements EmailChannel {
  readonly sent: EmailMessage[] = [];
  private failure: Failure | null = null;
  private seq = 0;

  failNext(failure: Failure): void {
    this.failure = failure;
  }

  async send(message: EmailMessage): Promise<ChannelSendResult> {
    if (this.failure) {
      const failure = this.failure;
      this.failure = null;
      return { ok: false, failure, code: `fake_${failure}` };
    }
    this.sent.push(message);
    return { ok: true, providerMessageId: `fake-email-${++this.seq}` };
  }
}

/** COM-15: the fake WhatsApp channel (Touchbaze Engage in slice 3), same behaviour as the fake email channel. */
export class FakeWhatsAppChannel implements WhatsAppChannel {
  readonly sent: WhatsAppMessage[] = [];
  private failure: Failure | null = null;
  private seq = 0;

  failNext(failure: Failure): void {
    this.failure = failure;
  }

  async send(message: WhatsAppMessage): Promise<ChannelSendResult> {
    if (this.failure) {
      const failure = this.failure;
      this.failure = null;
      return { ok: false, failure, code: `fake_${failure}` };
    }
    this.sent.push(message);
    return { ok: true, providerMessageId: `fake-wa-${++this.seq}` };
  }
}

export interface DirectoryTemplate {
  readonly name: string;
  readonly language: string;
  readonly status: WhatsAppApprovalStatus;
}

/** COM-15: the fake provider template directory (the sync source); statuses are set by the test or the seed. */
export class FakeWhatsAppTemplateDirectory implements WhatsAppTemplateDirectory {
  private templates: DirectoryTemplate[];
  private down = false;

  constructor(templates: readonly DirectoryTemplate[] = []) {
    this.templates = [...templates];
  }

  set(templates: readonly DirectoryTemplate[]): void {
    this.templates = [...templates];
  }

  unavailable(down: boolean): void {
    this.down = down;
  }

  async list(): Promise<{ ok: true; templates: DirectoryTemplate[] } | { ok: false }> {
    return this.down ? { ok: false } : { ok: true, templates: this.templates.map((t) => ({ ...t })) };
  }
}

const notConfigured: ChannelSendResult = { ok: false, failure: 'not_configured', code: 'channel_not_configured' };

/** ADR-0018: bound where no provider adapter exists yet (the real adapters arrive in slice 3): fails closed, never sends. */
export class NotConfiguredEmailChannel implements EmailChannel {
  async send(_message: EmailMessage): Promise<ChannelSendResult> {
    return notConfigured;
  }
}

export class NotConfiguredWhatsAppChannel implements WhatsAppChannel {
  async send(_message: WhatsAppMessage): Promise<ChannelSendResult> {
    return notConfigured;
  }
}

export class NotConfiguredWhatsAppTemplateDirectory implements WhatsAppTemplateDirectory {
  async list(): Promise<{ ok: false }> {
    return { ok: false };
  }
}

/**
 * OQ-330 / OQ-355 (owner ruling R13): the WhatsApp consent record arrives in slice 2. Until then this named adapter answers that
 * nobody has consented, in every environment, so no WhatsApp message (a test send included) is ever sent. Slice 2 rebinds the
 * port to the consent store.
 */
export class NoRecordedConsent implements WhatsAppConsentQuery {
  async hasConsent(_tenantId: string, _userId: string): Promise<boolean> {
    return false;
  }

  async consentedUsers(): Promise<ReadonlySet<string>> {
    return new Set();
  }
}
