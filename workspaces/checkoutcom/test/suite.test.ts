import { PaymentCheckoutcom } from '@leyyo/payment-checkoutcom';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import {
  answerOf,
  CAPTURED,
  CUSTOMER,
  DISPUTED,
  errorOf,
  KEYS,
  notificationOf,
} from './checkoutcom-api.ts';

/** Checkout.com's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: { status: 401 },
  quota: errorOf(429),
  timeout: 'hang',
  declined: errorOf(402),
  rejected: errorOf(422, ['payment_source_required']),
  conflict: errorOf(409),
  'not-found': { status: 404 },
  provider: errorOf(500),
  unavailable: errorOf(502),
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of Checkout.com's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentCheckoutcom.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    customer: CUSTOMER,
    // A token of Checkout.com's test cards, made by Frames in the browser.
    paymentMethod: 'tok_velotest',
    paymentId: 'pay_1',
    // The Hosted Payments Page has no expiry.
    refuses: ['expires-at'],
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => notificationOf(CAPTURED),
    // A dispute the fake asks evidence for; text evidence is enough to contest it.
    disputeId: 'dsp_1',
    disputeNotification: () => notificationOf(DISPUTED),
  };
});
