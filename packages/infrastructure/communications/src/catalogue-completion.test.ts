import { catalogueEntry, renderTemplate, renderWhatsApp, sampleValuesFor } from '@propsquare/domain-communications';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { PLATFORM_DEFAULT_TEMPLATES, PLATFORM_WHATSAPP_MAPPINGS, SesEmailChannel, smtpMessage } from './index';
import { HmacDestinationHasher } from './secret-repositories';

/**
 * I7 slice 5 (COM-02, OQ-296 / R23 / OQ-370, OQ-322, OQ-343): the deposit released wording per channel, the receipt PDF attached
 * by the SES and SMTP adapters, and the keyed HMAC of a secret message's destination. Synthetic data only.
 */
const CTX = { timeZone: 'Asia/Kolkata' };
const LINK = 'https://app.propsquare.test/me/bookings/01950000-0000-7000-8000-000000000004';
const PDF = new Uint8Array(Buffer.from('%PDF-1.7 synthetic receipt'));
const MESSAGE = {
  clientReference: '0195f3a0-0000-7000-8000-000000000123',
  to: 'resident@example.test',
  subject: 'Receipt issued',
  text: 'Your receipt is attached.',
  html: '<p>Your receipt is attached.</p>',
};

describe('OQ-296 / OQ-370 deposit released wording (I7 slice 5)', () => {
  const entry = catalogueEntry('booking.deposit_released')!;
  const values = {
    ...sampleValuesFor(entry),
    'deposit.held': '500000',
    'deposit.deducted': '100000',
    'deposit.released': '400000',
    'deposit.applied': '150000',
  };
  const line =
    'Your deposit of ₹5,000.00 for Party Hall on 20-12-2026 18:00 is released. ₹1,000.00 was kept and ₹4,000.00 is credited ' +
    `to your account, of which ₹1,500.00 went against your booking invoice. Details: ${LINK}`;
  const textOf = (channel: string) =>
    PLATFORM_DEFAULT_TEMPLATES.find((t) => t.templateKey === entry.templateKey && t.channel === channel)!;

  it('OQ-370: in-app says how much was kept and how much went against the booking invoice', () => {
    expect(renderTemplate(entry, textOf('in_app'), values, CTX)).toEqual({
      ok: true,
      value: { channel: 'in_app', title: 'Deposit released for Party Hall', body: line },
    });
  });

  it('OQ-370: email says the same in its body', () => {
    const r = renderTemplate(entry, textOf('email'), values, CTX);
    expect(r.ok && r.value.channel === 'email' ? [r.value.subject, r.value.text] : r).toEqual([
      'Deposit released for Party Hall',
      `Dear Asha Example,\n\n${line}\n\nRegards,\nSample Residency`,
    ]);
  });

  it('OQ-370: the WhatsApp mapping is unchanged (no amounts; its provider template waits for approval, R24)', () => {
    const m = PLATFORM_WHATSAPP_MAPPINGS.find((x) => x.templateKey === entry.templateKey)!;
    const r = renderWhatsApp(entry, { ...m, id: 'x', version: 1, approvalStatus: 'approved' }, values, CTX);
    expect(r.ok && r.value.channel === 'whatsapp' ? [r.value.providerTemplateName, r.value.variables] : r).toEqual([
      'ps_booking_deposit_released_v1',
      ['Asha Example', 'Sample Residency', 'Party Hall', '20-12-2026 18:00'],
    ]);
  });
});

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(undefined)))));
});
async function sesServer(): Promise<{ url: string; bodies: string[] }> {
  const bodies: string[] = [];
  const s = createServer((req: IncomingMessage, res) => {
    let b = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (b += c));
    req.on('end', () => {
      bodies.push(b);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ MessageId: 'ses-attach-1' }));
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, bodies };
}

describe('OQ-322 receipt PDF attachment in the email adapters (I7 slice 5)', () => {
  const attachments = [{ fileName: 'receipt.pdf', contentType: 'application/pdf' as const, content: PDF }];

  it('OQ-322: SES v2 Simple content carries the PDF as a base64 attachment named receipt.pdf', async () => {
    const srv = await sesServer();
    const ses = new SesEmailChannel({
      region: 'ap-south-1',
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
      from: 'notices@propsquare.test',
      endpoint: srv.url,
      now: () => new Date('2026-12-13T04:30:00.000Z'),
    });
    expect(await ses.send({ ...MESSAGE, attachments })).toEqual({ ok: true, providerMessageId: 'ses-attach-1' });
    const body = JSON.parse(srv.bodies[0]!) as { Content: { Simple: { Attachments?: unknown } } };
    expect(body.Content.Simple.Attachments).toEqual([
      {
        FileName: 'receipt.pdf',
        ContentType: 'application/pdf',
        ContentDisposition: 'ATTACHMENT',
        ContentTransferEncoding: 'BASE64',
        RawContent: Buffer.from(PDF).toString('base64'),
      },
    ]);
  });

  it('OQ-322: SES without an attachment sends no Attachments key (unchanged shape)', async () => {
    const srv = await sesServer();
    const ses = new SesEmailChannel({
      region: 'ap-south-1',
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
      from: 'notices@propsquare.test',
      endpoint: srv.url,
    });
    await ses.send(MESSAGE);
    expect(Object.keys((JSON.parse(srv.bodies[0]!) as { Content: { Simple: object } }).Content.Simple)).toEqual([
      'Subject',
      'Body',
    ]);
  });

  it('OQ-322: SMTP wraps the alternative text in multipart/mixed with the PDF as a base64 attachment', () => {
    const m = smtpMessage({ ...MESSAGE, attachments }, 'notices@propsquare.test', 'propsquare.test', new Date(0));
    expect(m).toMatch(/Content-Type: multipart\/mixed; boundary="([^"]+)"/);
    expect(m).toMatch(/Content-Type: multipart\/alternative; boundary="[^"]+"/);
    expect(m).toContain('Content-Type: application/pdf; name="receipt.pdf"');
    expect(m).toContain('Content-Disposition: attachment; filename="receipt.pdf"');
    expect(m).toContain(Buffer.from(PDF).toString('base64'));
    expect(m.split('\r\n').some((l) => l.length > 998)).toBe(false);
  });

  it('OQ-322: SMTP without an attachment is still one multipart/alternative message', () => {
    const m = smtpMessage(MESSAGE, 'notices@propsquare.test', 'propsquare.test', new Date(0));
    expect(m).not.toContain('multipart/mixed');
    expect(m).toContain('multipart/alternative');
  });

  it('OQ-322: an attachment file name that could inject a header is refused', () => {
    expect(() =>
      smtpMessage(
        { ...MESSAGE, attachments: [{ ...attachments[0]!, fileName: 'x"\r\nBcc: a@b.test' }] },
        'notices@propsquare.test',
        'propsquare.test',
        new Date(0),
      ),
    ).toThrow(/file name/);
  });
});

describe('OQ-343 destination HMAC (I7 slice 5)', () => {
  it('OQ-343: a keyed SHA-256 HMAC in hex; another key gives another value; a short key is refused', () => {
    const a = new HmacDestinationHasher(Buffer.alloc(32, 1));
    const b = new HmacDestinationHasher(Buffer.alloc(32, 2));
    expect(a.hmac('email:invitee@example.test')).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hmac('email:invitee@example.test')).toBe(a.hmac('email:invitee@example.test'));
    expect(a.hmac('email:invitee@example.test')).not.toBe(b.hmac('email:invitee@example.test'));
    expect(() => new HmacDestinationHasher(Buffer.alloc(16, 1))).toThrow();
  });
});
