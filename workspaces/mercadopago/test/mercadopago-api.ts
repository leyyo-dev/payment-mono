import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import { createHmac } from 'node:crypto';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up, in the form of test credentials. */
export const KEYS = {
  accessToken: 'TEST-velo-token',
  webhookSecret: 'velo-webhook',
};

/** A Payment as Mercado Pago answers it. */
export function paymentOf(
  id: number,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    status: 200,
    body: {
      id,
      status,
      status_detail: status === 'approved' ? 'accredited' : 'pending_capture',
      transaction_amount: 10.5,
      transaction_amount_refunded: 0,
      currency_id: 'BRL',
      captured: status === 'approved',
      external_reference: 'R-1001',
      ...extra,
    },
  };
}

/** Mercado Pago's error answer: `{ message, error, status, cause }`. */
export function errorOf(status: number, error: string): TestHttpReply {
  return {
    status,
    body: { message: 'fake', error, status, cause: [{ code: 1, description: 'fake' }] },
  };
}

/** A card of a customer as Mercado Pago answers it (`/v1/customers/{id}/cards`). */
export function cardOf(
  id: string,
  customerId: string,
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    id,
    customer_id: customerId,
    expiration_month: 11,
    expiration_year: 2030,
    first_six_digits: '423564',
    last_four_digits: '5682',
    payment_method: { id: 'master', name: 'master', payment_type_id: 'credit_card' },
    security_code: { length: 3, card_location: 'back' },
    issuer: { id: 25, name: 'master' },
    cardholder: { name: 'APRO' },
    date_created: '2026-11-21T10:00:00.000-03:00',
    live_mode: false,
    ...extra,
  };
}

/** The cards the fake keeps, by their customer. */
const cards = new Map<string, string[]>();

/** The customers API of the fake: customers and their cards. */
function customerAnswerOf(request: TestHttpRequest, count: number): TestHttpReply | undefined {
  const { path, method } = request;
  if (path === '/v1/customers' && method === 'POST') {
    const body = request.body as { email?: string };
    return { status: 201, body: { id: `${String(count)}-veloCustomer`, email: body.email } };
  }
  const found = /^\/v1\/customers\/([^/]+)(?:\/cards(?:\/([^/]+))?)?$/.exec(path);
  const customer = found?.[1];
  if (found === null || customer === undefined) {
    return undefined;
  }
  const kept = cards.get(customer) ?? [];
  if (!path.includes('/cards')) {
    cards.delete(customer);
    return { status: 200, body: { id: customer } };
  }
  const card = found[2];
  if (method === 'POST') {
    const id = String(277_000_000 + count);
    cards.set(customer, [...kept, id]);
    return { status: 201, body: cardOf(id, customer) };
  }
  if (method === 'DELETE' && card !== undefined) {
    cards.set(
      customer,
      kept.filter((i) => i !== card),
    );
    return { status: 200, body: cardOf(card, customer) };
  }
  return { status: 200, body: kept.map((i) => cardOf(i, customer)) };
}

/** How the fake answers every request: by the path and the method. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path, method } = request;
  const customer = customerAnswerOf(request, count);
  if (customer !== undefined) {
    return customer;
  }
  if (path === '/checkout/preferences') {
    return {
      status: 201,
      body: {
        id: `velo-pref-${String(count)}`,
        init_point: `https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=velo-pref-${String(count)}`,
      },
    };
  }
  if (path === '/v1/payments') {
    const body = request.body as { capture?: boolean } | undefined;
    return paymentOf(1000 + count, body?.capture === false ? 'authorized' : 'approved');
  }
  const id = Number(/^\/v1\/payments\/(\d+)/.exec(path)?.[1] ?? '0');
  if (path.endsWith('/refunds')) {
    const body = request.body as { amount?: number } | undefined;
    return {
      status: 201,
      body: { id: 9000 + count, payment_id: id, amount: body?.amount ?? 10.5, status: 'approved' },
    };
  }
  if (method === 'PUT') {
    const body = request.body as { status?: string } | undefined;
    return paymentOf(id, body?.status === 'cancelled' ? 'cancelled' : 'approved');
  }
  return paymentOf(id, 'authorized');
}

/**
 * A webhook as Mercado Pago sends it: `x-signature` over the manifest, `x-request-id`, and
 * `data.id` and `type` in the query of the URL.
 */
export function notificationOf(
  dataId: string,
  secret = KEYS.webhookSecret,
  requestId = 'velo-request-1',
): PaymentNotification {
  const ts = String(Date.now());
  const manifest = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`;
  const v1 = createHmac('sha256', secret).update(manifest).digest('hex');
  const body = JSON.stringify({
    id: 12345,
    live_mode: false,
    type: 'payment',
    date_created: '2026-11-21T10:00:00.000-03:00',
    user_id: 44444,
    api_version: 'v1',
    action: 'payment.updated',
    data: { id: dataId },
  });
  return {
    headers: { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId },
    body,
    query: { 'data.id': dataId, type: 'payment' },
  };
}
