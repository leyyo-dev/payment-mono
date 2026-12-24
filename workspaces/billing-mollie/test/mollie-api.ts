import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up, in the test mode's form. */
export const KEYS = { apiKey: 'test_velo', webhookUrl: 'https://velo.example/webhooks/mollie' };

/** The plan of the tests. */
export const PLAN = {
  name: 'Velo Pro',
  amount: { value: 1050, currency: 'EUR' },
  interval: { unit: 'month' },
} as const;

export const CREATED = '2026-12-01T10:00:00+00:00';

/** A subscription as Mollie answers it. */
export function subscriptionOf(
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    resource: 'subscription',
    id: 'sub_velo',
    mode: 'test',
    status: 'active',
    customerId: 'cst_velo',
    amount: { currency: 'EUR', value: '10.50' },
    interval: '1 month',
    description: 'Velo Pro',
    startDate: '2026-12-01',
    nextPaymentDate: '2027-01-01',
    canceledAt: null,
    createdAt: CREATED,
    metadata: { reference: 'S-1001' },
    ...extra,
  };
}

/** A payment as Mollie answers it. */
export function paymentOf(
  id: string,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    resource: 'payment',
    id,
    status,
    amount: { currency: 'EUR', value: '10.50' },
    createdAt: CREATED,
    ...(status === 'paid' ? { paidAt: CREATED } : {}),
    customerId: 'cst_velo',
    subscriptionId: 'sub_velo',
    sequenceType: 'recurring',
    ...extra,
  };
}

/** Mollie's error answer. */
export function errorOf(status: number): TestHttpReply {
  return { status, body: { status, title: 'fake', detail: 'fake' } };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest): TestHttpReply {
  const { method } = request;
  const path = request.path.split('?')[0] ?? '';
  const list = '/v2/customers/cst_velo/subscriptions';
  if (path === list && method === 'GET') {
    return {
      status: 200,
      body: { _embedded: { subscriptions: [subscriptionOf()] }, _links: { next: null } },
    };
  }
  if (path === list) {
    return { status: 201, body: subscriptionOf() };
  }
  if (path === `${list}/sub_velo/payments`) {
    return { status: 200, body: { _embedded: { payments: [paymentOf('tr_paid', 'paid')] } } };
  }
  if (path === `${list}/sub_velo`) {
    return {
      status: 200,
      body: subscriptionOf(
        method === 'DELETE'
          ? { status: 'canceled', canceledAt: CREATED, nextPaymentDate: null }
          : {},
      ),
    };
  }
  if (path === '/v2/payments/tr_paid') {
    return { status: 200, body: paymentOf('tr_paid', 'paid') };
  }
  return errorOf(404);
}

/** A classic webhook as Mollie posts it: the id of the payment, unsigned. */
export function notificationOf(paymentId: string): PaymentNotification {
  return {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `id=${paymentId}`,
  };
}
