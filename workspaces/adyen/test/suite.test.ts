import { PaymentAdyen } from '@leyyo/payment-adyen';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, CARD, errorOf, itemOf, KEYS, notificationOf } from './adyen-api.ts';

/** Adyen's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf(401, 'security', '000'),
  quota: errorOf(429),
  timeout: 'hang',
  declined: errorOf(402),
  rejected: errorOf(422, 'validation', '130'),
  conflict: errorOf(409),
  'not-found': errorOf(404),
  provider: errorOf(500, 'internal'),
  unavailable: errorOf(503, 'internal'),
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of Adyen's Checkout API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentAdyen.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    paymentMethod: CARD,
    // Adyen keeps no customers: methods are stored under the merchant's own id of the customer,
    // the `customer.id` of the suite's payments.
    methodOwner: 'C-1',
    methodOwnerOnSave: true,
    sellers: ['BA00000000000000000000001', 'BA00000000000000000000002'],
    // Adyen's captures and refunds always carry their amount.
    explicitAmounts: true,
    // Hosted Checkout and the payments come back to the return URL only.
    refuses: ['cancel-url'],
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => notificationOf(),
    disputeNotification: () =>
      notificationOf([
        itemOf({ eventCode: 'CHARGEBACK', pspReference: 'DSP1', originalReference: 'PSP1' }),
      ]),
    // Adyen signs fields of the items, not the body: a changed amount breaks the signature.
    tampered: () => {
      const valid = notificationOf();
      return { ...valid, body: String(valid.body).replace('"value":1050', '"value":1') };
    },
  };
});
