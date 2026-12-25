import { PaymentWechatpay } from '@leyyo/payment-wechatpay';
import { paymentSuite, type PaymentSuiteFailure } from '@leyyo/payment-testing';
import { attachFetch, useFakeApi, type FakeAnswer } from './fake-api.ts';
import { answerOf, errorOf, KEYS, notificationOf } from './wechatpay-api.ts';

/** WeChat Pay's answer for each failure the suite asks for. */
const FAILURES: Readonly<Record<PaymentSuiteFailure, FakeAnswer>> = {
  authentication: errorOf(401, 'SIGN_ERROR'),
  quota: errorOf(429, 'FREQUENCY_LIMITED'),
  timeout: 'hang',
  declined: errorOf(400, 'USER_ACCOUNT_ABNORMAL'),
  rejected: errorOf(400, 'PARAM_ERROR'),
  conflict: errorOf(400, 'OUT_TRADE_NO_USED'),
  'not-found': errorOf(404, 'ORDER_NOT_EXIST'),
  provider: errorOf(500, 'SYSTEM_ERROR'),
  unavailable: errorOf(503, 'BANK_ERROR'),
};

const api = useFakeApi(answerOf);

// The behaviour of every driver, against a fake of WeChat Pay's API v3; H5, whose page is https.
paymentSuite(1, async () => {
  attachFetch();
  const payment = PaymentWechatpay.create('suite')
    .configure({ ...KEYS, baseUrl: api.url(), mode: 'h5', callTimeoutMs: 1000 })
    .attach();
  await payment.connect();
  return {
    payment,
    currency: 'CNY',
    customer: { id: 'C-1', ip: '203.0.113.10' },
    paymentId: 'R-1001',
    refuses: ['cancel-url'],
    failNext: (failure) => {
      api.next.push(FAILURES[failure]);
      return true;
    },
    calls: () => api.requests().length,
    sent: () => api.requests().map((r) => JSON.stringify([r.path, r.headers, r.body])),
    notification: () => notificationOf(),
  };
});
