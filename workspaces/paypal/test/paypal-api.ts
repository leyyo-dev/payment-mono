import { createHash } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The credentials of the tests: made up. */
export const KEYS = {
  clientId: 'velo-client',
  clientSecret: 'velo-secret',
  webhookId: 'WH-VELO-1',
};

/** The order the fake knows. */
export const ORDER_ID = '5O190127TN364715T';

/**
 * The fake's stand-in for PayPal's RSA signature: the SHA-256 of the event as it came, so a
 * changed event fails as it would at PayPal.
 */
function signatureOf(event: string): string {
  return createHash('sha256').update(event).digest('hex');
}

/** An amount of PayPal. */
function money(value: string, currency = 'EUR'): Readonly<Record<string, string>> {
  return { currency_code: currency, value };
}

/** An order as PayPal answers it. */
export function orderOf(
  id: string,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
  payments: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    status: 200,
    body: {
      id,
      intent: 'AUTHORIZE',
      status,
      purchase_units: [
        { reference_id: 'default', custom_id: 'R-1001', amount: money('10.50'), payments },
      ],
      links: [
        { rel: 'self', href: `https://api-m.sandbox.paypal.com/v2/checkout/orders/${id}` },
        { rel: 'payer-action', href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}` },
      ],
      ...extra,
    },
  };
}

/** The payments of a completed order of intent AUTHORIZE: an authorization and a capture. */
export const PAYMENTS = {
  authorizations: [{ id: '0AW2184448108334S', status: 'CREATED', amount: money('10.50') }],
  captures: [{ id: '2GG279541U471931P', status: 'COMPLETED', amount: money('10.50') }],
};

/** PayPal's error answer: `{ name, message, debug_id, details }`. */
export function errorOf(status: number, name: string, issue?: string): TestHttpReply {
  return {
    status,
    body: {
      name,
      message: 'fake',
      debug_id: 'f00',
      ...(issue === undefined ? {} : { details: [{ issue, description: 'fake' }] }),
    },
  };
}

/** The raw `webhook_event` of a request to `verify-webhook-signature`. */
function eventOf(text: string): string {
  const at = text.indexOf('"webhook_event":');
  return text.slice(at + '"webhook_event":'.length, -1);
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path, method } = request;
  if (path === '/v1/oauth2/token') {
    return {
      status: 200,
      body: { access_token: 'A21-velo', token_type: 'Bearer', expires_in: 32400 },
    };
  }
  if (path === '/v1/notifications/verify-webhook-signature') {
    const body = request.body as Readonly<Record<string, unknown>>;
    const isValid =
      body['webhook_id'] === KEYS.webhookId &&
      body['transmission_sig'] === signatureOf(eventOf(request.text));
    return { status: 200, body: { verification_status: isValid ? 'SUCCESS' : 'FAILURE' } };
  }
  if (path === '/v2/checkout/orders' && method === 'POST') {
    return orderOf(`ORDER${String(count)}`, 'PAYER_ACTION_REQUIRED');
  }
  if (path.startsWith('/v2/payments/captures/')) {
    const amount = (request.body as { amount?: unknown } | undefined)?.amount ?? money('10.50');
    return { status: 201, body: { id: `REFUND${String(count)}`, status: 'COMPLETED', amount } };
  }
  if (path.startsWith('/v2/payments/authorizations/')) {
    return { status: 201, body: { id: `CAPTURE${String(count)}`, status: 'COMPLETED' } };
  }
  const id = /^\/v2\/checkout\/orders\/([^/]+)/.exec(path)?.[1] ?? ORDER_ID;
  return orderOf(id, 'COMPLETED', {}, PAYMENTS);
}

/** A notification as PayPal sends it, "signed" for the fake. */
export function notificationOf(event: Readonly<Record<string, unknown>>): PaymentNotification {
  const body = JSON.stringify(event, null, 2);
  return {
    headers: {
      'PAYPAL-AUTH-ALGO': 'SHA256withRSA',
      'PAYPAL-CERT-URL': 'https://api-m.sandbox.paypal.com/v1/notifications/certs/CERT-velo',
      'PAYPAL-TRANSMISSION-ID': '69cd13f0-d67a-11e5-baa3-778b53f4ae55',
      'PAYPAL-TRANSMISSION-SIG': signatureOf(body),
      'PAYPAL-TRANSMISSION-TIME': '2026-11-21T10:00:00Z',
    },
    body,
  };
}

/** An event of a completed capture. */
export const CAPTURED = {
  id: 'WH-58D329510W468432D-8HN650336L201105X',
  event_type: 'PAYMENT.CAPTURE.COMPLETED',
  resource_type: 'capture',
  create_time: '2026-11-21T10:00:00Z',
  resource: {
    id: '2GG279541U471931P',
    status: 'COMPLETED',
    amount: { currency_code: 'EUR', value: '10.50' },
    custom_id: 'R-1001',
    supplementary_data: { related_ids: { order_id: ORDER_ID } },
  },
};
