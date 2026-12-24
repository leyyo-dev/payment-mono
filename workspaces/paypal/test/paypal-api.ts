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

/** The capture of the order the fake knows. */
export const CAPTURE_ID = '2GG279541U471931P';

/** The merchant id of a seller, and an order made with `splits` for that seller. */
export const SELLER = 'VYYFH3WJ4JPJQ';
export const SPLIT_ORDER_ID = '8XK40127TN364715S';

/** The dispute the fake knows, of that capture. */
export const DISPUTE_ID = 'PP-D-27803';

/** Setup tokens the fake vaults: one of a card, one of a PayPal wallet. */
export const SETUP_CARD = '5C991763VB2781612';
export const SETUP_WALLET = '4G4976650J0948357';

/** The customer the fake keeps the payment tokens of a setup token under. */
export const VAULT_CUSTOMER = 'customer_4029352050';

/** The payment tokens the fake keeps, by id. */
const tokens = new Map<string, Readonly<Record<string, unknown>>>();

/** The disputes whose claim was accepted. */
const accepted = new Set<string>();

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

/** An order made with `splits`: the seller as payee, the platform's fee. */
export function splitOrderOf(
  status: string,
  payments: Readonly<Record<string, unknown>> = {},
  intent = 'AUTHORIZE',
): TestHttpReply {
  const unit = {
    reference_id: 'default',
    custom_id: 'R-1001',
    amount: money('10.50'),
    payee: { merchant_id: SELLER },
    payment_instruction: {
      disbursement_mode: 'INSTANT',
      platform_fees: [{ amount: money('0.50') }],
    },
    payments,
  };
  return orderOf(SPLIT_ORDER_ID, status, { intent, purchase_units: [unit] });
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

/** A dispute as PayPal answers it; `extra` over a claim that waits for the merchant. */
export function disputeOf(
  id: string,
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    dispute_id: id,
    create_time: '2026-11-20T09:00:00.000Z',
    update_time: '2026-11-21T09:00:00.000Z',
    disputed_transactions: [
      { seller_transaction_id: CAPTURE_ID, custom: 'R-1001', transaction_status: 'COMPLETED' },
    ],
    reason: 'MERCHANDISE_OR_SERVICE_NOT_RECEIVED',
    status: 'WAITING_FOR_SELLER_RESPONSE',
    dispute_amount: money('10.50'),
    dispute_life_cycle_stage: 'CHARGEBACK',
    dispute_channel: 'INTERNAL',
    seller_response_due_date: '2026-12-01T09:00:00.000Z',
    links: [
      {
        rel: 'self',
        method: 'GET',
        href: `https://api-m.sandbox.paypal.com/v1/customer/disputes/${id}`,
      },
    ],
    ...extra,
  };
}

/** The vault of the fake: payment tokens made from setup tokens, listed 5 a page, read, deleted. */
function vaultOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path, method } = request;
  const id = /^\/v3\/vault\/payment-tokens\/([^/]+)$/.exec(path)?.[1];
  if (id !== undefined) {
    const token = tokens.get(id);
    if (token === undefined) {
      return errorOf(404, 'RESOURCE_NOT_FOUND', 'TOKEN_NOT_FOUND');
    }
    if (method === 'DELETE') {
      tokens.delete(id);
      return { status: 204 };
    }
    return { status: 200, body: token };
  }
  if (method === 'POST') {
    const body = request.body as {
      customer?: { id?: string };
      payment_source?: { token?: { id?: string } };
    };
    const card = { name: 'Deniz Rider', last_digits: '1111', brand: 'VISA', expiry: '2029-04' };
    const token = {
      id: `8kk8451${String(count)}`,
      customer: { id: body.customer?.id ?? VAULT_CUSTOMER },
      payment_source:
        body.payment_source?.token?.id === SETUP_WALLET
          ? { paypal: { email_address: 'rider@velo.example', payer_id: 'VYYFH3WJ4JPJQ' } }
          : { card },
    };
    tokens.set(token.id, token);
    return { status: 201, body: token };
  }
  const customer = request.query.get('customer_id');
  const size = Number(request.query.get('page_size') ?? '5');
  const page = Number(request.query.get('page') ?? '1');
  const own = [...tokens.values()].filter(
    (t) => (t['customer'] as { id?: string }).id === customer,
  );
  return {
    status: 200,
    body: {
      total_items: own.length,
      total_pages: Math.max(1, Math.ceil(own.length / size)),
      customer: { id: customer },
      // As PayPal lists them: without the customer of each.
      payment_tokens: own
        .slice((page - 1) * size, page * size)
        .map((t) => ({ id: t['id'], payment_source: t['payment_source'] })),
    },
  };
}

/** The disputes of the fake: an accepted claim resolves in the customer's favour. */
function disputesOf(id: string, accepts: boolean): TestHttpReply {
  if (accepts) {
    accepted.add(id);
    const href = `https://api-m.sandbox.paypal.com/v1/customer/disputes/${id}`;
    return { status: 200, body: { links: [{ rel: 'self', method: 'GET', href }] } };
  }
  const resolved = {
    status: 'RESOLVED',
    dispute_outcome: { outcome_code: 'RESOLVED_BUYER_FAVOUR', amount_refunded: money('10.50') },
  };
  return { status: 200, body: disputeOf(id, accepted.has(id) ? resolved : {}) };
}

/** A new order: one of a saved method comes back completed, any other waits for the buyer. */
function createdOf(request: TestHttpRequest, count: number): TestHttpReply {
  const body = request.body as {
    intent?: string;
    payment_source?: Readonly<Record<string, { vault_id?: string }>>;
  };
  const isVaulted = Object.values(body.payment_source ?? {}).some((s) => s.vault_id !== undefined);
  if (!isVaulted) {
    return orderOf(`ORDER${String(count)}`, 'PAYER_ACTION_REQUIRED');
  }
  const { authorizations, captures } = PAYMENTS;
  const payments = body.intent === 'AUTHORIZE' ? { authorizations } : { captures };
  return {
    ...orderOf(`ORDER${String(count)}`, 'COMPLETED', { intent: body.intent }, payments),
    status: 201,
  };
}

/** A capture read with its order, or its refund. */
function capturesOf(request: TestHttpRequest, count: number): TestHttpReply {
  if (request.method === 'GET') {
    return {
      status: 200,
      body: {
        id: CAPTURE_ID,
        status: 'COMPLETED',
        amount: money('10.50'),
        custom_id: 'R-1001',
        supplementary_data: { related_ids: { order_id: ORDER_ID } },
      },
    };
  }
  const amount = (request.body as { amount?: unknown } | undefined)?.amount ?? money('10.50');
  return { status: 201, body: { id: `REFUND${String(count)}`, status: 'COMPLETED', amount } };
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
  if (path.startsWith('/v3/vault/payment-tokens')) {
    return vaultOf(request, count);
  }
  const dispute = /^\/v1\/customer\/disputes\/([^/]+)(\/accept-claim)?$/.exec(path);
  if (dispute?.[1] !== undefined) {
    return disputesOf(dispute[1], dispute[2] !== undefined);
  }
  if (path === '/v2/checkout/orders' && method === 'POST') {
    return createdOf(request, count);
  }
  if (path.startsWith('/v2/payments/captures/')) {
    return capturesOf(request, count);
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

/** An event of a dispute: a claim that waits for the merchant's answer. */
export const DISPUTED = {
  id: 'WH-4M0448861G563140B-9EX36365822141321',
  event_type: 'CUSTOMER.DISPUTE.CREATED',
  resource_type: 'dispute',
  create_time: '2026-11-21T09:00:00Z',
  resource: disputeOf(DISPUTE_ID),
};
