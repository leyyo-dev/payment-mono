import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import { createHmac } from 'node:crypto';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up, in the test mode's form. */
export const KEYS = {
  keyId: 'rzp_test_velo',
  keySecret: 'velo-secret',
  webhookSecret: 'velo-webhook',
};

/** A Payment as Razorpay answers it. */
export function paymentOf(
  id: string,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    status: 200,
    body: {
      id,
      entity: 'payment',
      amount: 1050,
      currency: 'INR',
      status,
      captured: status === 'captured',
      amount_refunded: 0,
      refund_status: null,
      notes: { reference: 'R-1001' },
      error_code: null,
      error_reason: null,
      ...extra,
    },
  };
}

/** Razorpay's error answer: `{ error: { code, description } }`. */
export function errorOf(status: number, description = 'fake'): TestHttpReply {
  return {
    status,
    body: { error: { code: 'BAD_REQUEST_ERROR', description, source: 'business' } },
  };
}

/** A Dispute as Razorpay answers it. */
export function disputeOf(
  id: string,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    status: 200,
    body: {
      id,
      entity: 'dispute',
      payment_id: 'pay_1',
      amount: 1050,
      currency: 'INR',
      amount_deducted: status === 'lost' ? 1050 : 0,
      reason_code: 'goods_or_services_not_received_or_partially_received',
      respond_by: 1_800_000_000,
      status,
      phase: 'chargeback',
      created_at: 1_700_000_000,
      ...extra,
    },
  };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path } = request;
  const dispute = /^\/v1\/disputes\/([^/]+)(\/accept)?$/.exec(path);
  if (dispute !== null) {
    // An accepted Dispute is lost at once.
    return disputeOf(dispute[1] ?? 'disp_0', dispute[2] === undefined ? 'open' : 'lost');
  }
  if (path === '/v1/payment_links') {
    return {
      status: 200,
      body: {
        id: `plink_${String(count)}`,
        short_url: `https://rzp.io/i/velo${String(count)}`,
        status: 'created',
        expire_by: Math.floor(Date.now() / 1000) + 3600,
      },
    };
  }
  const id = /^\/v1\/payments\/([^/]+)/.exec(path)?.[1] ?? 'pay_0';
  if (path.endsWith('/refunds')) {
    return { status: 200, body: { entity: 'collection', count: 0, items: [] } };
  }
  if (path.endsWith('/refund')) {
    const body = request.body as { amount?: number } | undefined;
    return {
      status: 200,
      body: {
        id: `rfnd_${String(count)}`,
        entity: 'refund',
        payment_id: id,
        amount: body?.amount ?? 1050,
        currency: 'INR',
        status: 'processed',
      },
    };
  }
  if (path.endsWith('/capture')) {
    return paymentOf(id, 'captured');
  }
  return paymentOf(id, 'authorized');
}

/** A webhook as Razorpay sends it: the hex HMAC-SHA256 of the body. */
export function notificationOf(
  event: Readonly<Record<string, unknown>>,
  secret = KEYS.webhookSecret,
): PaymentNotification {
  const body = JSON.stringify(event);
  const signature = createHmac('sha256', secret).update(body).digest('hex');
  return {
    headers: { 'X-Razorpay-Signature': signature, 'x-razorpay-event-id': 'evt_velo_1' },
    body,
  };
}

/** An event of a captured payment. */
export const CAPTURED = {
  entity: 'event',
  account_id: 'acc_velo',
  event: 'payment.captured',
  contains: ['payment'],
  payload: {
    payment: {
      entity: {
        id: 'pay_1',
        entity: 'payment',
        amount: 1050,
        currency: 'INR',
        status: 'captured',
        captured: true,
        amount_refunded: 0,
        notes: { reference: 'R-1001' },
      },
    },
  },
  created_at: 1_700_000_000,
};

/** An event of a Dispute raised against a captured payment. */
export const DISPUTED = {
  entity: 'event',
  account_id: 'acc_velo',
  event: 'payment.dispute.created',
  contains: ['payment', 'dispute'],
  payload: {
    payment: CAPTURED.payload.payment,
    dispute: {
      entity: {
        id: 'disp_1',
        entity: 'dispute',
        payment_id: 'pay_1',
        amount: 390,
        currency: 'INR',
        amount_deducted: 0,
        reason_code: 'goods_or_services_not_received_or_partially_received',
        respond_by: 1_800_000_000,
        status: 'open',
        phase: 'chargeback',
        created_at: 1_700_000_100,
      },
    },
  },
  created_at: 1_700_000_100,
};
