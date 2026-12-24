import { createHmac } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up, in the test mode's form. */
export const KEYS = {
  secretKey: 'sk_test_velo',
  webhookSecret: 'whsec_velo',
};

/** The subscription the fake knows. */
export const SUBSCRIPTION = 'sub_velo';

/** The start and the end of its period, in seconds. */
export const START = 1766484000;
export const END = 1769162400;

/** The form of a request of the fake. */
export function formOf(request: TestHttpRequest | undefined): Readonly<Record<string, string>> {
  return Object.fromEntries(new URLSearchParams(request?.text));
}

/** An item as Stripe answers it. */
export function itemOf(id: string, price: string, quantity?: number): Readonly<object> {
  return {
    id,
    ...(quantity === undefined ? {} : { quantity }),
    current_period_start: START,
    current_period_end: END,
    price: {
      id: price,
      unit_amount: 1050,
      currency: 'eur',
      recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    },
  };
}

/** A Subscription as Stripe answers it. */
export function subscriptionOf(
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    id: SUBSCRIPTION,
    object: 'subscription',
    status: 'active',
    customer: 'cus_velo',
    currency: 'eur',
    items: { object: 'list', data: [itemOf('si_1', 'price_pro', 3)] },
    trial_end: null,
    cancel_at: null,
    cancel_at_period_end: false,
    canceled_at: null,
    created: START,
    metadata: { reference: 'S-1001' },
    latest_invoice: { id: 'in_1', hosted_invoice_url: 'https://invoice.stripe.com/i/in_1' },
    ...extra,
  };
}

/** An Invoice as Stripe answers it. */
export function invoiceOf(
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    id: 'in_1',
    object: 'invoice',
    number: 'VELO-0001',
    status: 'paid',
    total: 3150,
    currency: 'eur',
    created: START,
    customer: 'cus_velo',
    hosted_invoice_url: 'https://invoice.stripe.com/i/in_1',
    invoice_pdf: 'https://pay.stripe.com/invoice/in_1/pdf',
    status_transitions: { paid_at: START + 5 },
    parent: {
      type: 'subscription_details',
      subscription_details: { subscription: SUBSCRIPTION, metadata: { reference: 'S-1001' } },
    },
    ...extra,
  };
}

/** Stripe's error answer. */
export function errorOf(status: number, type: string, code?: string): TestHttpReply {
  return { status, body: { error: { type, code, message: 'fake' } } };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest): TestHttpReply {
  const { method } = request;
  const path = request.path.split('?')[0] ?? '';
  if (path === '/v1/checkout/sessions') {
    return {
      status: 200,
      body: { id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1', expires_at: END },
    };
  }
  if (path === '/v1/billing/meter_events') {
    return { status: 200, body: { object: 'billing.meter_event' } };
  }
  if (path === '/v1/billing_portal/sessions') {
    return { status: 200, body: { id: 'bps_1', url: 'https://billing.stripe.com/p/session/1' } };
  }
  if (path === '/v1/invoices') {
    return { status: 200, body: { data: [invoiceOf()], has_more: false } };
  }
  if (path === '/v1/subscriptions' && method === 'GET') {
    return { status: 200, body: { data: [subscriptionOf()], has_more: false } };
  }
  if (path === '/v1/subscriptions') {
    return { status: 200, body: subscriptionOf() };
  }
  if (path.startsWith(`/v1/subscriptions/${SUBSCRIPTION}`)) {
    return {
      status: 200,
      body: subscriptionOf(method === 'DELETE' ? { status: 'canceled', canceled_at: END } : {}),
    };
  }
  return errorOf(404, 'invalid_request_error', 'resource_missing');
}

/** A webhook as Stripe posts it, signed now with the endpoint's secret. */
export function notificationOf(
  type: string,
  object: Readonly<Record<string, unknown>> = subscriptionOf(),
  secret = KEYS.webhookSecret,
): PaymentNotification {
  const seconds = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({
    id: 'evt_1',
    object: 'event',
    type,
    created: START,
    data: { object },
  });
  const signature = createHmac('sha256', secret).update(`${seconds}.${body}`).digest('hex');
  return { headers: { 'Stripe-Signature': `t=${seconds},v1=${signature}` }, body };
}
