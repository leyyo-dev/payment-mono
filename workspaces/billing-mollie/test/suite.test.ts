import { BillingMollie } from '@leyyo/billing-mollie';
import { billingSuite, type BillingSuiteFailure } from '@leyyo/payment-testing/billing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, errorOf, KEYS, notificationOf, PLAN } from './mollie-api.ts';

/** Mollie's answer for each failure the suite asks for; none it does not have. */
const FAILURES: Readonly<Partial<Record<BillingSuiteFailure, FakeAnswer>>> = {
  authentication: errorOf(401),
  quota: errorOf(429),
  timeout: 'hang',
  rejected: errorOf(422),
  conflict: errorOf(409),
  'not-found': errorOf(404),
  provider: errorOf(500),
  unavailable: errorOf(503),
};

const api = useFakeApi((request) => answerOf(request));

// The behaviour of every driver, against a fake of Mollie's API.
billingSuite(1, async () => {
  attachFetch();
  const billing = BillingMollie.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), callTimeoutMs: 1000 })
    .attach();
  await billing.connect();
  return {
    billing,
    customerId: 'cst_velo',
    subscriptionId: 'cst_velo:sub_velo',
    items: [{ plan: PLAN }],
    changed: [{ plan: { ...PLAN, amount: { value: 1550, currency: 'EUR' } } }],
    notification: () => notificationOf('tr_paid'),
    tampered: () => notificationOf('tr_unknown'),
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
