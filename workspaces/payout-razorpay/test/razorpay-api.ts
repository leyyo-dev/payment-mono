import { createHmac } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up, in the test mode's form. */
export const KEYS = {
  keyId: 'rzp_test_velo',
  keySecret: 'velo-secret',
  accountNumber: '7878780080316316',
  webhookSecret: 'velo-webhook',
};

/** The payout the fake knows. */
export const PAYOUT_ID = 'pout_00000000000001';

/** A payout as RazorpayX answers it. */
export function payoutOf(
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return {
    id: PAYOUT_ID,
    entity: 'payout',
    fund_account_id: 'fa_00000000000001',
    amount: 1000000,
    currency: 'INR',
    notes: {},
    fees: 0,
    tax: 0,
    status,
    utr: null,
    mode: 'IMPS',
    purpose: 'payout',
    reference_id: 'W-1001',
    narration: 'Velo rental share',
    batch_id: null,
    status_details: { description: 'fake', source: 'beneficiary_bank', reason: 'payout_processed' },
    created_at: 1766484000,
    fee_type: '',
    ...extra,
  };
}

/** Razorpay's error answer: `{ error: { code, description } }`. */
export function errorOf(status: number, description = 'fake'): TestHttpReply {
  return {
    status,
    body: {
      error: {
        code: 'BAD_REQUEST_ERROR',
        description,
        source: 'business',
        step: null,
        metadata: {},
      },
    },
  };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest): TestHttpReply {
  const { path, method } = request;
  if (path === '/v1/payouts' && method === 'POST') {
    const body = request.body as Readonly<Record<string, unknown>>;
    return {
      status: 200,
      body: payoutOf('processing', {
        amount: body['amount'],
        reference_id: body['reference_id'],
        status_details: null,
      }),
    };
  }
  if (path === '/v1/payouts') {
    return { status: 200, body: { entity: 'collection', count: 0, items: [] } };
  }
  if (path === `/v1/payouts/${PAYOUT_ID}`) {
    return {
      status: 200,
      body: payoutOf('processed', { fees: 590, tax: 90, utr: '523223155921' }),
    };
  }
  return errorOf(400, 'The id provided does not exist');
}

/** A webhook as Razorpay posts it: the event as JSON, signed with the webhook's secret. */
export function notificationOf(
  event: string,
  payload: Readonly<Record<string, unknown>>,
  secret = KEYS.webhookSecret,
): PaymentNotification {
  const body = JSON.stringify({
    entity: 'event',
    account_id: 'acc_velo',
    event,
    contains: Object.keys(payload),
    payload,
    created_at: 1766484010,
  });
  return {
    headers: {
      'X-Razorpay-Signature': createHmac('sha256', secret).update(body).digest('hex'),
      'X-Razorpay-Event-Id': 'evt_velo1',
    },
    body,
  };
}
