import { BillingPaddle } from '@leyyo/billing-paddle';
import { billingSuite, type BillingSuiteFailure } from '@leyyo/payment-testing/billing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, errorOf, KEYS, notificationOf, SUBSCRIPTION } from './paddle-api.ts';

/** Paddle's answer for each failure the suite asks for; none it does not have. */
const FAILURES: Readonly<Partial<Record<BillingSuiteFailure, FakeAnswer>>> = {
  authentication: errorOf(403, 'forbidden'),
  quota: errorOf(429, 'too_many_requests'),
  timeout: 'hang',
  rejected: errorOf(400, 'bad_request'),
  conflict: errorOf(409, 'conflict'),
  'not-found': errorOf(404, 'not_found'),
  provider: errorOf(500, 'internal_error'),
  unavailable: errorOf(503, 'service_unavailable'),
};

const api = useFakeApi((request) => answerOf(request));

// The behaviour of every driver, against a fake of Paddle's API.
billingSuite(1, async () => {
  attachFetch();
  const billing = BillingPaddle.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await billing.connect();
  return {
    billing,
    customerId: 'ctm_velo',
    subscriptionId: SUBSCRIPTION,
    items: [{ priceId: 'pri_pro' }],
    changed: [{ priceId: 'pri_team', quantity: 2 }],
    notification: () => notificationOf('subscription.updated'),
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
