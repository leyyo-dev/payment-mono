import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import { createHmac } from 'node:crypto';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up, in the test mode's form. */
export const KEYS = {
  secretKey: 'sk_test_velo',
  webhookSecret: 'whsec_velo',
};

/** The form of a request of the fake. */
export function formOf(request: TestHttpRequest): Readonly<Record<string, string>> {
  return Object.fromEntries(new URLSearchParams(request.text));
}

/** A PaymentIntent as Stripe answers it. */
export function intentOf(
  id: string,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    status: 200,
    body: {
      id,
      object: 'payment_intent',
      amount: 1050,
      amount_received: status === 'succeeded' ? 1050 : 0,
      currency: 'eur',
      status,
      client_secret: `${id}_secret_x`,
      metadata: { reference: 'R-1001' },
      next_action: null,
      last_payment_error: null,
      latest_charge: null,
      ...extra,
    },
  };
}

/** A Checkout Session as Stripe answers it. */
function sessionOf(count: number): TestHttpReply {
  return {
    status: 200,
    body: {
      id: `cs_test_${String(count)}`,
      object: 'checkout.session',
      url: `https://checkout.stripe.com/c/pay/cs_test_${String(count)}`,
      payment_intent: null,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    },
  };
}

/** A Refund as Stripe answers it. */
function refundOf(count: number, amount: number, paymentIntent: string): TestHttpReply {
  return {
    status: 200,
    body: {
      id: `re_${String(count)}`,
      object: 'refund',
      amount,
      currency: 'eur',
      status: 'succeeded',
      payment_intent: paymentIntent,
    },
  };
}

/** Stripe's error answer: `{ error: { type, code, message } }`. */
export function errorOf(status: number, type: string, code?: string): TestHttpReply {
  return {
    status,
    body: { error: { type, ...(code === undefined ? {} : { code }), message: 'fake' } },
  };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path } = request;
  if (path === '/v1/checkout/sessions') {
    return sessionOf(count);
  }
  if (path === '/v1/refunds') {
    const form = formOf(request);
    return refundOf(count, Number(form['amount'] ?? 1050), form['payment_intent'] ?? '');
  }
  const id = /^\/v1\/payment_intents\/([^/]+)/.exec(path)?.[1];
  if (id === undefined) {
    return intentOf(
      `pi_${String(count)}`,
      formOf(request)['confirm'] === 'true' ? 'succeeded' : 'requires_payment_method',
    );
  }
  if (path.endsWith('/capture')) {
    return intentOf(id, 'succeeded');
  }
  if (path.endsWith('/cancel')) {
    return intentOf(id, 'canceled');
  }
  return intentOf(id, 'requires_capture');
}

/** A webhook as Stripe sends it: the event, `Stripe-Signature` with `t` and `v1`. */
export function notificationOf(
  event: Readonly<Record<string, unknown>>,
  secret = KEYS.webhookSecret,
  timestamp = Math.floor(Date.now() / 1000),
): PaymentNotification {
  const body = JSON.stringify(event, null, 2);
  const v1 = createHmac('sha256', secret)
    .update(`${String(timestamp)}.${body}`)
    .digest('hex');
  return {
    headers: { 'Stripe-Signature': `t=${String(timestamp)},v1=${v1},v0=ignored` },
    body,
  };
}

/** An event of a PaymentIntent that succeeded. */
export const SUCCEEDED = {
  id: 'evt_1',
  object: 'event',
  type: 'payment_intent.succeeded',
  created: 1_700_000_000,
  data: {
    object: {
      id: 'pi_1',
      object: 'payment_intent',
      amount: 1050,
      amount_received: 1050,
      currency: 'eur',
      status: 'succeeded',
      metadata: { reference: 'R-1001' },
    },
  },
};
