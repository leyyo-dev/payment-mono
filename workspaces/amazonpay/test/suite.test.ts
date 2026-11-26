import { PaymentAmazonpay } from '@leyyo/payment-amazonpay';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment/testing/suite';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, errorOf, KEYS, SESSION } from './amazonpay-api.ts';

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
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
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
  };
});
