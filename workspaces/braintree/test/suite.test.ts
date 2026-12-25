import { PaymentBraintree } from '@leyyo/payment-braintree';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import {
  answerOf,
  DISPUTE_ID,
  disputeXmlOf,
  errorOf,
  KEYS,
  notificationOf,
  TRANSACTION_ID,
} from './braintree-api.ts';

/** Braintree's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf('AUTHENTICATION'),
  quota: errorOf('RESOURCE_LIMIT'),
  timeout: 'hang',
  declined: errorOf('VALIDATION', '2000'),
  rejected: errorOf('VALIDATION', '91506'),
  // The GraphQL API has no class for a conflict.
  conflict: { status: 409, body: 'conflict' },
  'not-found': errorOf('NOT_FOUND'),
  provider: errorOf('INTERNAL'),
  unavailable: errorOf('SERVICE_AVAILABILITY'),
};

const api = useFakeApi((request) => answerOf(request, api.delivered));

// The behaviour of every driver, against a fake of Braintree's GraphQL API.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentBraintree.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    // A nonce of Braintree's sandbox for a valid card.
    paymentMethod: 'fake-valid-nonce',
    paymentId: TRANSACTION_ID,
    // Custom fields must be made in the Control Panel before a transaction takes them.
    refuses: ['metadata'],
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => notificationOf(),
    disputeId: DISPUTE_ID,
    disputeNotification: () => notificationOf(disputeXmlOf('dispute_opened', 'open')),
    // A nonce of Braintree's sandbox; the fake answers a vaulted card for it.
    methodToken: 'fake-valid-nonce',
  };
});
