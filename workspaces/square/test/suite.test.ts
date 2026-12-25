import { PaymentSquare } from '@leyyo/payment-square';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, DISPUTED, errorOf, KEYS, notificationOf, UPDATED } from './square-api.ts';

/** Square's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf(401, 'AUTHENTICATION_ERROR', 'UNAUTHORIZED'),
  quota: errorOf(429, 'RATE_LIMIT_ERROR', 'RATE_LIMITED'),
  timeout: 'hang',
  declined: errorOf(400, 'PAYMENT_METHOD_ERROR', 'CARD_DECLINED'),
  rejected: errorOf(400, 'INVALID_REQUEST_ERROR', 'BAD_REQUEST'),
  conflict: errorOf(400, 'INVALID_REQUEST_ERROR', 'IDEMPOTENCY_KEY_REUSED'),
  'not-found': errorOf(404, 'INVALID_REQUEST_ERROR', 'NOT_FOUND'),
  provider: errorOf(500, 'API_ERROR', 'INTERNAL_SERVER_ERROR'),
  unavailable: errorOf(503, 'API_ERROR', 'SERVICE_UNAVAILABLE'),
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of Square's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentSquare.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    // The source id of Square's sandbox for a card that is accepted.
    paymentMethod: 'cnon:card-nonce-ok',
    paymentId: 'P1',
    // A link has no cancel page, expiry or locale.
    refuses: ['cancel-url', 'expires-at', 'locale'],
    // A payment keeps no metadata; the order of a payment link does.
    createRefuses: ['metadata'],
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => notificationOf(UPDATED),
    // A dispute of the fake; Square takes both answers. The sandbox token saves as a card too.
    disputeId: 'D1',
    disputeNotification: () => notificationOf(DISPUTED),
  };
});
