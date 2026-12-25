import { PaymentRazorpay } from '@leyyo/payment-razorpay';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, CAPTURED, DISPUTED, errorOf, KEYS, notificationOf } from './razorpay-api.ts';

/** Razorpay's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf(401, 'Authentication failed'),
  quota: errorOf(429, 'Too many requests'),
  timeout: 'hang',
  declined: errorOf(400, 'Payment failed'),
  rejected: errorOf(400, 'This payment has already been captured'),
  conflict: errorOf(409, 'Request in progress'),
  'not-found': errorOf(400, 'The id provided does not exist'),
  provider: errorOf(500, 'Server error'),
  unavailable: errorOf(503, 'Service unavailable'),
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of Razorpay's API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentRazorpay.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    currency: 'INR',
    paymentId: 'pay_1',
    // A Payment Link has no cancel page.
    refuses: ['cancel-url'],
    failNext: (failure) => {
      // Razorpay answers a decline as a failed payment, not as an error of a call.
      if (failure === 'declined') {
        return false;
      }
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => notificationOf(CAPTURED),
    disputeId: 'disp_1',
    // A contest needs an uploaded document, so only `accept` is given.
    disputeActions: ['accept'],
    disputeNotification: () => notificationOf(DISPUTED),
  };
});
