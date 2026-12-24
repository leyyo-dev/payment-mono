import { BillingStripe } from '@leyyo/billing-stripe';
import { billingSuite, type BillingSuiteFailure } from '@leyyo/payment-testing/billing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, errorOf, KEYS, notificationOf, SUBSCRIPTION } from './stripe-api.ts';

/** Stripe's answer for each failure the suite asks for; none it does not have. */
const FAILURES: Readonly<Partial<Record<BillingSuiteFailure, FakeAnswer>>> = {
  authentication: errorOf(401, 'invalid_request_error'),
  quota: errorOf(429, 'invalid_request_error', 'rate_limit'),
  timeout: 'hang',
  declined: errorOf(402, 'card_error', 'card_declined'),
  rejected: errorOf(400, 'invalid_request_error', 'parameter_invalid_empty'),
  conflict: errorOf(400, 'idempotency_error'),
  'not-found': errorOf(404, 'invalid_request_error', 'resource_missing'),
  provider: errorOf(500, 'api_error'),
  unavailable: errorOf(503, 'api_error'),
};

const api = useFakeApi((request) => answerOf(request));

// The behaviour of every driver, against a fake of Stripe's API.
billingSuite(1, async () => {
  attachFetch();
  const billing = BillingStripe.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await billing.connect();
  return {
    billing,
    customerId: 'cus_velo',
    subscriptionId: SUBSCRIPTION,
    items: [{ priceId: 'price_pro' }],
    changed: [{ priceId: 'price_team', quantity: 2 }],
    returnUrl: 'https://velo.example/done',
    notification: () => notificationOf('customer.subscription.updated'),
    failNext: (failure) => {
      const answer = FAILURES[failure];
      if (answer === undefined) {
        return false;
      }
      api.next.push(answer);
      return true;
    },
    calls: () => api.requests().length,
  };
});
