import { PaymentCraftgate } from '@leyyo/payment-craftgate';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, errorOf, KEYS, SPLIT_ID, STORED_CARD, webhookOf } from './craftgate-api.ts';

/** Craftgate's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf(401, '2'),
  quota: errorOf(429, '3'),
  timeout: 'hang',
  declined: errorOf(400, '10051', 'NOT_SUFFICIENT_FUNDS'),
  rejected: errorOf(400, '5'),
  conflict: errorOf(409, '6'),
  'not-found': errorOf(404, '7'),
  provider: errorOf(500, '8'),
  unavailable: errorOf(503, '9'),
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of Craftgate's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentCraftgate.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    currency: 'TRY',
    paymentMethod: STORED_CARD,
    paymentId: '1',
    sellers: ['11', '12'],
    heldSplit: { paymentId: String(SPLIT_ID), seller: '11' },
    refuses: ['metadata', 'locale', 'expires-at'],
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
