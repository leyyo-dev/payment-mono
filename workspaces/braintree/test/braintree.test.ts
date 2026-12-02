import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentDeclinedError,
  PaymentCurrencyMismatchError,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentOutcomeUnknownError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentRejectedError,
  PaymentUnavailableError,
  payments,
  type PaymentErrorClass,
} from '@leyyo/payment';
import {
  PAYMENT_BRAINTREE_BASE_URL,
  PAYMENT_BRAINTREE_CONFIG,
  PAYMENT_BRAINTREE_SANDBOX_URL,
  PaymentBraintree,
  PaymentBraintreeConfig,
  type PaymentBraintreeOptions,
} from '@leyyo/payment-braintree';
import { attachFetch, useFakeApi } from './fake-api.ts';
import { answerOf, callOf, errorOf, KEYS, TRANSACTION_ID, transactionOf } from './braintree-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A Braintree connection to the fake, open. */
async function connected(extra: Partial<PaymentBraintreeOptions> = {}): Promise<PaymentBraintree> {
  attachFetch();
  const payment = PaymentBraintree.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

/** The requests made since `before`. */
function since(before: number): ReturnType<typeof api.requests> {
  return api.requests().slice(before);
}

const ORDER = { amount: { value: 1050, currency: 'EUR' }, reference: 'R-1001' };

describe('requests', () => {
  test('[payment-t111] a charge: Basic of the key pair, the version, apiRequestKey, the order id', async () => {
    const before = api.requests().length;
    const payment = await connected({ merchantAccountId: 'velo_eur' });
    // One call at connect: the currency of the merchant account.
    const [account] = since(before);
    assert.equal(since(before).length, 1);
    assert.ok(account !== undefined);
    testMatch.same(callOf(account), {
      operation: 'Account',
      variables: { input: { merchantAccountId: { is: 'velo_eur' } } },
    });
    const made = await payment.create({
      ...ORDER,
      paymentMethod: 'fake-valid-nonce',
      idempotencyKey: 'order-1001',
    });
    const [, request] = since(before);
    assert.equal(request?.path, '/graphql');
    const basic = Buffer.from(`${KEYS.publicKey}:${KEYS.privateKey}`).toString('base64');
    assert.equal(request.headers.authorization, `Basic ${basic}`);
    assert.equal(request.headers['braintree-version'], '2019-01-01');
    assert.equal(request.headers['correlation-id'], undefined);
    const { operation, variables } = callOf(request);
    assert.equal(operation, 'Charge');
    testMatch.same(variables, {
      input: {
        apiRequestKey: 'order-1001',
        paymentMethodId: 'fake-valid-nonce',
        transaction: { amount: '10.50', orderId: 'R-1001', merchantAccountId: 'velo_eur' },
      },
    });
    testMatch.like(made, { status: 'succeeded', reference: 'R-1001', amount: { value: 1050 } });
  });

  test('[payment-t112] a manual capture authorizes; capture, void and refund take the transaction', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const made = await payment.create({ ...ORDER, paymentMethod: 'nonce', capture: 'manual' });
    assert.equal(made.status, 'authorized');
    await payment.capture({ paymentId: made.id, amount: { value: 900, currency: 'EUR' } });
    testMatch.like(await payment.cancel({ paymentId: made.id }), { status: 'canceled' });
    const refund = await payment.refund({
      paymentId: TRANSACTION_ID,
      amount: { value: 300, currency: 'EUR' },
      reason: 'damaged bike',
      reference: 'RF-1',
    });
    const calls = since(before).map((r) => callOf(r));
    testMatch.same(
      calls.map((c) => c.operation),
      ['Authorize', 'Capture', 'Void', 'Refund'],
    );
    testMatch.like(calls[1]?.variables, {
      input: { transactionId: made.id, transaction: { amount: '9.00' } },
    });
    testMatch.like(calls[3]?.variables, {
      input: {
        transactionId: TRANSACTION_ID,
        refund: { amount: '3.00', orderId: 'RF-1', description: 'damaged bike' },
      },
    });
    testMatch.like(refund, { status: 'pending', amount: { value: 300, currency: 'EUR' } });
  });

  test('[payment-t113] refused before the call: no payment method, another currency, metadata', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const cases: [string, Promise<unknown>][] = [
      ['payment-method', payment.create(ORDER)],
      [
        'currency',
        payment.create({ ...ORDER, amount: { value: 1050, currency: 'USD' }, paymentMethod: 'n' }),
      ],
      ['metadata', payment.create({ ...ORDER, paymentMethod: 'n', metadata: { channel: 'web' } })],
    ];
    for (const [field, running] of cases) {
      const e = await testTool.rejectionOf(running);
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    // A refund in another currency than the account's (every payment's) is refused by the base.
    const other = await testTool.rejectionOf(
      payment.refund({ paymentId: TRANSACTION_ID, amount: { value: 1, currency: 'USD' } }),
    );
    assert.ok(other instanceof PaymentCurrencyMismatchError, String(other));
    testMatch.like(other.params, { currency: 'USD', paymentCurrency: 'EUR' });
    assert.equal(api.requests().length, before);
  });

  test('[payment-t114] statuses of a transaction and its refunds; ping', async () => {
    const payment = await connected();
    const refund = (value: string, status = 'SETTLED'): Record<string, unknown> => ({
      id: 'r',
      status,
      amount: { value, currencyCode: 'EUR' },
    });
    const cases: [Readonly<Record<string, unknown>>, Record<string, unknown>][] = [
      [transactionOf('t', 'AUTHORIZING'), { status: 'pending' }],
      [transactionOf('t', 'AUTHORIZATION_EXPIRED'), { status: 'expired' }],
      [
        transactionOf('t', 'PROCESSOR_DECLINED'),
        { status: 'failed', failure: 'PROCESSOR_DECLINED' },
      ],
      [
        transactionOf('t', 'SETTLED', [refund('1.00')]),
        { status: 'partially-refunded', refundedAmount: { value: 100 } },
      ],
      [
        transactionOf('t', 'SETTLED', [refund('10.50'), refund('5.00', 'VOIDED')]),
        { status: 'refunded' },
      ],
    ];
    for (const [node, expected] of cases) {
      api.next.push({ status: 200, body: { data: { node } } });
      testMatch.like(await payment.get('t'), expected);
    }
    api.next.push({ status: 200, body: { data: { node: null } } });
    await assert.rejects(payment.get('t'), PaymentNotFoundError);
    const before = api.requests().length;
    await payment.ping();
    const [ping] = since(before);
    assert.ok(ping !== undefined);
    assert.equal(callOf(ping).operation, 'Ping');
  });
});

describe('errors', () => {
  test('[payment-t115] errorClass and the decline codes of a 200, then the status', async () => {
    const payment = await connected();
    const cases: [Parameters<typeof api.next.push>[0], PaymentErrorClass][] = [
      [errorOf('AUTHENTICATION'), PaymentAuthenticationError],
      [errorOf('AUTHORIZATION'), PaymentAuthenticationError],
      [errorOf('NOT_FOUND'), PaymentNotFoundError],
      [errorOf('RESOURCE_LIMIT'), PaymentQuotaError],
      [errorOf('VALIDATION', '2001'), PaymentDeclinedError],
      [errorOf('VALIDATION', '81503'), PaymentRejectedError],
      [errorOf('SERVICE_AVAILABILITY'), PaymentUnavailableError],
      [errorOf('INTERNAL'), PaymentProviderError],
      [{ status: 401, body: 'unauthorized' }, PaymentAuthenticationError],
      [{ status: 200, body: { data: null } }, PaymentProviderError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get(TRANSACTION_ID));
      assert.ok(e instanceof cls, `${JSON.stringify(reply)}: ${String(e)}`);
    }
    api.next.push({
      status: 200,
      body: {
        data: { chargePaymentMethod: { transaction: transactionOf('t', 'GATEWAY_REJECTED') } },
      },
    });
    await assert.rejects(payment.create({ ...ORDER, paymentMethod: 'n' }), PaymentDeclinedError);
  });

  test('[payment-t318] SERVICE_AVAILABILITY and INTERNAL of a change are an unknown outcome', async () => {
    const payment = await connected();
    for (const errorClass of ['SERVICE_AVAILABILITY', 'INTERNAL']) {
      api.next.push(errorOf(errorClass));
      const e = await testTool.rejectionOf(
        payment.create({ ...ORDER, paymentMethod: 'n', idempotencyKey: 'bt-1' }),
      );
      // Braintree failed after the charge arrived: it may have been made.
      assert.ok(e instanceof PaymentOutcomeUnknownError, `${errorClass}: ${String(e)}`);
      assert.equal(e.params['errorClass'], errorClass);
    }
  });

  test('[payment-t116] a server nothing listens on, missing keys, an unknown currency', async () => {
    attachFetch();
    const payment = PaymentBraintree.configure({ ...KEYS, baseUrl: 'http://127.0.0.1:9' }).attach();
    await assert.rejects(payment.get(TRANSACTION_ID), PaymentUnavailableError);
    const none = PaymentBraintree.named('none')
      .configure({ ...KEYS, privateKey: '' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(none.connect()),
      'leyyo.payment.braintree.missing-keys',
    );
    const odd = PaymentBraintree.named('odd')
      .configure({ ...KEYS, currency: 'eur' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(odd.connect()),
      'leyyo.payment.braintree.unknown-currency',
    );
  });
});

describe('merchant account', () => {
  test("[payment-t326] a currency other than the merchant account's is refused when the connection opens", async () => {
    attachFetch();
    const before = api.requests().length;
    // The default account of the fake is in EUR; velo_usd is in USD.
    const usd = PaymentBraintree.named('usd')
      .configure({ ...KEYS, currency: 'USD', baseUrl: api.url() })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(usd.connect()),
      'leyyo.payment.braintree.currency-mismatch',
    );
    const wrong = PaymentBraintree.named('wrong')
      .configure({ ...KEYS, merchantAccountId: 'velo_usd', baseUrl: api.url() })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(wrong.connect()),
      'leyyo.payment.braintree.currency-mismatch',
    );
    const none = PaymentBraintree.named('none')
      .configure({ ...KEYS, merchantAccountId: 'velo_try', baseUrl: api.url() })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(none.connect()),
      'leyyo.payment.braintree.unknown-merchant-account',
    );
    // Nothing was charged: only the questions about the account were asked.
    testMatch.same(
      since(before).map((r) => callOf(r).operation),
      ['Account', 'Account', 'Account'],
    );
    const usdAccount = PaymentBraintree.named('usd-account')
      .configure({ ...KEYS, currency: 'USD', merchantAccountId: 'velo_usd', baseUrl: api.url() })
      .attach();
    await usdAccount.connect();
  });
});

describe('package', () => {
  test('[payment-t117] the config and the addresses', () => {
    assert.equal(PAYMENT_BRAINTREE_CONFIG, 'leyyo.payment.braintree.PaymentBraintreeConfig');
    assert.equal(PAYMENT_BRAINTREE_BASE_URL, 'https://payments.braintree-api.com');
    assert.equal(PAYMENT_BRAINTREE_SANDBOX_URL, 'https://payments.sandbox.braintree-api.com');
    assert.equal(typeof PaymentBraintreeConfig, 'function');
  });
});
