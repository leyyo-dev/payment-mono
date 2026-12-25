import { createHmac } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up, in the test mode's form. */
export const KEYS = {
  apiKey: 'test_velo',
  webhookSecret: 'velo-signing-secret',
};

/** A payment as Mollie answers it. */
export function paymentOf(
  id: string,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    status: 200,
    body: {
      resource: 'payment',
      id,
      mode: 'test',
      status,
      amount: { currency: 'EUR', value: '10.50' },
      description: 'Bike rental',
      metadata: { reference: 'R-1001' },
      _links: {
        checkout: {
          href: `https://www.mollie.com/checkout/select-method/${id}`,
          type: 'text/html',
        },
      },
      ...extra,
    },
  };
}

/** Mollie's error answer: `{ status, title, detail, field }`. */
export function errorOf(status: number, title: string): TestHttpReply {
  return { status, body: { status, title, detail: 'fake' } };
}

/** The customers of the fake: a new one echoes what it was given, a delete answers nothing. */
function customerOf(request: TestHttpRequest, count: number): TestHttpReply {
  if (request.method === 'DELETE') {
    return { status: 204 };
  }
  const body = request.body as Readonly<Record<string, unknown>>;
  return {
    status: 201,
    body: {
      resource: 'customer',
      id: `cst_new${String(count)}`,
      mode: 'test',
      name: body['name'] ?? null,
      email: body['email'] ?? null,
      locale: null,
      metadata: body['metadata'] ?? null,
      createdAt: '2026-11-21T10:00:00+00:00',
    },
  };
}

/** How the fake answers every request: by the path and the method. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path, method } = request;
  if (path === '/v2/payments' && method === 'POST') {
    const { sequenceType } = request.body as { sequenceType?: string };
    // A charged mandate is made without the customer: no checkout page, pending at once.
    return sequenceType === 'recurring'
      ? {
          ...paymentOf(`tr_new${String(count)}`, 'pending', { sequenceType, _links: {} }),
          status: 201,
        }
      : { ...paymentOf(`tr_new${String(count)}`, 'open'), status: 201 };
  }
  if (path.startsWith('/v2/customers')) {
    return customerOf(request, count);
  }
  const id = /^\/v2\/payments\/([^/]+)/.exec(path)?.[1] ?? 'tr_x';
  if (method === 'GET' && /\/(refunds|captures)$/.test(path)) {
    return { status: 200, body: { count: 0, _embedded: {} } };
  }
  if (path.endsWith('/refunds')) {
    const amount = (request.body as { amount?: unknown }).amount;
    return {
      status: 201,
      body: {
        resource: 'refund',
        id: `re_${String(count)}`,
        status: 'pending',
        amount,
        paymentId: id,
      },
    };
  }
  if (path.endsWith('/captures')) {
    return {
      status: 201,
      body: { resource: 'capture', id: `cpt_${String(count)}`, status: 'pending' },
    };
  }
  if (path.endsWith('/release-authorization')) {
    return { status: 202 };
  }
  if (method === 'DELETE') {
    return paymentOf(id, 'canceled');
  }
  return paymentOf(id, 'paid', {
    amountRefunded: { currency: 'EUR', value: '0.00' },
    amountRemaining: { currency: 'EUR', value: '10.50' },
  });
}

/** A next-gen webhook, signed as Mollie signs it. */
export function signedOf(
  event: Readonly<Record<string, unknown>>,
  secret = KEYS.webhookSecret,
): PaymentNotification {
  const body = JSON.stringify(event);
  const signature = createHmac('sha256', secret).update(body).digest('hex');
  return { headers: { 'X-Mollie-Signature': `sha256=${signature}` }, body };
}

/** A next-gen event of a paid payment. */
export const PAID = {
  resource: 'event',
  id: 'event_GvJ8WHrp5isUdRub9CJyH',
  type: 'payment.paid',
  entityId: 'tr_7UhSN1zuXS',
  createdAt: '2026-11-21T10:00:00.0Z',
  _embedded: {
    entity: {
      id: 'tr_7UhSN1zuXS',
      amount: { currency: 'EUR', value: '10.50' },
      metadata: { reference: 'R-1001' },
    },
  },
};
