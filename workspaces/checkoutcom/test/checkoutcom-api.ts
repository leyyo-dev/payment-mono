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

/** A dispute as Checkout.com answers it (`GET /disputes/{id}`). */
export function disputeOf(
  id: string,
  status: string,
  extra: Readonly<Record<string, unknown>> = {},
): TestHttpReply {
  return {
    status: 200,
    body: {
      id,
      category: 'fraudulent',
      amount: 1050,
      currency: 'EUR',
      reason_code: '10.4',
      status,
      evidence_required_by: '2026-12-31T18:00:00Z',
      received_on: '2026-12-15T15:20:31Z',
      payment: { id: 'pay_1', amount: 1050, currency: 'EUR', method: 'VISA' },
      ...extra,
    },
  };
}

/** Where the disputes the fake was asked to answer stand; `evidence_required` before. */
const disputes = new Map<string, string>();

/** The Disputes API of the fake: a read, an accept, the evidence attached and submitted. */
function disputeAnswerOf(method: string, id: string, action: string | undefined): TestHttpReply {
  if (method === 'GET') {
    return disputeOf(id, disputes.get(id) ?? 'evidence_required');
  }
  if (method === 'POST') {
    disputes.set(id, action === 'accept' ? 'accepted' : 'evidence_under_review');
  }
  // An accept, a `PUT` and a `POST` of the evidence answer without a body.
  return { status: 204 };
}

/** How the fake answers every request: by the path. */
export function answerOf(request: TestHttpRequest, count: number): TestHttpReply {
  const { path, method } = request;
  const dispute = /^\/disputes\/([^/]+)(?:\/(accept|evidence))?$/.exec(path);
  if (dispute !== null) {
    return disputeAnswerOf(method, dispute[1] ?? 'dsp_0', dispute[2]);
  }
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

/** An event of a dispute that asks for evidence, with the `data` of Checkout.com's example. */
export const DISPUTED = {
  id: 'evt_2',
  type: 'dispute_evidence_required',
  created_on: '2026-12-15T15:20:32Z',
  data: {
    id: 'dsp_1',
    date: '2026-12-15T15:20:31Z',
    category: 'fraudulent',
    amount: 1050,
    currency: 'EUR',
    reason_code: '10.4',
    payment_id: 'pay_1',
    payment_action_id: 'act_1',
    payment_reference: 'R-1001',
    payment_method: 'VISA',
    evidence_required_by: '2026-12-31T18:00:00Z',
  },
};
