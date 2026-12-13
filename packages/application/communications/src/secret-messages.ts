import {
  SECRET_TEMPLATE_KEYS,
  catalogueEntry,
  leaseUntil,
  maskEmail,
  renderTemplate,
  secretMessageValues,
  secretTemplate,
  sendDeadline,
  untrackedReference,
} from '@propsquare/domain-communications';
import type { Clock, IdGenerator } from '@propsquare/shared-kernel';
import type { EmailChannel } from './ports';
import type { SecretMessageCommand, SecretMessageOutcome, SecretMessagePurpose, SecretMessageRequest } from './public';
import type { CommunicationsMonitor } from './settings-ports';

/** NFR-13: the counter of secret sends (purpose, channel, status and scope only; never an address, a secret or a tenant name). */
export const SECRET_MESSAGE_METRIC = 'secret_message';

/**
 * ADR-0005 A1: the command failed on its own. The caller keeps its challenge or invitation and may retry or resend. The message
 * and the code never carry the secret or the address.
 */
export class SecretMessageFailed extends Error {
  constructor(readonly code: string) {
    super(`secret message failed: ${code}`);
    this.name = 'SecretMessageFailed';
  }
}

/** One stored secret message (`communications.secret_message`): no secret, no address; the destination as a keyed HMAC only. */
export interface SecretMessageRow {
  readonly id: string;
  readonly propertyId: string | null;
  readonly sourceId: string;
  readonly purpose: SecretMessagePurpose;
  readonly channel: 'email';
  readonly destinationHmac: string;
  readonly maskedDestination: string;
  readonly templateKey: string;
  readonly templateVersion: number;
  readonly status: 'sending' | 'sent' | 'failed';
  readonly attempts: number;
  readonly claimedUntil: Date | null;
  readonly providerMessageId?: string | null;
  readonly failureCode: string | null;
}

export type NewSecretMessage = Pick<
  SecretMessageRow,
  | 'id'
  | 'propertyId'
  | 'sourceId'
  | 'purpose'
  | 'channel'
  | 'destinationHmac'
  | 'maskedDestination'
  | 'templateKey'
  | 'templateVersion'
>;

/**
 * OQ-343: `claimed` the caller may send now (a first issuance, or a retry of one that failed or whose lease expired); `sent` it
 * was sent already (a duplicate); `busy` another call is sending it now.
 */
export type SecretMessageClaim = { readonly kind: 'claimed' | 'sent' | 'busy'; readonly id: string };

export interface SecretMessageRepository {
  /** Inserts the row, or claims the existing one of (tenant, source, HMAC, channel) when it failed or its lease expired. */
  claim(row: NewSecretMessage, now: Date, claimedUntil: Date): Promise<SecretMessageClaim>;
  markSent(id: string, providerMessageId: string | null, at: Date): Promise<void>;
  markFailed(id: string, code: string, at: Date): Promise<void>;
  /** R32 m8 / ADM-08: clears the HMAC and masked address of the tenant's rows of this destination; the count cleared. */
  eraseDestination(destinationHmac: string): Promise<number>;
}

export interface SecretMessageTx {
  readonly secretMessages: SecretMessageRepository;
}

export interface SecretMessageUnitOfWork {
  run<T>(
    scope: { readonly tenantId: string; readonly propertyId: string | null; readonly userId: null },
    fn: (tx: SecretMessageTx) => Promise<T>,
  ): Promise<T>;
}

/** The keyed HMAC of a destination (the key is configuration, never stored with the rows). Hex. */
export interface DestinationHasher {
  hmac(value: string): string;
}

export interface SecretMessageDeps {
  readonly uow: SecretMessageUnitOfWork;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly email: EmailChannel;
  readonly hasher: DestinationHasher;
  readonly monitor: CommunicationsMonitor;
  /** The web origin of the invitation link. */
  readonly webBaseUrl: string;
  /** Tenancy's published read of the tenant's name (an invitation names it); never identity (one hop, ADR-0005 A1). */
  readonly tenantNames: { tenantName(tenantId: string): Promise<string | null> };
}

const ROLE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/**
 * I7 slice 5 (OQ-331, OQ-343, ADR-0005 addendum A, ADR-0018 "Secrets"): the one synchronous command into Communications.
 *
 * A tenant's message is claimed in Communications' own transaction (idempotent on source, destination HMAC and channel; the row
 * keeps the HMAC and a masked address, never the address or the secret), rendered from the domain's secret constant in memory,
 * sent with no transaction open as an untracked send (R28 M5: its callbacks are skipped), and recorded `sent` or `failed`. A
 * tenantless request (a sign-in OTP) leaves no row: it is sent and counted only. A failure throws SecretMessageFailed (code only).
 * Only email in I7: SMS waits for LG-03, WhatsApp for Q-08.
 */
export class SecretMessageService implements SecretMessageCommand {
  constructor(private readonly d: SecretMessageDeps) {}

  async send(request: SecretMessageRequest): Promise<SecretMessageOutcome> {
    const scopeTag = request.tenantId ? 'tenant' : 'tenantless';
    const count = (status: string) =>
      this.d.monitor.count(SECRET_MESSAGE_METRIC, {
        purpose: request.purpose,
        channel: request.channel,
        status,
        scope: scopeTag,
      });
    if (request.channel !== 'email') {
      count('refused');
      throw new SecretMessageFailed('channel_not_supported');
    }
    if (!ISO_RE.test(request.expiresAt) || request.to.trim().length === 0) {
      count('refused');
      throw new SecretMessageFailed('invalid_request');
    }
    const templateKey = SECRET_TEMPLATE_KEYS[request.purpose];
    const template = secretTemplate(templateKey, 'email');
    const entry = catalogueEntry(templateKey);
    if (!template || !entry) throw new SecretMessageFailed('template_missing');

    const now = this.d.clock.now();
    const tenantId = request.tenantId;
    let messageId: string | null = null;
    if (tenantId) {
      const claim = await this.d.uow.run({ tenantId, propertyId: request.propertyId, userId: null }, (tx) =>
        tx.secretMessages.claim(
          {
            id: this.d.ids.next(),
            propertyId: request.propertyId,
            sourceId: request.sourceId,
            purpose: request.purpose,
            channel: 'email',
            destinationHmac: this.d.hasher.hmac(`email:${request.to.trim().toLowerCase()}`),
            maskedDestination: maskEmail(request.to.trim()),
            templateKey,
            templateVersion: template.version,
          },
          now,
          leaseUntil(now),
        ),
      );
      // OQ-391 (R32 M1): only a sent row is a duplicate. A busy claim (another attempt holds the lease, or one died inside it) is
      // a retryable failure: the caller keeps its issuance and retries after the lease, never treating it as delivered.
      if (claim.kind === 'sent') {
        count('duplicate');
        return { status: 'duplicate', messageId: claim.id };
      }
      if (claim.kind === 'busy') {
        count('busy');
        throw new SecretMessageFailed('in_progress');
      }
      messageId = claim.id;
    }

    const role = request.role && ROLE_RE.test(request.role.toLowerCase()) ? request.role.toLowerCase() : null;
    // R32 nit: the caller's tenant name when given; tenancy is read only as a fallback.
    const tenantName =
      request.purpose === 'invitation' && tenantId
        ? request.tenantName?.trim() || (await this.d.tenantNames.tenantName(tenantId))
        : null;
    const values = secretMessageValues(request.purpose, {
      secret: request.secret,
      expiresAt: request.expiresAt,
      webBaseUrl: this.d.webBaseUrl,
      tenantName,
      role,
    });
    const rendered = renderTemplate(entry, template, values, { timeZone: 'Asia/Kolkata' });
    const fail = async (code: string): Promise<never> => {
      if (tenantId && messageId) {
        const id = messageId;
        await this.d.uow.run({ tenantId, propertyId: request.propertyId, userId: null }, (tx) =>
          tx.secretMessages.markFailed(id, code, this.d.clock.now()),
        );
      }
      count('failed');
      throw new SecretMessageFailed(code);
    };
    if (!rendered.ok || rendered.value.channel !== 'email')
      return fail(rendered.ok ? 'template_missing' : rendered.error.code.toLowerCase());

    // ---- no transaction open: the provider call (R28 M5: untracked reference and, on SES, ps_kind=untracked) ----
    const reference = untrackedReference(messageId ?? this.d.ids.next());
    const result = await this.d.email
      .send({
        clientReference: reference,
        to: request.to.trim(),
        subject: rendered.value.subject,
        text: rendered.value.text,
        html: rendered.value.html,
        deadline: sendDeadline(now),
      })
      .catch(() => ({ ok: false as const, failure: 'transient' as const, code: 'adapter_error' }));
    if (!result.ok) return fail(result.code);
    if (tenantId && messageId) {
      const id = messageId;
      await this.d.uow.run({ tenantId, propertyId: request.propertyId, userId: null }, (tx) =>
        tx.secretMessages.markSent(id, result.providerMessageId, this.d.clock.now()),
      );
    }
    count('sent');
    return messageId ? { status: 'sent', messageId } : { status: 'sent', messageId: null };
  }
}

/** R32 m8: how long a secret_message row is kept (days); the daily purge removes older rows. */
export const SECRET_MESSAGE_RETENTION_DAYS = 90;

/** R32 m8: the platform store of the purge (a definer function on ps_system; cross-tenant, rows only, never an address). */
export interface SecretMessagePurgeStore {
  purgeBefore(cutoff: Date): Promise<number>;
}

/** R32 m8: the daily purge of secret_message rows past the retention (ADR-0018 addendum D). */
export class SecretMessagePurge {
  constructor(private readonly d: { readonly store: SecretMessagePurgeStore; readonly clock: Clock }) {}

  async run(): Promise<{ readonly purged: number }> {
    const cutoff = new Date(this.d.clock.now().getTime() - SECRET_MESSAGE_RETENTION_DAYS * 86_400_000);
    return { purged: await this.d.store.purgeBefore(cutoff) };
  }
}

/**
 * R32 m8 / ADM-08: erasing a person clears the destination HMAC and masked address of their secret messages in the tenant
 * (found by the keyed HMAC of the address, as the rows were written). The rows stay (counts and statuses), naming nobody.
 */
export class SecretMessageErasure {
  constructor(private readonly d: { readonly uow: SecretMessageUnitOfWork; readonly hasher: DestinationHasher }) {}

  async eraseDestination(tenantId: string, email: string): Promise<{ readonly erased: number }> {
    const hmac = this.d.hasher.hmac(`email:${email.trim().toLowerCase()}`);
    const erased = await this.d.uow.run({ tenantId, propertyId: null, userId: null }, (tx) =>
      tx.secretMessages.eraseDestination(hmac),
    );
    return { erased };
  }
}
