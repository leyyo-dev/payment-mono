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
  PaymentSignatureError,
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
import {
  answerOf,
  callOf,
  CUSTOMER_ID,
  DISPUTE_ID,
  disputeOf,
  disputeXmlOf,
  errorOf,
  KEYS,
  METHOD_ID,
  methodOf,
  methodsOf,
  notificationOf,
  SETTLED_XML,
  TRANSACTION_ID,
  transactionOf,
} from './braintree-api.ts';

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

  test('[payment-t451] merchantAccounts: each currency is charged on its account, another currency is refused before the call', async () => {
    const before = api.requests().length;
    const payment = await connected({ merchantAccounts: { USD: 'velo_usd' } });
    // One question per account at connect: the default one, then the account of USD.
    testMatch.same(
      since(before).map((r) => callOf(r)),
      [
        { operation: 'Account', variables: {} },
        { operation: 'Account', variables: { input: { merchantAccountId: { is: 'velo_usd' } } } },
      ],
    );
    const usd = { value: 2000, currency: 'USD' };
    await payment.create({ ...ORDER, amount: usd, paymentMethod: 'nonce', idempotencyKey: 'k1' });
    await payment.create({ ...ORDER, paymentMethod: 'nonce', idempotencyKey: 'k2' });
    const charges = since(before)
      .slice(2)
      .map((r) => callOf(r).variables['input'] as { transaction: unknown });
    testMatch.same(
      charges.map((c) => c.transaction),
      [
        { amount: '20.00', orderId: 'R-1001', merchantAccountId: 'velo_usd' },
        // The default pair without an id: the gateway's default account.
        { amount: '10.50', orderId: 'R-1001' },
      ],
    );
    const calls = api.requests().length;
    const e = await testTool.rejectionOf(
      payment.create({ ...ORDER, amount: { value: 900, currency: 'GBP' }, paymentMethod: 'n' }),
    );
    assert.ok(e instanceof PaymentInvalidError, String(e));
    testMatch.like(e.params, { field: 'currency', op: 'create' });
    assert.equal(api.requests().length, calls);
  });

  test('[payment-t452] merchantAccounts as the text of the environment; a wrong entry or account stops the connect', async () => {
    const before = api.requests().length;
    const payment = await connected({
      merchantAccountId: 'velo_eur',
      merchantAccounts: ' USD:velo_usd , EUR:velo_eur ',
    });
    await payment.create({
      ...ORDER,
      amount: { value: 2000, currency: 'USD' },
      paymentMethod: 'nonce',
    });
    testMatch.like(since(before).map(callOf).at(-1)?.variables, {
      input: { transaction: { amount: '20.00', merchantAccountId: 'velo_usd' } },
    });
    const cases: [string, PaymentBraintreeOptions['merchantAccounts'], string][] = [
      ['no-id', 'USD', 'merchant-accounts'],
      ['empty-id', { USD: '' }, 'merchant-accounts'],
      ['no-code', { usd: 'velo_usd' }, 'merchant-accounts'],
      ['twice', 'USD:velo_usd,USD:velo_other', 'merchant-accounts'],
      // The default currency keeps the account of merchantAccountId (here the default account).
      ['default', { EUR: 'velo_other' }, 'merchant-accounts'],
      ['mismatch', { GBP: 'velo_usd' }, 'currency-mismatch'],
      ['unknown', { USD: 'velo_try' }, 'unknown-merchant-account'],
    ];
    for (const [name, merchantAccounts, code] of cases) {
      const wrong = PaymentBraintree.named(name)
        .configure({ ...KEYS, baseUrl: api.url(), merchantAccounts })
        .attach();
      assert.equal(
        await testTool.rejectionCodeOf(wrong.connect()),
        `leyyo.payment.braintree.${code}`,
        name,
      );
    }
    // Nothing was charged by the refused connections.
    assert.equal(since(before).filter((r) => callOf(r).operation !== 'Account').length, 1);
  });

  test("[payment-t453] with merchantAccounts a refund's currency is checked against the transaction's", async () => {
    const payment = await connected({ merchantAccounts: { USD: 'velo_usd' } });
    const before = api.requests().length;
    // The transaction of the fake is in EUR: the base reads it, since a payment may be in either.
    const other = await testTool.rejectionOf(
      payment.refund({ paymentId: TRANSACTION_ID, amount: { value: 100, currency: 'USD' } }),
    );
    assert.ok(other instanceof PaymentCurrencyMismatchError, String(other));
    testMatch.like(other.params, { currency: 'USD', paymentCurrency: 'EUR' });
    await payment.refund({ paymentId: TRANSACTION_ID, amount: { value: 100, currency: 'EUR' } });
    testMatch.same(
      since(before).map((r) => callOf(r).operation),
      ['Read', 'Read', 'Refund'],
    );
  });
});

describe('notifications', () => {
  test('[payment-t352] a signed transaction_settled: the payment by its GraphQL id, the status, the amount', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const [event] = await payment.verify(notificationOf());
    testMatch.same(event, {
      type: 'transaction_settled',
      paymentId: TRANSACTION_ID,
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001 & co',
      occurredAt: new Date('2026-12-18T10:00:00Z'),
    });
    // Verified offline: no call.
    assert.equal(api.requests().length, before);
    const declined = SETTLED_XML.replace(
      'transaction_settled',
      'transaction_settlement_declined',
    ).replace('<status>settled</status>', '<status>settlement_declined</status>');
    testMatch.like((await payment.verify(notificationOf(declined)))[0], { status: 'failed' });
    const disbursed = SETTLED_XML.replace('transaction_settled', 'transaction_disbursed').replace(
      '<status>settled</status>',
      '',
    );
    testMatch.like((await payment.verify(notificationOf(disbursed)))[0], {
      type: 'transaction_disbursed',
      status: 'succeeded',
    });
    const check =
      '<notification><timestamp type="datetime">2026-12-18T10:00:00Z</timestamp><kind>check</kind><subject><check type="boolean">true</check></subject></notification>';
    testMatch.same((await payment.verify(notificationOf(check)))[0], {
      type: 'check',
      occurredAt: new Date('2026-12-18T10:00:00Z'),
    });
  });

  test('[payment-t353] another private key, no pair of the public key, a payload changed or not base64', async () => {
    const payment = await connected();
    const signed = notificationOf();
    const form = new URLSearchParams(String(signed.body));
    const changed = new URLSearchParams(form);
    changed.set('bt_payload', Buffer.from(SETTLED_XML.replace('10.50', '1.50')).toString('base64'));
    const cases: [string, Parameters<PaymentBraintree['verify']>[0]][] = [
      ['signature', notificationOf(SETTLED_XML, 'another-private')],
      ['no-matching-key', notificationOf(SETTLED_XML, KEYS.privateKey, 'another-public')],
      ['signature', { headers: signed.headers, body: changed.toString() }],
      ['payload', { headers: signed.headers, body: `${String(signed.body)}%3C` }],
      [
        'no-signature',
        { headers: signed.headers, body: `bt_payload=${form.get('bt_payload') ?? ''}` },
      ],
      ['content-type', { headers: {}, body: signed.body }],
    ];
    for (const [reason, notification] of cases) {
      const e = await testTool.rejectionOf(payment.verify(notification));
      assert.ok(e instanceof PaymentSignatureError, `${reason}: ${String(e)}`);
      assert.equal(e.params['reason'], reason);
    }
  });
});

/** The operations and the variables of the calls made since `before`. */
function callsSince(before: number): ReturnType<typeof callOf>[] {
  return since(before).map((r) => callOf(r));
}

/** A `200` of the GraphQL API with this data. */
function dataOf(data: Readonly<Record<string, unknown>>): {
  status: number;
  body: Readonly<Record<string, unknown>>;
} {
  return { status: 200, body: { data } };
}

const EVIDENCE = 'The bike was handed over on the day; the signed form is attached.';

describe('disputes', () => {
  test('[payment-t424] a notification of a dispute: its global id, where it stands, the payment, the disputed amount', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const [opened] = await payment.verify(notificationOf(disputeXmlOf('dispute_opened', 'open')));
    testMatch.same(opened, {
      type: 'dispute_opened',
      disputeId: DISPUTE_ID,
      disputeStatus: 'needs-response',
      paymentId: TRANSACTION_ID,
      amount: { value: 1050, currency: 'EUR' },
      occurredAt: new Date('2026-12-18T10:00:00Z'),
    });
    const cases: [string, string, string][] = [
      ['dispute_opened', 'open', 'needs-response'],
      ['dispute_disputed', 'disputed', 'under-review'],
      ['dispute_under_review', 'under_review', 'under-review'],
      ['dispute_won', 'won', 'won'],
      ['dispute_lost', 'lost', 'lost'],
      ['dispute_accepted', 'accepted', 'lost'],
      ['dispute_auto_accepted', 'auto_accepted', 'lost'],
      ['dispute_expired', 'expired', 'lost'],
    ];
    for (const [kind, status, expected] of cases) {
      const [event] = await payment.verify(notificationOf(disputeXmlOf(kind, status)));
      assert.equal(event?.disputeStatus, expected, kind);
      // A dispute tells nothing of the payment's status.
      assert.equal(event.status, undefined, kind);
      // Without a status of the dispute, the kind tells it.
      const bare = disputeXmlOf(kind, status).replace(/<status>.*<\/status>/, '');
      assert.equal((await payment.verify(notificationOf(bare)))[0]?.disputeStatus, expected, kind);
    }
    // A retrieval only asks: no money was taken back.
    const [retrieval] = await payment.verify(
      notificationOf(disputeXmlOf('dispute_opened', 'open', 'retrieval')),
    );
    assert.equal(retrieval?.disputeStatus, 'inquiry');
    // Verified offline, and the id of the event reads the dispute as it is.
    assert.equal(api.requests().length, before);
    assert.equal((await payment.getDispute(opened?.disputeId ?? '')).id, DISPUTE_ID);
    testMatch.same(callsSince(before), [
      { operation: 'ReadDispute', variables: { id: DISPUTE_ID } },
    ]);
  });

  test('[payment-t425] getDispute: the node query, every status, the reason, the deadline, an unknown id', async () => {
    const payment = await connected();
    const before = api.requests().length;
    testMatch.same(await payment.getDispute(DISPUTE_ID), {
      id: DISPUTE_ID,
      paymentId: TRANSACTION_ID,
      status: 'needs-response',
      providerStatus: 'OPEN',
      amount: { value: 1050, currency: 'EUR' },
      reason: 'FRAUD',
      respondBy: new Date('2026-12-30T05:59:59Z'),
    });
    const [request] = since(before);
    assert.equal(request?.method, 'POST');
    assert.equal(request.path, '/graphql');
    testMatch.same(callOf(request), { operation: 'ReadDispute', variables: { id: DISPUTE_ID } });
    const cases: [Readonly<Record<string, unknown>>, Record<string, unknown>][] = [
      [disputeOf('OPEN', { type: 'RETRIEVAL' }), { status: 'inquiry', providerStatus: 'OPEN' }],
      [disputeOf('OPEN', { type: 'PRE_ARBITRATION' }), { status: 'needs-response' }],
      [
        disputeOf('OPEN', { responseDeadline: null, processorResponse: { reasonCode: '10.4' } }),
        { reason: '10.4', respondBy: new Date('2026-12-31T00:00:00Z') },
      ],
      [disputeOf('DISPUTED'), { status: 'under-review', respondBy: undefined }],
      [disputeOf('UNDER_REVIEW'), { status: 'under-review' }],
      [disputeOf('WON'), { status: 'won' }],
      [disputeOf('LOST'), { status: 'lost' }],
      [disputeOf('ACCEPTED'), { status: 'lost', providerStatus: 'ACCEPTED' }],
      [disputeOf('AUTO_ACCEPTED'), { status: 'lost' }],
      [disputeOf('EXPIRED'), { status: 'lost' }],
      [
        disputeOf('WON', { amountDisputed: null, processorResponse: null, transaction: null }),
        { amount: undefined, reason: undefined, paymentId: undefined },
      ],
    ];
    for (const [node, expected] of cases) {
      api.next.push(dataOf({ node }));
      testMatch.like(await payment.getDispute(DISPUTE_ID), expected);
    }
    // No such node, and a node that is no dispute (an empty object of the fragment).
    for (const node of [null, {}]) {
      api.next.push(dataOf({ node }));
      await assert.rejects(payment.getDispute(DISPUTE_ID), PaymentNotFoundError);
    }
  });

  test('[payment-t426] answerDispute: accept is one mutation; contest reads, adds the text and finalizes', async () => {
    const payment = await connected();
    let before = api.requests().length;
    const accepted = await payment.answerDispute({
      disputeId: DISPUTE_ID,
      action: 'accept',
      idempotencyKey: 'dispute-1',
    });
    testMatch.like(accepted, { id: DISPUTE_ID, status: 'lost', providerStatus: 'ACCEPTED' });
    // These mutations take no apiRequestKey: the key is not sent.
    testMatch.same(callsSince(before), [
      { operation: 'AcceptDispute', variables: { input: { disputeId: DISPUTE_ID } } },
    ]);
    assert.equal(since(before)[0]?.headers['idempotency-key'], undefined);
    before = api.requests().length;
    const contested = await payment.answerDispute({
      disputeId: DISPUTE_ID,
      action: 'contest',
      evidence: EVIDENCE,
    });
    testMatch.like(contested, {
      id: DISPUTE_ID,
      status: 'under-review',
      providerStatus: 'DISPUTED',
    });
    assert.equal(contested.respondBy, undefined);
    testMatch.same(callsSince(before), [
      { operation: 'ReadDispute', variables: { id: DISPUTE_ID } },
      {
        operation: 'AddEvidence',
        variables: { input: { disputeId: DISPUTE_ID, content: EVIDENCE } },
      },
      { operation: 'FinalizeDispute', variables: { input: { disputeId: DISPUTE_ID } } },
    ]);
    // An answer of the mutation without the dispute: it is read again.
    before = api.requests().length;
    api.next.push(
      dataOf({ acceptDispute: { dispute: null } }),
      dataOf({ node: disputeOf('ACCEPTED') }),
    );
    testMatch.like(await payment.answerDispute({ disputeId: DISPUTE_ID, action: 'accept' }), {
      status: 'lost',
    });
    testMatch.same(
      callsSince(before).map((c) => c.operation),
      ['AcceptDispute', 'ReadDispute'],
    );
  });

  test('[payment-t427] a contest given again adds no second evidence; a closed dispute is rejected', async () => {
    const payment = await connected();
    // The text was added, the finalize did not arrive: only the finalize is sent.
    let before = api.requests().length;
    api.next.push(dataOf({ node: disputeOf('OPEN', { evidence: [{}, { content: EVIDENCE }] }) }));
    const request = { disputeId: DISPUTE_ID, action: 'contest', evidence: EVIDENCE } as const;
    testMatch.like(await payment.answerDispute(request), { status: 'under-review' });
    testMatch.same(
      callsSince(before).map((c) => c.operation),
      ['ReadDispute', 'FinalizeDispute'],
    );
    // The whole answer went through before: nothing is sent, the dispute as it stands.
    before = api.requests().length;
    api.next.push(dataOf({ node: disputeOf('DISPUTED', { evidence: [{ content: EVIDENCE }] }) }));
    testMatch.like(await payment.answerDispute(request), { providerStatus: 'DISPUTED' });
    testMatch.same(
      callsSince(before).map((c) => c.operation),
      ['ReadDispute'],
    );
    // Another text for a dispute that is no longer open: Braintree refuses it.
    api.next.push(
      dataOf({ node: disputeOf('LOST', { evidence: [] }) }),
      errorOf('VALIDATION', '95701'),
    );
    await assert.rejects(payment.answerDispute(request), PaymentRejectedError);
    api.next.push(errorOf('VALIDATION', '95701'));
    await assert.rejects(
      payment.answerDispute({ disputeId: DISPUTE_ID, action: 'accept' }),
      PaymentRejectedError,
    );
    api.next.push(dataOf({ node: null }));
    await assert.rejects(payment.answerDispute(request), PaymentNotFoundError);
  });
});

describe('vault', () => {
  test('[payment-t428] saveCustomer sends the name in two parts; deleteCustomer forgets its methods first', async () => {
    const payment = await connected();
    let before = api.requests().length;
    const saved = await payment.saveCustomer({
      customer: {
        id: 'rider-7',
        name: ' Ada de Vries ',
        email: 'ada@velo.example',
        phone: '+31201234567',
      },
      idempotencyKey: 'customer-7',
    });
    // The GraphQL customer has no field for the application's id: no reference.
    testMatch.same(saved, { id: CUSTOMER_ID });
    testMatch.same(callsSince(before), [
      {
        operation: 'CreateCustomer',
        variables: {
          input: {
            customer: {
              firstName: 'Ada de',
              lastName: 'Vries',
              email: 'ada@velo.example',
              phoneNumber: '+31201234567',
            },
          },
        },
      },
    ]);
    before = api.requests().length;
    await payment.saveCustomer({ customer: { name: 'Ada' } });
    await payment.saveCustomer({ customer: { email: 'ada@velo.example' } });
    testMatch.same(
      callsSince(before).map((c) => c.variables),
      [
        { input: { customer: { firstName: 'Ada' } } },
        { input: { customer: { email: 'ada@velo.example' } } },
      ],
    );
    before = api.requests().length;
    api.next.push(dataOf(methodsOf([methodOf('method-a'), methodOf('method-b')])));
    await payment.deleteCustomer(CUSTOMER_ID);
    testMatch.same(callsSince(before), [
      { operation: 'Methods', variables: { id: CUSTOMER_ID } },
      { operation: 'DeleteMethod', variables: { input: { paymentMethodId: 'method-a' } } },
      { operation: 'DeleteMethod', variables: { input: { paymentMethodId: 'method-b' } } },
      { operation: 'DeleteCustomer', variables: { input: { customerId: CUSTOMER_ID } } },
    ]);
    before = api.requests().length;
    api.next.push(dataOf({ node: null }));
    await assert.rejects(payment.deleteCustomer(CUSTOMER_ID), PaymentNotFoundError);
    api.next.push(dataOf({ createCustomer: { customer: null } }));
    await assert.rejects(
      payment.saveCustomer({ customer: { name: 'Ada' } }),
      PaymentOutcomeUnknownError,
    );
    // Nothing was deleted for the unknown customer.
    testMatch.same(
      callsSince(before).map((c) => c.operation),
      ['Methods', 'CreateCustomer'],
    );
  });

  test('[payment-t429] saveMethod vaults the nonce for the customer; a failed verification is a decline', async () => {
    const payment = await connected({ merchantAccountId: 'velo_eur' });
    const before = api.requests().length;
    const saved = await payment.saveMethod({
      customerId: CUSTOMER_ID,
      paymentMethod: 'fake-valid-nonce',
      idempotencyKey: 'method-1',
    });
    // Of a card: the brand, the last four digits and the expiry, nothing more.
    testMatch.same(saved, {
      id: METHOD_ID,
      customerId: CUSTOMER_ID,
      kind: 'card',
      brand: 'visa',
      last4: '1111',
      expiryMonth: 9,
      expiryYear: 2030,
    });
    testMatch.same(callsSince(before), [
      {
        operation: 'Vault',
        variables: {
          input: {
            paymentMethodId: 'fake-valid-nonce',
            customerId: CUSTOMER_ID,
            verification: { merchantAccountId: 'velo_eur' },
          },
        },
      },
    ]);
    const query = (since(before)[0]?.body as { query: string }).query;
    for (const field of ['bin', 'cardholderName', 'uniqueNumberIdentifier']) {
      assert.ok(!query.includes(field), field);
    }
    // A partial failure: the errors and the verification come together.
    const failed = (status: string): Parameters<typeof api.next.push>[0] => ({
      status: 200,
      body: {
        data: { vaultPaymentMethod: { paymentMethod: null, verification: { status } } },
        errors: [{ message: 'fake', extensions: { errorClass: 'VALIDATION' } }],
      },
    });
    const request = {
      customerId: CUSTOMER_ID,
      paymentMethod: 'fake-processor-declined-visa-nonce',
    };
    for (const status of ['PROCESSOR_DECLINED', 'GATEWAY_REJECTED', 'FAILED']) {
      api.next.push(failed(status));
      await assert.rejects(payment.saveMethod(request), PaymentDeclinedError, status);
    }
    // A nonce that was used up: no verification, a plain validation error.
    api.next.push(errorOf('VALIDATION', '91565'));
    await assert.rejects(payment.saveMethod(request), PaymentRejectedError);
    api.next.push(dataOf({ vaultPaymentMethod: { paymentMethod: null, verification: null } }));
    await assert.rejects(payment.saveMethod(request), PaymentOutcomeUnknownError);
  });

  test('[payment-t430] listMethods reads every page and maps every kind; deleteMethod takes the id only', async () => {
    const payment = await connected();
    let before = api.requests().length;
    api.next.push(
      dataOf(
        methodsOf(
          [
            methodOf('m-card', {
              __typename: 'CreditCardDetails',
              brandCode: 'AMERICAN_EXPRESS',
              last4: '0005',
              expirationMonth: '12',
              expirationYear: '2031',
            }),
            methodOf('m-paypal', { __typename: 'PayPalAccountDetails' }),
          ],
          'cursor-1',
        ),
      ),
      dataOf(
        methodsOf([
          methodOf('m-venmo', { __typename: 'VenmoAccountDetails' }),
          methodOf('m-ach', { __typename: 'UsBankAccountDetails', last4: '6789' }),
          methodOf('m-sepa', { __typename: 'SEPADirectDebitAccountDetails', last4: '3000' }),
          methodOf('m-samsung', { __typename: 'SamsungPayCardDetails' }),
          methodOf('m-odd', { __typename: 'CustomActionsPaymentMethodDetails', last4: '12345' }),
          { details: null },
        ]),
      ),
    );
    testMatch.same(await payment.listMethods(CUSTOMER_ID), [
      {
        id: 'm-card',
        customerId: CUSTOMER_ID,
        kind: 'card',
        brand: 'american-express',
        last4: '0005',
        expiryMonth: 12,
        expiryYear: 2031,
      },
      { id: 'm-paypal', customerId: CUSTOMER_ID, kind: 'paypal' },
      { id: 'm-venmo', customerId: CUSTOMER_ID, kind: 'venmo' },
      { id: 'm-ach', customerId: CUSTOMER_ID, kind: 'us-bank-account', last4: '6789' },
      { id: 'm-sepa', customerId: CUSTOMER_ID, kind: 'sepa-debit', last4: '3000' },
      { id: 'm-samsung', customerId: CUSTOMER_ID, kind: 'samsung-pay' },
      // An unknown kind by its type; more than four digits are never answered.
      { id: 'm-odd', customerId: CUSTOMER_ID, kind: 'CustomActionsPaymentMethodDetails' },
    ]);
    testMatch.same(callsSince(before), [
      { operation: 'Methods', variables: { id: CUSTOMER_ID } },
      { operation: 'Methods', variables: { id: CUSTOMER_ID, after: 'cursor-1' } },
    ]);
    api.next.push(dataOf({ node: {} }));
    await assert.rejects(payment.listMethods(CUSTOMER_ID), PaymentNotFoundError);
    before = api.requests().length;
    await payment.deleteMethod({ methodId: METHOD_ID, customerId: CUSTOMER_ID });
    testMatch.same(callsSince(before), [
      { operation: 'DeleteMethod', variables: { input: { paymentMethodId: METHOD_ID } } },
    ]);
    api.next.push(errorOf('NOT_FOUND'));
    await assert.rejects(payment.deleteMethod({ methodId: METHOD_ID }), PaymentNotFoundError);
  });

  test('[payment-t431] a vaulted method is charged like a nonce: its id, no customer id', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const paid = await payment.create({
      ...ORDER,
      paymentMethod: METHOD_ID,
      customerId: CUSTOMER_ID,
      idempotencyKey: 'order-1002',
    });
    assert.equal(paid.status, 'succeeded');
    await payment.create({
      ...ORDER,
      paymentMethod: METHOD_ID,
      customerId: CUSTOMER_ID,
      capture: 'manual',
      idempotencyKey: 'order-1003',
    });
    const transaction = { amount: '10.50', orderId: 'R-1001' };
    testMatch.same(callsSince(before), [
      {
        operation: 'Charge',
        variables: {
          input: { apiRequestKey: 'order-1002', paymentMethodId: METHOD_ID, transaction },
        },
      },
      {
        operation: 'Authorize',
        variables: {
          input: { apiRequestKey: 'order-1003', paymentMethodId: METHOD_ID, transaction },
        },
      },
    ]);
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

describe('a change that fails before it is sent', () => {
  test('[payment-t580] a contest or a delete whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [
      () =>
        payment.answerDispute({
          disputeId: DISPUTE_ID,
          action: 'contest',
          evidence: 'Signed rental contract',
        }),
      () => payment.deleteCustomer(CUSTOMER_ID),
    ]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
  });
});

describe('a dispute answered, its read after it failed', () => {
  test('[payment-t590] an answer the provider took whose dispute cannot be read is an unknown outcome', async () => {
    const payment = await connected();
    for (const status of [404, 429]) {
      const before = api.requests().length;
      api.next.push(
        { status: 200, body: { data: { acceptDispute: { dispute: null } } } },
        { status, body: {} },
      );
      const e = await testTool.rejectionOf(
        payment.answerDispute({ disputeId: DISPUTE_ID, action: 'accept' }),
      );
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'not-read-back');
      assert.equal(api.requests().length - before, 2);
    }
  });
});
