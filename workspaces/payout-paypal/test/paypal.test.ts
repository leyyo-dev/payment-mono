import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { HttpClientNetworkError } from '@leyyo/http';
import type { TestHttpReply } from '@leyyo/test';
import {
  PayoutAuthenticationError,
  PayoutConflictError,
  PayoutInvalidError,
  PayoutNotFoundError,
  PayoutOutcomeUnknownError,
  PayoutProviderError,
  PayoutQuotaError,
  PayoutRejectedError,
  PayoutSignatureError,
  PayoutUnavailableError,
  payouts,
  type PayoutCreateRequest,
  type PayoutErrorClass,
} from '@leyyo/payment-payout';
import {
  PAYOUT_PAYPAL_BASE_URL,
  PAYOUT_PAYPAL_CONFIG,
  PAYOUT_PAYPAL_SANDBOX_URL,
  PayoutPaypal,
  PayoutPaypalConfig,
  type PayoutPaypalOptions,
} from '@leyyo/payment-payout-paypal';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  BATCH_ID,
  batchOf,
  errorOf,
  itemEventOf,
  itemOf,
  KEYS,
  notificationOf,
} from './paypal-api.ts';

const api = useFakeApi((request) => answerOf(request));

afterEach(() => {
  payouts.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A PayPal Payouts connection to the fake, open. */
async function connected(extra: Partial<PayoutPaypalOptions> = {}): Promise<PayoutPaypal> {
  attachFetch();
  const payout = PayoutPaypal.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payout.connect();
  return payout;
}

/** The requests made since `before`, without those for a token. */
function since(before: number): ReturnType<typeof api.requests> {
  return api
    .requests()
    .slice(before)
    .filter((r) => r.path !== '/v1/oauth2/token');
}

const PAYOUT: PayoutCreateRequest = {
  amount: { value: 1050, currency: 'EUR' },
  recipient: { kind: 'email', value: 'vendor@velo.example' },
  reference: 'W-1001',
};

describe('requests', () => {
  test('[payment-t463] create posts a batch of one item: the bearer token, the key as sender_batch_id and PayPal-Request-Id, the reference as sender_item_id', async () => {
    const payout = await connected({ emailSubject: 'Your rental share' });
    const before = api.requests().length;
    const made = await payout.create({ ...PAYOUT, note: 'Rental share', idempotencyKey: 'w-1001' });
    const [request] = since(before);
    assert.equal(request?.method, 'POST');
    assert.equal(request.path, '/v1/payments/payouts');
    assert.equal(request.headers.authorization, 'Bearer A21-velo');
    assert.equal(request.headers['paypal-request-id'], 'w-1001');
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      sender_batch_header: { sender_batch_id: 'w-1001', email_subject: 'Your rental share' },
      items: [
        {
          recipient_type: 'EMAIL',
          amount: { currency: 'EUR', value: '10.50' },
          receiver: 'vendor@velo.example',
          sender_item_id: 'W-1001',
          note: 'Rental share',
        },
      ],
    });
    testMatch.same(made, {
      id: BATCH_ID,
      status: 'pending',
      providerStatus: 'PENDING',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'W-1001',
    });
    // A phone number and a PayPal account id; HUF goes without decimals.
    await payout.create({
      ...PAYOUT,
      amount: { value: 150000, currency: 'HUF' },
      recipient: { kind: 'phone', value: '+12025550142' },
    });
    await payout.create({ ...PAYOUT, recipient: { kind: 'account-id', value: 'G83JXTJ5EHCQ2' } });
    const items = since(before)
      .slice(1)
      .map((r) => (r.body as { items: Readonly<Record<string, unknown>>[] }).items[0]);
    testMatch.like(items[0], {
      recipient_type: 'PHONE',
      receiver: '+12025550142',
      amount: { currency: 'HUF', value: '1500' },
    });
    testMatch.like(items[1], { recipient_type: 'PAYPAL_ID', receiver: 'G83JXTJ5EHCQ2' });
  });

  test('[payment-t545] create repeated with its key answers the first batch: the money goes out once', async () => {
    const payout = await connected();
    // Takes the token, so the answers below are those of the payouts.
    await payout.get(BATCH_ID);
    /** The batches the fake paid, by their key. */
    const paid = new Map<string, string>();
    const duplicate = (place: 'links' | 'details'): TestHttpReply => {
      const link = [{ href: `${api.url()}/v1/payments/payouts/${BATCH_ID}`, rel: 'self' }];
      const issue = 'Batch with given sender_batch_id already exists';
      return {
        status: 400,
        body: {
          name: 'USER_BUSINESS_ERROR',
          message: 'User business error.',
          debug_id: 'x',
          information_link:
            'https://developer.paypal.com/docs/api/payments.payouts-batch/v1/#errors',
          details: [{ field: 'SENDER_BATCH_ID', issue, ...(place === 'details' ? { link } : {}) }],
          ...(place === 'links' ? { links: link } : {}),
        },
      };
    };
    for (const place of ['links', 'details'] as const) {
      // The first call pays, its answer is lost on the way.
      api.next.push({ status: 502, body: {} });
      const lost = await testTool.rejectionOf(
        payout.create({ ...PAYOUT, idempotencyKey: 'w-1001' }),
      );
      assert.ok(lost instanceof PayoutOutcomeUnknownError, String(lost));
      paid.set('w-1001', BATCH_ID);
      api.next.push(duplicate(place), batchOf('SUCCESS', [itemOf('SUCCESS')]));
      const key = String(lost.params['idempotencyKey']);
      const again = await payout.create({ ...PAYOUT, idempotencyKey: key });
      testMatch.like(again, { id: BATCH_ID, status: 'succeeded', reference: 'W-1001' });
      assert.equal(paid.get(key), again.id);
    }
    // PayPal does not list the item yet: the payout has what was asked.
    api.next.push(duplicate('links'), batchOf('PENDING', []));
    testMatch.same(await payout.create({ ...PAYOUT, idempotencyKey: 'w-1001' }), {
      id: BATCH_ID,
      status: 'pending',
      providerStatus: 'PENDING',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'W-1001',
    });
  });

  test('[payment-t546] a duplicate that cannot be read is an unknown outcome, never a refusal; a key of another payout is a conflict', async () => {
    const payout = await connected();
    await payout.get(BATCH_ID);
    const issue = 'Batch with given sender_batch_id already exists';
    const links = [{ href: `/v1/payments/payouts/${BATCH_ID}`, rel: 'self' }];
    const body = { name: 'USER_BUSINESS_ERROR', details: [{ issue }] };
    const create = (extra: Partial<PayoutCreateRequest> = {}): Promise<unknown> =>
      testTool.rejectionOf(payout.create({ ...PAYOUT, idempotencyKey: 'w-1001', ...extra }));

    api.next.push({ status: 400, body: { ...body, links } }, errorOf(503, 'SERVICE_UNAVAILABLE'));
    const unread = await create();
    assert.ok(unread instanceof PayoutOutcomeUnknownError, String(unread));
    testMatch.like(unread.params, { payoutId: BATCH_ID, idempotencyKey: 'w-1001' });

    api.next.push({ status: 400, body });
    const unlinked = await create();
    assert.ok(unlinked instanceof PayoutOutcomeUnknownError, String(unlinked));
    assert.equal(unlinked.params['payoutId'], undefined);

    for (const other of [
      { amount: { value: 2000, currency: 'EUR' } },
      { reference: 'W-2002' },
    ] as const) {
      api.next.push(
        { status: 400, body: { ...body, links } },
        batchOf('SUCCESS', [itemOf('SUCCESS')]),
      );
      const e = await create(other);
      assert.ok(e instanceof PayoutConflictError, String(e));
      assert.equal(e.params['payoutId'], BATCH_ID);
    }
  });

  test('[payment-t464] get reads the batch and maps the status of its item; refused before the call: a bank account, a saved recipient, a fraction of HUF', async () => {
    const payout = await connected();
    const before = api.requests().length;
    testMatch.same(await payout.get(BATCH_ID), {
      id: BATCH_ID,
      status: 'succeeded',
      providerStatus: 'SUCCESS',
      amount: { value: 1050, currency: 'EUR' },
      fee: { value: 25, currency: 'EUR' },
      reference: 'W-1001',
    });
    assert.equal(since(before)[0]?.path, `/v1/payments/payouts/${BATCH_ID}`);
    for (const [status, mapped] of [
      ['PENDING', 'pending'],
      ['UNCLAIMED', 'pending'],
      ['ONHOLD', 'pending'],
      ['FAILED', 'failed'],
      ['BLOCKED', 'failed'],
      ['RETURNED', 'returned'],
      ['REFUNDED', 'returned'],
      ['REVERSED', 'returned'],
      ['NEW_ONE', 'pending'],
    ] as const) {
      api.next.push(batchOf('SUCCESS', [itemOf(status)]));
      testMatch.like(await payout.get(BATCH_ID), { status: mapped, providerStatus: status });
    }
    api.next.push(
      batchOf('SUCCESS', [itemOf('FAILED', { errors: { name: 'RECEIVER_ACCOUNT_INVALID' } })]),
    );
    testMatch.like(await payout.get(BATCH_ID), { failure: 'RECEIVER_ACCOUNT_INVALID' });
    // Until PayPal lists the item, the batch tells.
    for (const [status, mapped] of [
      ['PROCESSING', 'pending'],
      ['DENIED', 'failed'],
      ['CANCELED', 'canceled'],
    ] as const) {
      api.next.push(batchOf(status, []));
      testMatch.like(await payout.get(BATCH_ID), { status: mapped, providerStatus: status });
    }
    api.next.push({ status: 200, body: {} });
    await assert.rejects(payout.get(BATCH_ID), PayoutProviderError);
    const calls = api.requests().length;
    const cases: [string, PayoutCreateRequest][] = [
      [
        'recipient',
        {
          ...PAYOUT,
          recipient: {
            kind: 'bank-account',
            name: 'Asha Rao',
            accountNumber: '112143112154',
            bankCode: 'HDFC0000053',
          },
        },
      ],
      ['recipient', { ...PAYOUT, recipient: { kind: 'saved', value: 'fa_1' } }],
      ['amount', { ...PAYOUT, amount: { value: 150050, currency: 'HUF' } }],
    ];
    for (const [field, request] of cases) {
      const e = await testTool.rejectionOf(payout.create(request));
      assert.ok(e instanceof PayoutInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, calls);
  });
});

describe('notifications', () => {
  test('[payment-t465] verify has PayPal confirm the event as it came and maps the events of an item and of a batch', async () => {
    const payout = await connected();
    const before = api.requests().length;
    const notification = notificationOf(
      itemEventOf('PAYMENT.PAYOUTS-ITEM.SUCCEEDED', itemOf('SUCCESS')),
    );
    const [event] = await payout.verify(notification);
    testMatch.same(event, {
      id: 'WH-2N242548W9943490U-1JU23391CS4765624',
      type: 'PAYMENT.PAYOUTS-ITEM.SUCCEEDED',
      occurredAt: new Date('2026-12-23T10:00:06Z'),
      payoutId: BATCH_ID,
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'W-1001',
    });
    const [check] = since(before);
    assert.equal(check?.path, '/v1/notifications/verify-webhook-signature');
    testMatch.like(check.body, { webhook_id: KEYS.webhookId, auth_algo: 'SHA256withRSA' });
    // The event went back byte for byte.
    assert.ok(check.text.endsWith(`"webhook_event":${String(notification.body)}}`));
    const mapped: [string, Readonly<Record<string, unknown>>, Readonly<Record<string, unknown>>][] =
      [
        ['PAYMENT.PAYOUTS-ITEM.UNCLAIMED', itemOf('UNCLAIMED'), { status: 'pending' }],
        [
          'PAYMENT.PAYOUTS-ITEM.FAILED',
          itemOf('FAILED', { errors: { name: 'RECEIVER_ACCOUNT_INVALID' } }),
          { status: 'failed', failure: 'RECEIVER_ACCOUNT_INVALID' },
        ],
        ['PAYMENT.PAYOUTS-ITEM.RETURNED', itemOf('RETURNED'), { status: 'returned' }],
        // Without a status of the item, the name of the event tells.
        [
          'PAYMENT.PAYOUTS-ITEM.CANCELED',
          { payout_batch_id: BATCH_ID },
          { status: 'canceled', payoutId: BATCH_ID },
        ],
        [
          'PAYMENT.PAYOUTSBATCH.DENIED',
          { batch_header: { payout_batch_id: BATCH_ID, batch_status: 'DENIED' } },
          { status: 'failed', payoutId: BATCH_ID },
        ],
      ];
    for (const [type, resource, expected] of mapped) {
      const [e] = await payout.verify(notificationOf(itemEventOf(type, resource)));
      testMatch.like(e, { type, ...expected });
    }
    // A processed batch says nothing about its item; another event keeps its type only.
    const [batch] = await payout.verify(
      notificationOf(
        itemEventOf('PAYMENT.PAYOUTSBATCH.SUCCESS', {
          batch_header: { payout_batch_id: BATCH_ID, batch_status: 'SUCCESS' },
        }),
      ),
    );
    assert.equal(batch?.status, undefined);
    assert.equal(batch?.payoutId, BATCH_ID);
    const [other] = await payout.verify(
      notificationOf(itemEventOf('PAYMENT.CAPTURE.COMPLETED', { id: 'x' })),
    );
    assert.equal(other?.payoutId, undefined);
    const changed = String(notification.body).replace('W-1001', 'W-9999');
    const cases: Parameters<PayoutPaypal['verify']>[0][] = [
      { ...notification, body: changed },
      { headers: {}, body: notification.body },
      { ...notification, body: 'not json' },
    ];
    for (const given of cases) {
      await assert.rejects(payout.verify(given), PayoutSignatureError);
    }
    const none = PayoutPaypal.named('none')
      .configure({ ...KEYS, webhookId: undefined, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(notification)),
      'leyyo.payout.paypal.missing-webhook-id',
    );
  });
});

describe('errors', () => {
  test("[payment-t466] PayPal's errors by their status, the issue as the reason; a create PayPal failed on is an unknown outcome with its key; missing credentials; the config", async () => {
    const payout = await connected();
    // The first call takes the token; the answers below are for the calls after it.
    await payout.get(BATCH_ID);
    const cases: [ReturnType<typeof errorOf>, PayoutErrorClass, string][] = [
      [errorOf(401, 'AUTHENTICATION_FAILURE'), PayoutAuthenticationError, 'AUTHENTICATION_FAILURE'],
      [errorOf(403, 'NOT_AUTHORIZED'), PayoutAuthenticationError, 'NOT_AUTHORIZED'],
      [
        errorOf(400, 'INVALID_REQUEST', 'INSUFFICIENT_FUNDS'),
        PayoutRejectedError,
        'INSUFFICIENT_FUNDS',
      ],
      [errorOf(422, 'UNPROCESSABLE_ENTITY'), PayoutRejectedError, 'UNPROCESSABLE_ENTITY'],
      [errorOf(429, 'RATE_LIMIT_REACHED'), PayoutQuotaError, 'RATE_LIMIT_REACHED'],
      [errorOf(500, 'INTERNAL_SERVER_ERROR'), PayoutOutcomeUnknownError, 'INTERNAL_SERVER_ERROR'],
      [errorOf(503, 'SERVICE_UNAVAILABLE'), PayoutOutcomeUnknownError, 'SERVICE_UNAVAILABLE'],
    ];
    for (const [answer, cls, reason] of cases) {
      api.next.push(answer);
      const e = await testTool.rejectionOf(payout.create({ ...PAYOUT, idempotencyKey: 'w-1001' }));
      assert.ok(e instanceof cls, `${reason}: ${String(e)}`);
      testMatch.like(e.params, { op: 'create', reason, idempotencyKey: 'w-1001' });
      // Never the recipient.
      assert.equal(JSON.stringify(e.params).includes('velo.example'), false);
    }
    await assert.rejects(payout.get('UNKNOWNBATCH'), PayoutNotFoundError);
    api.next.push(errorOf(503, 'SERVICE_UNAVAILABLE'));
    await assert.rejects(payout.get(BATCH_ID), PayoutUnavailableError);
    const none = PayoutPaypal.named('none')
      .configure({ ...KEYS, clientSecret: '', baseUrl: api.url() })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(none.connect()),
      'leyyo.payout.paypal.missing-credentials',
    );
    assert.equal(PAYOUT_PAYPAL_CONFIG, 'leyyo.payout.paypal.PayoutPaypalConfig');
    assert.equal(PAYOUT_PAYPAL_BASE_URL, 'https://api-m.paypal.com');
    assert.equal(PAYOUT_PAYPAL_SANDBOX_URL, 'https://api-m.sandbox.paypal.com');
    assert.equal(typeof PayoutPaypalConfig, 'function');
  });

  test('[payment-t571] a payout that may have been taken is never told as failed or not sent', async () => {
    const payout = await connected();
    // The token first, so the answers below are those of the payout.
    await payout.get(BATCH_ID);
    const unreadable: TestHttpReply[] = [
      { status: 200, body: '<html></html>', headers: { 'content-type': 'text/html' } },
      { status: 201, body: '{"batch_header"', headers: { 'content-type': 'application/json' } },
      { status: 201, body: {} },
    ];
    for (const [index, reply] of unreadable.entries()) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payout.create({ ...PAYOUT, idempotencyKey: 'w-1009' }));
      assert.ok(e instanceof PayoutOutcomeUnknownError, `${String(index)}: ${String(e)}`);
      assert.equal(e.params['idempotencyKey'], 'w-1009');
    }
    const broken = (code?: string): HttpClientNetworkError =>
      HttpClientNetworkError.from(Object.assign(new Error('fetch failed'), { code }), {
        method: 'POST',
        url: 'https://api.velo.example',
      });
    for (const code of ['HPE_INVALID_CONSTANT', 'ERR_HTTP2_STREAM_ERROR', undefined]) {
      assert.ok(payout.mapError(broken(code), 'create') instanceof PayoutOutcomeUnknownError);
      assert.ok(payout.mapError(broken(code), 'get') instanceof PayoutUnavailableError);
    }
    // Certainly never sent: refused, or a certificate that was not accepted.
    for (const code of ['ECONNREFUSED', 'CERT_HAS_EXPIRED']) {
      assert.ok(payout.mapError(broken(code), 'create') instanceof PayoutUnavailableError);
    }
  });
});

describe('a payout asked again after PayPal forgot its key', () => {
  test('[payment-t621] a first try more than 30 days ago is not sent again', async () => {
    const payout = await connected();
    const day = 86_400_000;
    const own = { ...PAYOUT, idempotencyKey: 'w-1001' };
    const before = api.requests().length;
    const e = await testTool.rejectionOf(
      payout.create({ ...own, firstTriedAt: new Date(Date.now() - 30 * day) }),
    );
    assert.ok(e instanceof PayoutOutcomeUnknownError, String(e));
    testMatch.like(e.params, { reason: 'key-expired', idempotencyKey: 'w-1001' });
    // A first try without its key, or no date.
    for (const request of [
      { ...PAYOUT, firstTriedAt: new Date() },
      { ...own, firstTriedAt: new Date(Number.NaN) },
    ]) {
      const wrong = await testTool.rejectionOf(payout.create(request));
      assert.ok(wrong instanceof PayoutInvalidError, String(wrong));
      assert.equal(wrong.params['field'], 'first-tried-at');
    }
    assert.equal(since(before).length, 0);
    await payout.create({ ...own, firstTriedAt: new Date(Date.now() - 29 * day) });
    assert.equal(since(before).length, 1);
  });
});
