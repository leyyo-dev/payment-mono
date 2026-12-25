import { PaymentMollie } from '@leyyo/payment-mollie';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, errorOf, KEYS, PAID, signedOf } from './mollie-api.ts';

/** Mollie's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf(401, 'Unauthorized Request'),
  quota: errorOf(429, 'Too Many Requests'),
  timeout: 'hang',
  // Mollie answers a declined card as a payment that failed, never as an error.
  declined: errorOf(402, 'Payment Required'),
  rejected: errorOf(422, 'Unprocessable Entity'),
  conflict: errorOf(409, 'Conflict'),
  'not-found': errorOf(404, 'Not Found'),
  provider: errorOf(500, 'Internal Server Error'),
  unavailable: errorOf(503, 'Service Unavailable'),
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of Mollie's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentMollie.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    paymentMethod: 'tkn_velo',
    paymentId: 'tr_7UhSN1zuXS',
    // A payment's expiry is Mollie's, by its method.
    refuses: ['expires-at'],
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => signedOf(PAID),
  };
});
