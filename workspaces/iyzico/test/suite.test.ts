import { PaymentIyzico } from '@leyyo/payment-iyzico';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, CUSTOMER, errorOf, KEYS, SELLERS, SPLIT_ID, webhookOf } from './iyzico-api.ts';

/** iyzico's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf('1000'),
  quota: { status: 429, body: {} },
  timeout: 'hang',
  declined: errorOf('10051', 'NOT_SUFFICIENT_FUNDS'),
  rejected: errorOf('11'),
  conflict: { status: 409, body: {} },
  'not-found': errorOf('5086'),
  provider: errorOf('1'),
  unavailable: { status: 503, body: {} },
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of iyzico's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentIyzico.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    currency: 'TRY',
    customer: CUSTOMER,
    paymentId: '1',
    sellers: [SELLERS[0], SELLERS[1]],
    heldSplit: { paymentId: String(SPLIT_ID), seller: SELLERS[0] },
    refuses: ['metadata', 'cancel-url', 'expires-at'],
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => webhookOf(),
    // Only the signed fields count: another status with the same signature.
    tampered: () => {
      const { headers, body } = webhookOf();
      return { headers, body: String(body).replace('"SUCCESS"', '"FAILURE"') };
    },
  };
});
