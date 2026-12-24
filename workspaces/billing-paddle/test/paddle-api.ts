import { createHmac } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up, in the sandbox's form. */
export const KEYS = {
  apiKey: 'pdl_sdbx_apikey_velo',
  webhookSecret: 'pdl_ntfset_velo',
};

/** The subscription the fake knows. */
export const SUBSCRIPTION = 'sub_velo';

export const START = '2026-12-01T10:00:00Z';
export const END = '2027-01-01T10:00:00Z';

/** A subscription as Paddle answers it. */
export function subscriptionOf(
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    id: SUBSCRIPTION,
    status: 'active',
    customer_id: 'ctm_velo',
    currency_code: 'EUR',
    items: [
      {
        status: 'active',
        quantity: 3,
        recurring: true,
        trial_dates: null,
        price: {
          id: 'pri_pro',
          unit_price: { amount: '1050', currency_code: 'EUR' },
          billing_cycle: { interval: 'month', frequency: 1 },
        },
      },
    ],
    current_billing_period: { starts_at: START, ends_at: END },
    scheduled_change: null,
    management_urls: {
      update_payment_method: 'https://buyer-portal.paddle.com/subscriptions/sub_velo/update',
      cancel: 'https://buyer-portal.paddle.com/subscriptions/sub_velo/cancel',
    },
    custom_data: { reference: 'S-1001' },
    canceled_at: null,
    created_at: START,
    ...extra,
  };
}

/** A transaction as Paddle answers it. */
export function transactionOf(
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    id: 'txn_1',
    status: 'completed',
    subscription_id: SUBSCRIPTION,
    customer_id: 'ctm_velo',
    invoice_number: '325-10566',
    currency_code: 'EUR',
    created_at: START,
    custom_data: { reference: 'S-1001' },
    checkout: { url: 'https://velo.example/pay?_ptxn=txn_1' },
    details: { totals: { total: '3150', grand_total: '3150' } },
    ...extra,
  };
}

/** Paddle's error answer. */
export function errorOf(status: number, code: string): TestHttpReply {
  return { status, body: { error: { type: 'request_error', code, detail: 'fake' } } };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest): TestHttpReply {
  const { method } = request;
  const path = request.path.split('?')[0] ?? '';
  const meta = { pagination: { has_more: false } };
  if (path === '/transactions' && method === 'POST') {
    return { status: 201, body: { data: transactionOf({ status: 'ready' }) } };
  }
  if (path === '/transactions') {
    return { status: 200, body: { data: [transactionOf()], meta } };
  }
  if (path === '/customers/ctm_velo/portal-sessions') {
    const overview = 'https://customer-portal.paddle.com/cpl_1?token=velo';
    return { status: 201, body: { data: { urls: { general: { overview } } } } };
  }
  if (path === '/subscriptions') {
    return { status: 200, body: { data: [subscriptionOf()], meta } };
  }
  if (path.startsWith(`/subscriptions/${SUBSCRIPTION}`)) {
    return { status: 200, body: { data: subscriptionOf() } };
  }
  return errorOf(404, 'not_found');
}

/** A notification as Paddle posts it, signed now with the destination's secret. */
export function notificationOf(
  type: string,
  data: Readonly<Record<string, unknown>> = subscriptionOf({ management_urls: undefined }),
  secret = KEYS.webhookSecret,
): PaymentNotification {
  const seconds = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ event_id: 'evt_1', event_type: type, occurred_at: START, data });
  const signature = createHmac('sha256', secret).update(`${seconds}:${body}`).digest('hex');
  return { headers: { 'Paddle-Signature': `ts=${seconds};h1=${signature}` }, body };
}
