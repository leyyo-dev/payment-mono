import { PaymentStripe } from '@leyyo/payment-stripe';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import {
  answerOf,
  DISPUTED,
  errorOf,
  KEYS,
  notificationOf,
  SELLERS,
  StripeMoney,
  SUCCEEDED,
} from './stripe-api.ts';

/** Stripe's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf(401, 'invalid_request_error'),
  quota: errorOf(429, 'invalid_request_error', 'rate_limit'),
  timeout: 'hang',
  declined: errorOf(402, 'card_error', 'card_declined'),
  rejected: errorOf(400, 'invalid_request_error', 'payment_intent_unexpected_state'),
  conflict: errorOf(400, 'idempotency_error'),
  'not-found': errorOf(404, 'invalid_request_error', 'resource_missing'),
  provider: errorOf(500, 'api_error'),
  unavailable: errorOf(503, 'api_error'),
};

/** The payment of several sellers. */
const SPLIT = 'pi_split';
const money = new StripeMoney();
const api = useFakeApi((request) => {
  if (request.path.startsWith('/v1/transfers') || request.query.get('payment_intent') === SPLIT) {
    return money.answerOf(request) ?? answerOf(request, api.delivered);
  }
  return request.path.startsWith(`/v1/payment_intents/${SPLIT}`)
    ? money.intentOf(SPLIT)
    : answerOf(request, api.delivered);
});

// The behaviour of every driver, against a fake of Stripe's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentStripe.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    paymentMethod: 'pm_card_visa',
    paymentId: 'pi_1',
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => notificationOf(SUCCEEDED),
    disputeId: 'dp_1',
    sellers: SELLERS,
    heldSplit: { paymentId: SPLIT, seller: SELLERS[0] },
    disputeNotification: () => notificationOf(DISPUTED),
  };
});
