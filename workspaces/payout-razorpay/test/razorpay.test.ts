import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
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
  PAYOUT_RAZORPAY_BASE_URL,
  PAYOUT_RAZORPAY_CONFIG,
  PAYOUT_RAZORPAY_MODE,
  PAYOUT_RAZORPAY_PURPOSE,
  PayoutRazorpay,
  PayoutRazorpayConfig,
  type PayoutRazorpayOptions,
} from '@leyyo/payment-payout-razorpay';
import { attachFetch, useFakeApi } from './fake-api.ts';
import { answerOf, errorOf, KEYS, notificationOf, PAYOUT_ID, payoutOf } from './razorpay-api.ts';

const api = useFakeApi((request) => answerOf(request));

afterEach(() => {
  payouts.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A RazorpayX connection to the fake, open. */
async function connected(extra: Partial<PayoutRazorpayOptions> = {}): Promise<PayoutRazorpay> {
  attachFetch();
  const payout = PayoutRazorpay.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payout.connect();
  return payout;
}

const BANK = {
  kind: 'bank-account',
  name: 'Asha Rao',
  accountNumber: '1121431121541121',
  bankCode: 'HDFC0000053',
} as const;

const PAYOUT: PayoutCreateRequest = {
  amount: { value: 1000000, currency: 'INR' },
  recipient: { kind: 'saved', value: 'fa_00000000000001' },
  reference: 'W-1001',
};

describe('requests', () => {
  test('[payment-t467] create posts the payout: Basic of the key, X-Payout-Idempotency, the account, a fund account id or the composite bank account', async () => {
    const payout = await connected();
    const before = api.requests().length;
    const made = await payout.create({
      ...PAYOUT,
      note: 'Velo rental share',
      idempotencyKey: 'w-1001',
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.method, 'POST');
    assert.equal(request.path, '/v1/payouts');
    const basic = Buffer.from(`${KEYS.keyId}:${KEYS.keySecret}`).toString('base64');
    assert.equal(request.headers.authorization, `Basic ${basic}`);
    assert.equal(request.headers['x-payout-idempotency'], 'w-1001');
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      account_number: KEYS.accountNumber,
      fund_account_id: 'fa_00000000000001',
      amount: 1000000,
      currency: 'INR',
      mode: 'IMPS',
      purpose: 'payout',
      reference_id: 'W-1001',
      narration: 'Velo rental share',
    });
    testMatch.same(made, {
      id: PAYOUT_ID,
      status: 'pending',
      providerStatus: 'processing',
      amount: { value: 1000000, currency: 'INR' },
      reference: 'W-1001',
    });
    // A bank account: the contact and the fund account are made in the same call.
    const neft = PayoutRazorpay.named('neft')
      .configure({
        ...KEYS,
        baseUrl: api.url(),
        mode: 'NEFT',
        purpose: 'vendor bill',
        shouldQueueIfLowBalance: true,
      })
      .attach();
    await neft.connect();
    await neft.create({ ...PAYOUT, recipient: BANK });
    testMatch.same(api.requests().at(-1)?.body, {
      account_number: KEYS.accountNumber,
      fund_account: {
        account_type: 'bank_account',
        bank_account: { name: 'Asha Rao', ifsc: 'HDFC0000053', account_number: '1121431121541121' },
        contact: { name: 'Asha Rao' },
      },
      amount: 1000000,
      currency: 'INR',
      mode: 'NEFT',
      purpose: 'vendor bill',
      queue_if_low_balance: true,
      reference_id: 'W-1001',
    });
    assert.match(String(api.requests().at(-1)?.headers['x-payout-idempotency']), /^[0-9a-f-]{36}$/);
  });

  test('[payment-t468] get maps every state, the fee and the reason; refused before the call: another currency, under 100 paise, a note or a recipient RazorpayX cannot take', async () => {
    const payout = await connected();
    testMatch.same(await payout.get(PAYOUT_ID), {
      id: PAYOUT_ID,
      status: 'succeeded',
      providerStatus: 'processed',
      amount: { value: 1000000, currency: 'INR' },
      fee: { value: 590, currency: 'INR' },
      reference: 'W-1001',
    });
    assert.equal(api.requests().at(-1)?.path, `/v1/payouts/${PAYOUT_ID}`);
    for (const [status, mapped] of [
      ['queued', 'pending'],
      ['pending', 'pending'],
      ['scheduled', 'pending'],
      ['processing', 'pending'],
      ['reversed', 'returned'],
      ['cancelled', 'canceled'],
      ['rejected', 'failed'],
      ['failed', 'failed'],
      ['new_one', 'pending'],
    ] as const) {
      api.next.push({ status: 200, body: payoutOf(status) });
      testMatch.like(await payout.get(PAYOUT_ID), { status: mapped, providerStatus: status });
    }
    api.next.push({
      status: 200,
      body: payoutOf('reversed', { status_details: { reason: 'beneficiary_bank_rejected' } }),
    });
    testMatch.like(await payout.get(PAYOUT_ID), { failure: 'beneficiary_bank_rejected' });
    // The reason of a payout on its way (low_balance of a queued one) is no failure.
    api.next.push({
      status: 200,
      body: payoutOf('queued', { status_details: { reason: 'low_balance' } }),
    });
    assert.equal((await payout.get(PAYOUT_ID)).failure, undefined);
    api.next.push({ status: 200, body: {} });
    await assert.rejects(payout.get(PAYOUT_ID), PayoutProviderError);
    const calls = api.requests().length;
    const cases: [string, PayoutCreateRequest][] = [
      ['currency', { ...PAYOUT, amount: { value: 1050, currency: 'EUR' } }],
      ['amount', { ...PAYOUT, amount: { value: 99, currency: 'INR' } }],
      ['note', { ...PAYOUT, note: 'Rental share, December' }],
      ['note', { ...PAYOUT, note: 'x'.repeat(31) }],
      ['recipient', { ...PAYOUT, recipient: { kind: 'email', value: 'vendor@velo.example' } }],
      ['recipient', { ...PAYOUT, recipient: { ...BANK, name: 'Ash' } }],
      ['recipient', { ...PAYOUT, recipient: { ...BANK, bankCode: 'HDFC53' } }],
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
  test('[payment-t469] verify checks X-Razorpay-Signature over the raw body and maps the payout of the event', async () => {
    const payout = await connected();
    const calls = api.requests().length;
    const notification = notificationOf('payout.processed', {
      payout: { entity: payoutOf('processed', { fees: 590 }) },
    });
    testMatch.same(await payout.verify(notification), [
      {
        id: 'evt_velo1',
        type: 'payout.processed',
        occurredAt: new Date(1766484010 * 1000),
        payoutId: PAYOUT_ID,
        status: 'succeeded',
        amount: { value: 1000000, currency: 'INR' },
        reference: 'W-1001',
      },
    ]);
    for (const [event, status, expected] of [
      ['payout.initiated', 'processing', { status: 'pending' }],
      ['payout.queued', 'queued', { status: 'pending' }],
      ['payout.reversed', 'reversed', { status: 'returned', failure: 'payout_processed' }],
      ['payout.failed', 'failed', { status: 'failed' }],
      ['payout.rejected', 'rejected', { status: 'failed' }],
    ] as const) {
      const [e] = await payout.verify(
        notificationOf(event, { payout: { entity: payoutOf(status) } }),
      );
      testMatch.like(e, { type: event, payoutId: PAYOUT_ID, ...expected });
    }
    // An event without a payout keeps its type only.
    const [other] = await payout.verify(notificationOf('payout.downtime.started', {}));
    testMatch.same(Object.keys(other ?? {}).sort(), ['id', 'occurredAt', 'type']);
    const changed = String(notification.body).replace('W-1001', 'W-9999');
    const cases: Parameters<PayoutRazorpay['verify']>[0][] = [
      { ...notification, body: changed },
      { headers: {}, body: notification.body },
      notificationOf('payout.processed', {}, 'another-secret'),
    ];
    for (const given of cases) {
      await assert.rejects(payout.verify(given), PayoutSignatureError);
    }
    // Verified here, without a call to Razorpay.
    assert.equal(api.requests().length, calls);
    const none = PayoutRazorpay.named('none')
      .configure({ ...KEYS, webhookSecret: undefined, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(notification)),
      'leyyo.payout.razorpay.missing-webhook-secret',
    );
  });
});

describe('errors', () => {
  test("[payment-t470] Razorpay's errors by their status and description; a create Razorpay failed on is an unknown outcome with its key; a missing key or account; the config", async () => {
    const payout = await connected();
    const cases: [ReturnType<typeof errorOf>, PayoutErrorClass][] = [
      [errorOf(401), PayoutAuthenticationError],
      [errorOf(400, 'Your account does not have enough balance'), PayoutRejectedError],
      [errorOf(409), PayoutConflictError],
      [errorOf(429), PayoutQuotaError],
      [errorOf(500), PayoutOutcomeUnknownError],
      [errorOf(503), PayoutOutcomeUnknownError],
    ];
    for (const [answer, cls] of cases) {
      api.next.push(answer);
      const e = await testTool.rejectionOf(payout.create({ ...PAYOUT, idempotencyKey: 'w-1001' }));
      assert.ok(e instanceof cls, `${String(answer.status)}: ${String(e)}`);
      testMatch.like(e.params, {
        op: 'create',
        reason: 'BAD_REQUEST_ERROR',
        idempotencyKey: 'w-1001',
      });
    }
    await assert.rejects(payout.get('pout_unknown'), PayoutNotFoundError);
    api.next.push(errorOf(503));
    await assert.rejects(payout.get(PAYOUT_ID), PayoutUnavailableError);
    const down = PayoutRazorpay.named('down')
      .configure({ ...KEYS, baseUrl: 'http://127.0.0.1:9' })
      .attach();
    await down.connect();
    await assert.rejects(down.get(PAYOUT_ID), PayoutUnavailableError);
    for (const [name, extra, code] of [
      ['no-key', { keyId: 'velo' }, 'missing-key'],
      ['no-account', { accountNumber: ' ' }, 'missing-account'],
    ] as const) {
      const wrong = PayoutRazorpay.named(name)
        .configure({ ...KEYS, baseUrl: api.url(), ...extra })
        .attach();
      assert.equal(
        await testTool.rejectionCodeOf(wrong.connect()),
        `leyyo.payout.razorpay.${code}`,
      );
    }
    assert.equal(PAYOUT_RAZORPAY_CONFIG, 'leyyo.payout.razorpay.PayoutRazorpayConfig');
    assert.equal(PAYOUT_RAZORPAY_BASE_URL, 'https://api.razorpay.com');
    assert.equal(PAYOUT_RAZORPAY_MODE, 'IMPS');
    assert.equal(PAYOUT_RAZORPAY_PURPOSE, 'payout');
    assert.equal(typeof PayoutRazorpayConfig, 'function');
  });
});
