import type { RequestMeta } from '@propsquare/application-kernel';
import type { NextFunction, Request, Response } from 'express';
import { metaOf } from './request-context';

/**
 * I5 slice 8 (PAY-01, PAY-03, OQ-101, E2E-03): the hosted checkout step of the fake gateway, for local and test runs only. The
 * composition root binds it only when the deterministic fake gateway is bound (which is itself refused outside development and
 * test); it is served outside /api/v1, so it is no part of the public API. The page shows the order's amount with two buttons:
 * pay or fail. Either delivers the webhook the gateway would send, signed with the order's own credential, through the same use
 * case the webhook route calls (the signature is checked there), then sends the browser back to the web return page with the
 * gateway payment id and checkout signature in the URL fragment (never a query, so no access log holds them). The return must
 * be on an allowed web origin (exact origin match). No secret, name or instrument detail is shown or logged.
 */
export interface FakeCheckoutDelivery {
  readonly orderId: string;
  readonly tenantId: string;
  readonly credentialId: string;
  readonly rawBody: Uint8Array;
  readonly signature: string;
  readonly eventId: string;
}

export interface FakeCheckoutPort {
  /** The order's amount (paise) and the credential it was created under; null for an unknown order. */
  order(
    orderId: string,
  ): { readonly amountMinor: bigint; readonly currency: string; readonly credentialId: string } | null;
  /** Pays or fails the order at the fake gateway: the signed delivery and what hosted checkout hands the client. */
  complete(
    orderId: string,
    outcome: 'captured' | 'failed',
  ): Promise<{
    readonly gatewayPaymentId: string;
    readonly checkoutSignature: string;
    readonly credentialId: string;
    readonly rawBody: Uint8Array;
    readonly signature: string;
    readonly eventId: string;
  }>;
  /** Every delivery the step made, in order (a test replays one byte for byte). */
  readonly deliveries: FakeCheckoutDelivery[];
}

export type DeliverWebhook = (
  delivery: {
    readonly tenantId: string;
    readonly credentialId: string;
    readonly rawBody: Uint8Array;
    readonly signature: string;
    readonly eventId: string;
  },
  meta: RequestMeta,
) => Promise<unknown>;

export const FAKE_CHECKOUT_PATH = '/dev/fake-checkout';

const ORDER_ID = /^order_[A-Za-z0-9]{6,40}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

/** Integer paise as rupees with en-IN grouping (display only; BR-MNY-01: digits, never floating point). */
function rupees(minor: bigint, currency: string): string {
  const whole = new Intl.NumberFormat('en-IN').format(minor / 100n);
  const paise = (minor % 100n).toString().padStart(2, '0');
  return currency === 'INR' ? `₹${whole}.${paise}` : `${currency} ${whole}.${paise}`;
}

/** The return URL when it is on one of the allowed origins (compared as parsed origins, never as prefixes). */
export function allowedReturn(value: unknown, origins: readonly string[]): URL | null {
  if (typeof value !== 'string' || value.length > 2000) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  const allowed = origins.some((o) => {
    try {
      return new URL(o).origin === url.origin;
    } catch {
      return false;
    }
  });
  return allowed ? url : null;
}

function page(input: { orderId: string; amount: string; tenantId: string; returnTo: string }): string {
  const hidden = `<input type="hidden" name="tenantId" value="${escapeHtml(input.tenantId)}"><input type="hidden" name="return" value="${escapeHtml(input.returnTo)}">`;
  const action = (outcome: string) => `${FAKE_CHECKOUT_PATH}/${encodeURIComponent(input.orderId)}/${outcome}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Test checkout</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;padding:16px;background:#fff;color:#0f172a}
main{max-width:28rem;margin:0 auto}
h1{font-size:1.5rem}
p{line-height:1.5}
form{display:inline-block;margin:8px 8px 0 0}
button{font-size:1rem;padding:10px 16px;border-radius:6px;border:1px solid #334155;cursor:pointer}
button:focus{outline:3px solid #0f766e;outline-offset:2px}
.pay{background:#0f766e;color:#fff;border-color:#0f766e}
.fail{background:#fff;color:#991b1b;border-color:#991b1b}
</style>
</head>
<body>
<main>
<h1>Test checkout</h1>
<p>This is the local test gateway. No real payment is made.</p>
<p>Amount to pay: <strong>${escapeHtml(input.amount)}</strong></p>
<form method="post" action="${action('pay')}">${hidden}<button type="submit" class="pay">Pay ${escapeHtml(input.amount)}</button></form>
<form method="post" action="${action('fail')}">${hidden}<button type="submit" class="fail">Fail this payment</button></form>
</main>
</body>
</html>`;
}

/** The origins (scheme, host, port) of the allowed returns, for the page's form-action. */
const returnOrigins = (origins: readonly string[]): string =>
  origins
    .flatMap((o) => {
      try {
        return [new URL(o).origin];
      } catch {
        return [];
      }
    })
    .join(' ');

const plain = (res: Response, status: number, text: string): void => {
  res.status(status).type('text/plain; charset=utf-8').send(text);
};

/** The Express handler of the step (mounted at FAKE_CHECKOUT_PATH by create-app when the composition binds a port). */
export function fakeCheckoutHandler(opts: {
  readonly port: FakeCheckoutPort;
  readonly deliver: DeliverWebhook;
  readonly returnOrigins: readonly string[];
}) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const parts = req.path.split('/').filter(Boolean);
    const [orderId, outcome] = parts;
    if (!orderId || parts.length > 2) return next();
    if (req.method === 'GET' && parts.length === 1) {
      if (!ORDER_ID.test(orderId)) return plain(res, 404, 'Not found');
      const order = opts.port.order(orderId);
      if (!order) return plain(res, 404, 'Not found');
      const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId : '';
      const returnTo = allowedReturn(req.query.return, opts.returnOrigins);
      if (!UUID.test(tenantId) || !returnTo) return plain(res, 400, 'Bad request');
      res
        .status(200)
        .set('Cache-Control', 'no-store')
        // form-action also governs the redirect after the submit: the allowed web origins are named beside 'self'.
        .set(
          'Content-Security-Policy',
          `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${returnOrigins(opts.returnOrigins)}`,
        )
        .type('text/html; charset=utf-8')
        .send(
          page({ orderId, amount: rupees(order.amountMinor, order.currency), tenantId, returnTo: returnTo.toString() }),
        );
      return;
    }
    if (req.method === 'POST' && (outcome === 'pay' || outcome === 'fail')) {
      if (!ORDER_ID.test(orderId) || !opts.port.order(orderId)) return plain(res, 404, 'Not found');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const tenantId = typeof body.tenantId === 'string' ? body.tenantId : '';
      const returnTo = allowedReturn(body.return, opts.returnOrigins);
      if (!UUID.test(tenantId) || !returnTo) return plain(res, 400, 'Bad request');
      const done = await opts.port.complete(orderId, outcome === 'pay' ? 'captured' : 'failed');
      const delivery = {
        tenantId,
        credentialId: done.credentialId,
        rawBody: done.rawBody,
        signature: done.signature,
        eventId: done.eventId,
      };
      opts.port.deliveries.push({ orderId, ...delivery });
      await opts.deliver(delivery, metaOf(req));
      const fragment = new URLSearchParams({
        status: outcome === 'pay' ? 'captured' : 'failed',
        gateway_payment_id: done.gatewayPaymentId,
        ...(outcome === 'pay' ? { signature: done.checkoutSignature } : {}),
      });
      res.redirect(303, `${returnTo.toString()}#${fragment.toString()}`);
      return;
    }
    next();
  };
}
