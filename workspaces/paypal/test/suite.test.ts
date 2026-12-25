import { PaymentPaypal } from '@leyyo/payment-paypal';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import {
  answerOf,
  CAPTURED,
  DISPUTE_ID,
  DISPUTED,
  errorOf,
  KEYS,
  notificationOf,
  ORDER_ID,
  SELLER,
  SETUP_CARD,
  VAULT_CUSTOMER,
} from './paypal-api.ts';

/** PayPal's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf(401, 'AUTHENTICATION_FAILURE'),
  quota: errorOf(429, 'RATE_LIMIT_REACHED'),
  timeout: 'hang',
  declined: errorOf(422, 'UNPROCESSABLE_ENTITY', 'INSTRUMENT_DECLINED'),
  rejected: errorOf(422, 'UNPROCESSABLE_ENTITY', 'ORDER_NOT_APPROVED'),
  conflict: errorOf(409, 'RESOURCE_CONFLICT'),
  'not-found': errorOf(404, 'RESOURCE_NOT_FOUND', 'INVALID_RESOURCE_ID'),
  provider: errorOf(500, 'INTERNAL_SERVER_ERROR'),
  unavailable: errorOf(503, 'SERVICE_UNAVAILABLE'),
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of PayPal's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentPaypal.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  // The token first, so a failure the suite asks for meets the call, not the token.
  await payment.get(ORDER_ID);
  // A saved method of the vault, for `create`: PayPal pays an order on the server only with one.
  const saved = await payment.saveMethod({ paymentMethod: SETUP_CARD });
  return {
    payment,
    paymentId: ORDER_ID,
    paymentMethod: saved.id,
    methodToken: SETUP_CARD,
    methodOwner: VAULT_CUSTOMER,
    disputeId: DISPUTE_ID,
    sellers: [SELLER],
    // Contesting a claim needs documents; only `accept` goes through the driver.
    disputeActions: ['accept'],
    disputeNotification: () => notificationOf(DISPUTED),
    // PayPal keeps no metadata on an order, and an order has no expiry of its own.
    refuses: ['metadata', 'expires-at'],
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => notificationOf(CAPTURED),
  };
});
