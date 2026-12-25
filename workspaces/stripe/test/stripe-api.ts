import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import { strict as assert } from 'node:assert';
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

/** A Dispute as Stripe answers it. */
export function disputeOf(
  id: string,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    status: 200,
    body: {
      id,
      object: 'dispute',
      amount: 1050,
      currency: 'eur',
      charge: 'ch_1',
      payment_intent: 'pi_1',
      reason: 'fraudulent',
      status,
      evidence_details: { due_by: 1_800_000_000, has_evidence: false, submission_count: 0 },
      ...extra,
    },
  };
}

/** A PaymentMethod of a card as Stripe answers it, with more than the driver may read. */
export function methodOf(id: string, customer: string | null): Readonly<Record<string, unknown>> {
  return {
    id,
    object: 'payment_method',
    type: 'card',
    customer,
    billing_details: { name: 'Deniz Rider', email: 'rider@velo.example' },
    card: { brand: 'visa', last4: '4242', exp_month: 8, exp_year: 2030, fingerprint: 'fp_x' },
  };
}

/** The answers of the disputes, the customers and the saved methods; `undefined` for the rest. */
function savedOf(request: TestHttpRequest, count: number): TestHttpReply | undefined {
  const { path, method } = request;
  const dispute = /^\/v1\/disputes\/([^/]+)(\/close)?$/.exec(path);
  if (dispute?.[1] !== undefined) {
    const status =
      method === 'GET' ? 'needs_response' : dispute[2] === undefined ? 'under_review' : 'lost';
    return disputeOf(dispute[1], status);
  }
  if (path === '/v1/customers') {
    const reference = formOf(request)['metadata[reference]'];
    return {
      status: 200,
      body: {
        id: `cus_${String(count)}`,
        object: 'customer',
        metadata: reference === undefined ? {} : { reference },
      },
    };
  }
  const customer = /^\/v1\/customers\/([^/]+)(\/payment_methods)?$/.exec(path);
  if (customer?.[1] !== undefined) {
    return customer[2] === undefined
      ? { status: 200, body: { id: customer[1], object: 'customer', deleted: true } }
      : {
          status: 200,
          body: { object: 'list', has_more: false, data: [methodOf('pm_card_visa', customer[1])] },
        };
  }
  const saved = /^\/v1\/payment_methods\/([^/]+)\/(attach|detach)$/.exec(path);
  if (saved?.[1] !== undefined) {
    return {
      status: 200,
      body: methodOf(
        saved[1],
        saved[2] === 'attach' ? (formOf(request)['customer'] ?? null) : null,
      ),
    };
  }
  return undefined;
}

/** The connected accounts the fake shares a payment among. */
export const SELLERS = ['acct_1Velo', 'acct_2Velo'] as const;

/** The transfers and the refunds of a payment of several sellers, as Stripe keeps them. */
export class StripeMoney {
  readonly transfers: Record<string, unknown>[] = [];
  readonly refunds: Record<string, unknown>[] = [];

  /** The payment `id`: 10.50, of which the sellers get 6.00 and 4.00. */
  intentOf(id: string, extra: Readonly<Record<string, unknown>> = {}): TestHttpReply {
    const refunded = this.refunds.reduce((sum, r) => sum + Number(r['amount']), 0);
    return intentOf(id, 'succeeded', {
      transfer_group: `group_${id}`,
      metadata: {
        reference: 'R-1001',
        [`split_${SELLERS[0]}`]: '600 S-1',
        [`split_${SELLERS[1]}`]: '400',
      },
      latest_charge: { id: `ch_${id}`, amount_captured: 1050, amount_refunded: refunded },
      ...extra,
    });
  }

  /** The answer of the calls that move money; `undefined` for the rest. */
  answerOf(request: TestHttpRequest): TestHttpReply | undefined {
    const { path } = request;
    const form = formOf(request);
    if (path === '/v1/transfers' && request.method === 'GET') {
      assert.match(request.query.get('transfer_group') ?? '', /^group_/);
      return { status: 200, body: { data: [...this.transfers].reverse(), has_more: false } };
    }
    if (path === '/v1/transfers') {
      const transfer = {
        id: `tr_${String(this.transfers.length + 1)}`,
        amount: Number(form['amount']),
        amount_reversed: 0,
        destination: form['destination'],
      };
      this.transfers.push(transfer);
      return { status: 200, body: transfer };
    }
    const reversed = /^\/v1\/transfers\/([^/]+)\/reversals$/.exec(path)?.[1];
    if (reversed !== undefined) {
      const transfer = this.transfers.find((t) => t['id'] === reversed) ?? {};
      transfer['amount_reversed'] = Number(transfer['amount_reversed']) + Number(form['amount']);
      return { status: 200, body: { id: 'trr_1', transfer: reversed } };
    }
    if (path === '/v1/refunds' && request.method === 'GET') {
      return { status: 200, body: { data: [...this.refunds].reverse(), has_more: false } };
    }
    if (path === '/v1/refunds') {
      const refund = {
        id: `re_${String(this.refunds.length + 1)}`,
        amount: Number(form['amount']),
        currency: 'eur',
        status: 'succeeded',
        payment_intent: form['payment_intent'],
        metadata: Object.fromEntries(
          Object.entries(form).flatMap(([k, v]) => {
            const key = /^metadata\[(.+)\]$/.exec(k)?.[1];
            return key === undefined ? [] : [[key, v]];
          }),
        ),
      };
      this.refunds.push(refund);
      return { status: 200, body: refund };
    }
    return undefined;
  }
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path } = request;
  const saved = savedOf(request, count);
  if (saved !== undefined) {
    return saved;
  }
  if (path === '/v1/checkout/sessions') {
    return sessionOf(count);
  }
  if (path === '/v1/refunds' && request.method === 'GET') {
    return { status: 200, body: { data: [], has_more: false } };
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

/** An event of a dispute that was opened. */
export const DISPUTED = {
  id: 'evt_2',
  object: 'event',
  type: 'charge.dispute.created',
  created: 1_700_000_100,
  data: {
    object: {
      id: 'dp_1',
      object: 'dispute',
      amount: 1050,
      currency: 'eur',
      charge: 'ch_1',
      payment_intent: 'pi_1',
      reason: 'fraudulent',
      status: 'needs_response',
    },
  },
};
