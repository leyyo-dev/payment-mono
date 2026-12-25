import { PaymentPaddle } from '@leyyo/payment-paddle';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, COMPLETED, errorOf, KEYS, notificationOf } from './paddle-api.ts';

/** Paddle's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf(401, 'authentication_malformed'),
  quota: errorOf(429, 'too_many_requests'),
  timeout: 'hang',
  declined: errorOf(402, 'payment_failed'),
  rejected: errorOf(400, 'transaction_immutable'),
  conflict: errorOf(409, 'conflict'),
  'not-found': errorOf(404, 'not_found'),
  provider: errorOf(500, 'internal_error'),
  unavailable: errorOf(503, 'service_unavailable'),
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of Paddle's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentPaddle.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    paymentId: 'txn_1',
    // Paddle Checkout has no cancel page and no expiry of a transaction.
    refuses: ['cancel-url', 'expires-at'],
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => notificationOf(COMPLETED),
    disputeNotification: () =>
      notificationOf({
        event_id: 'evt_3',
        event_type: 'adjustment.created',
        data: { id: 'adj_2', action: 'chargeback', transaction_id: 'txn_1' },
      }),
  };
});
