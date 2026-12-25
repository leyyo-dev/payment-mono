import { PaymentAmazonpay } from '@leyyo/payment-amazonpay';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, CHARGE, DISPUTE, errorOf, KEYS, SESSION } from './amazonpay-api.ts';
import { ipnOf } from './sns.ts';

/** Amazon Pay's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf(403, 'InvalidRequestSignature'),
  quota: errorOf(429, 'TooManyRequests'),
  timeout: 'hang',
  declined: errorOf(400, 'HardDeclined'),
  rejected: errorOf(400, 'InvalidParameterValue'),
  conflict: errorOf(400, 'DuplicateIdempotencyKey'),
  'not-found': errorOf(404, 'ResourceNotFound'),
  provider: errorOf(500, 'InternalServerError'),
  unavailable: errorOf(503, 'ServiceUnavailable'),
};

const api = useFakeApi(answerOf);

// The behaviour of every driver, against a fake of Amazon Pay's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentAmazonpay.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), snsBaseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    currency: 'USD',
    paymentMethod: SESSION,
    paymentId: SESSION,
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    // No `sent`: `create` is a PATCH of a session, which Amazon Pay takes without a key.
    notification: () => ipnOf('CHARGE', CHARGE),
    // A dispute the fake waits for an answer to; a text is enough to contest it.
    disputeId: DISPUTE,
    // A space in the body still parses as the same JSON: change a signed field instead.
    tampered: () => {
      const { headers, body } = ipnOf('CHARGE', CHARGE);
      return { headers, body: String(body).replace('"m-1"', '"m-2"') };
    },
  };
});
