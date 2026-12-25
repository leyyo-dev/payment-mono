import { PaymentMercadopago } from '@leyyo/payment-mercadopago';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, errorOf, KEYS, notificationOf } from './mercadopago-api.ts';

/** Mercado Pago's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf(401, 'unauthorized'),
  quota: errorOf(429, 'too_many_requests'),
  timeout: 'hang',
  declined: errorOf(402, 'payment_required'),
  rejected: errorOf(400, 'bad_request'),
  conflict: errorOf(409, 'conflict'),
  'not-found': errorOf(404, 'not_found'),
  provider: errorOf(500, 'internal_error'),
  unavailable: errorOf(503, 'service_unavailable'),
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of Mercado Pago's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentMercadopago.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    currency: 'BRL',
    paymentMethod: 'visa:velotesttoken',
    // A card is saved from the card token alone, and paid with a new token of the card form.
    methodToken: 'velotesttoken',
    savedPaymentMethod: () => 'master:velosavedtoken',
    paymentId: '1001',
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => notificationOf('1001'),
    // Only `data.id` is signed (with the request id and the time), so the tampered one names
    // another payment.
    tampered: () => {
      const valid = notificationOf('1001');
      return { ...valid, body: String(valid.body).replace('"1001"', '"1002"') };
    },
  };
});
