import { createHmac, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';

/**
 * I7 slice 4 (ADR-0018 "Webhooks", CLAUDE.md 1.14): a synthetic certificate authority and signer for tests of the SNS and
 * Touchbaze webhook verification. Every key and certificate is generated at runtime; nothing here is a real provider secret or
 * certificate. Node has no X.509 writer, so the certificates are encoded here in DER (version 3, sha256WithRSAEncryption, a common
 * name, a validity window, basicConstraints). The SNS string to sign is written independently of the verifier (a test oracle).
 * Not bound by any composition.
 */

const concat = (parts: readonly Buffer[]) => Buffer.concat(parts);
function derLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, content: Buffer) => concat([Buffer.from([tag]), derLength(content.length), content]);
const seq = (...items: Buffer[]) => tlv(0x30, concat(items));
const set = (...items: Buffer[]) => tlv(0x31, concat(items));
const integer = (value: Buffer) => tlv(0x02, value[0]! & 0x80 ? concat([Buffer.from([0]), value]) : value);
const bitString = (value: Buffer) => tlv(0x03, concat([Buffer.from([0]), value]));
const octetString = (value: Buffer) => tlv(0x04, value);
const utf8 = (value: string) => tlv(0x0c, Buffer.from(value, 'utf8'));
function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [40 * a! + b!];
  for (const n of rest) {
    const chunk: number[] = [];
    let v = n;
    do {
      chunk.unshift(v & 0x7f);
      v = Math.floor(v / 128);
    } while (v > 0);
    for (let i = 0; i < chunk.length - 1; i++) chunk[i]! |= 0x80;
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}
function utcTime(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, '0');
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(
    d.getUTCMinutes(),
  )}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(s, 'ascii'));
}
const SHA256_WITH_RSA = seq(oid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));
const nameOf = (cn: string) => seq(set(seq(oid('2.5.4.3'), utf8(cn))));

export interface SyntheticCertificate {
  readonly pem: string;
  readonly privateKey: KeyObject;
}

export interface IssueOptions {
  readonly commonName?: string;
  readonly notBefore: Date;
  readonly notAfter: Date;
  /** Signed by this key instead of the authority's (a forged certificate that claims the authority as issuer). */
  readonly signWith?: KeyObject;
  readonly ca?: boolean;
}

function pemOf(der: Buffer): string {
  const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n');
  return `-----BEGIN CERTIFICATE-----\n${b64.trimEnd()}\n-----END CERTIFICATE-----\n`;
}

function certificate(
  subject: string,
  issuer: string,
  publicKey: KeyObject,
  signer: KeyObject,
  o: { notBefore: Date; notAfter: Date; ca: boolean },
): string {
  const extensions = tlv(
    0xa3,
    seq(
      seq(
        oid('2.5.29.19'),
        tlv(0x01, Buffer.from([0xff])),
        octetString(seq(...(o.ca ? [tlv(0x01, Buffer.from([0xff]))] : []))),
      ),
    ),
  );
  const tbs = seq(
    tlv(0xa0, integer(Buffer.from([2]))),
    integer(concat([Buffer.from([0x01]), randomBytes(8)])),
    SHA256_WITH_RSA,
    nameOf(issuer),
    seq(utcTime(o.notBefore), utcTime(o.notAfter)),
    nameOf(subject),
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  );
  const signature = createSign('sha256').update(tbs).sign(signer);
  return pemOf(seq(tbs, SHA256_WITH_RSA, bitString(signature)));
}

const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 });

/** A synthetic authority (its own self-signed root) that issues SNS-like signing certificates. */
export class SyntheticAuthority {
  readonly name = 'Synthetic Test Root CA';
  private readonly keys = rsa();
  readonly pem: string;

  constructor(now: Date) {
    const day = 86_400_000;
    this.pem = certificate(this.name, this.name, this.keys.publicKey, this.keys.privateKey, {
      notBefore: new Date(now.getTime() - 30 * day),
      notAfter: new Date(now.getTime() + 3650 * day),
      ca: true,
    });
  }

  issue(o: IssueOptions): SyntheticCertificate {
    const pair = rsa();
    const pem = certificate(
      o.commonName ?? 'sns.amazonaws.com',
      this.name,
      pair.publicKey,
      o.signWith ?? this.keys.privateKey,
      {
        notBefore: o.notBefore,
        notAfter: o.notAfter,
        ca: o.ca ?? false,
      },
    );
    return { pem, privateKey: pair.privateKey };
  }
}

/** The SNS fields covered by the signature (AWS documentation), in their fixed order. */
const NOTIFICATION_FIELDS = ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'] as const;
const SUBSCRIPTION_FIELDS = ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'] as const;

export type SnsEnvelope = Record<string, string>;

/** Signs an SNS envelope as SNS does (SignatureVersion 1: SHA1withRSA; 2: SHA256withRSA). */
export function signSnsEnvelope(
  fields: SnsEnvelope,
  key: KeyObject,
  o: { readonly version?: '1' | '2'; readonly certUrl: string },
): SnsEnvelope {
  const version = o.version ?? '2';
  const names = fields.Type === 'Notification' ? NOTIFICATION_FIELDS : SUBSCRIPTION_FIELDS;
  let text = '';
  for (const n of names) if (fields[n] !== undefined) text += `${n}\n${fields[n]}\n`;
  const signature = createSign(version === '1' ? 'RSA-SHA1' : 'RSA-SHA256')
    .update(text, 'utf8')
    .sign(key, 'base64');
  return { ...fields, SignatureVersion: version, Signature: signature, SigningCertURL: o.certUrl };
}

/** An SES event (configuration-set event publishing) for our message, as SNS carries it in `Message`. */
export function sesEvent(o: {
  readonly eventType: string;
  readonly sesMessageId: string;
  readonly ourMessageId?: string | null;
  readonly at: Date;
  readonly bounceType?: string;
  readonly destination?: string;
  /** Extra message tags (R28 M5: `ps_kind: ['untracked']`). */
  readonly tags?: Readonly<Record<string, readonly string[]>>;
}): string {
  const at = o.at.toISOString();
  const detailKey = o.eventType.charAt(0).toLowerCase() + o.eventType.slice(1);
  return JSON.stringify({
    eventType: o.eventType,
    mail: {
      timestamp: at,
      messageId: o.sesMessageId,
      destination: [o.destination ?? 'synthetic.resident@example.test'],
      tags: { ...(o.ourMessageId ? { ps_message: [o.ourMessageId] } : {}), ...(o.tags ?? {}) },
    },
    [detailKey]: {
      timestamp: at,
      ...(o.bounceType ? { bounceType: o.bounceType } : {}),
      ...(o.destination ? { recipients: [o.destination] } : {}),
    },
  });
}

/** A Touchbaze-style signature header value (provisional scheme, OQ proposal): `sha256=<hex HMAC of the raw body>`. */
export function signTouchbaze(
  secret: string,
  body: string | Buffer,
  algorithm: 'sha256' | 'sha512' = 'sha256',
): string {
  return `${algorithm}=${createHmac(algorithm, secret).update(body).digest('hex')}`;
}
