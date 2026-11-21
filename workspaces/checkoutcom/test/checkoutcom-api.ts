import { createHmac } from 'node:crypto';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
import type { PaymentNotification } from '@leyyo/payment';

/** The keys of the tests: made up, in the sandbox's form. */
export const KEYS = {
  secretKey: 'sk_sbox_velo',
  processingChannelId: 'pc_velo',
  webhookSecret: 'velo-signature-key',
};

/** A customer with the billing country the Hosted Payments Page needs. */
export const CUSTOMER = {
  email: 'rider@velo.example',
  name: 'Deniz Rider',
  address: { line: '1 Example Street', city: 'London', country: 'GB' },
};

/** A payment as Checkout.com answers it. */
export function paymentOf(
  id: string,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    status: 200,
    body: {
      id,
      status,
      amount: 1050,
      currency: 'EUR',
      reference: 'R-1001',
      approved: status !== 'Declined',
      balances: { total_captured: 0, total_refunded: 0, available_to_refund: 1050 },
      ...extra,
    },
  };
}

/** Checkout.com's error answer: `{ request_id, error_type, error_codes }`. */
export function errorOf(status: number, codes: readonly string[] = []): TestHttpReply {
  return {
    status,
    body: { request_id: 'req_1', error_type: 'request_invalid', error_codes: codes },
  };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path, method } = request;
  if (path === '/hosted-payments') {
    const id = `hpp_${String(count)}`;
    return {
      status: 201,
      body: { id, _links: { redirect: { href: `https://pay.sandbox.checkout.com/page/${id}` } } },
    };
  }
  if (path === '/payments') {
    const body = request.body as { capture?: boolean };
    return {
      ...paymentOf(`pay_${String(count)}`, body.capture === false ? 'Authorized' : 'Captured'),
      status: 201,
    };
  }
  if (method === 'POST') {
    return { status: 202, body: { action_id: `act_${String(count)}`, reference: 'R-1001' } };
  }
  const id = /^\/payments\/([^/]+)$/.exec(path)?.[1] ?? 'pay_0';
  return paymentOf(id, 'Captured', {
    balances: { total_captured: 1050, total_refunded: 0, available_to_refund: 1050 },
  });
}

/** A webhook as Checkout.com sends it: the event and `Cko-Signature`, hex. */
export function notificationOf(
  event: Readonly<Record<string, unknown>>,
  secret = KEYS.webhookSecret,
): PaymentNotification {
  const body = JSON.stringify(event);
  const signature = createHmac('sha256', secret).update(body).digest('hex');
  return { headers: { 'Cko-Signature': signature, 'content-type': 'application/json' }, body };
}

/** An event of a captured payment. */
export const CAPTURED = {
  id: 'evt_1',
  type: 'payment_captured',
  created_on: '2026-11-21T10:00:00Z',
  data: { id: 'pay_1', action_id: 'act_1', amount: 1050, currency: 'EUR', reference: 'R-1001' },
};
