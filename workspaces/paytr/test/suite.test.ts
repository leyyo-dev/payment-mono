import { PaymentPaytr } from '@leyyo/payment-paytr';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, CUSTOMER, errorOf, KEYS, notificationOf } from './paytr-api.ts';

/** PayTR's answer for each failure the suite asks for; `undefined` for one PayTR has not. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer | undefined>> = {
  authentication: errorOf('003'),
  quota: { status: 429, body: 'busy' },
  timeout: 'hang',
  declined: undefined,
  rejected: { status: 400, body: 'bad request' },
  conflict: undefined,
  'not-found': errorOf('004'),
  provider: { status: 500, body: 'error' },
  unavailable: { status: 503, body: 'down' },
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of PayTR's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentPaytr.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), testMode: true, callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    currency: 'TRY',
    customer: CUSTOMER,
    // PayTR takes only letters and digits as merchant_oid.
    reference: () => `R${String(Date.now())}`,
    paymentId: 'R1001',
    refuses: ['metadata'],
    failNext: (failure) => {
      const answer = FAILURES[failure];
      if (answer === undefined) {
        return false;
      }
      api.next.push(answer);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => notificationOf(),
    // Only the hashed fields count: another total with the same hash.
    tampered: () => {
      const { headers, body } = notificationOf();
      return { headers, body: String(body).replace('total_amount=1050', 'total_amount=2050') };
    },
  };
});
