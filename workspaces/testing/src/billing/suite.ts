import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import {
  BillingAuthenticationError,
  BillingConflictError,
  BillingDeclinedError,
  BillingFeatureItems,
  BillingInvalidError,
  BillingInvoiceStatusItems,
  BillingNotFoundError,
  BillingOutcomeUnknownError,
  BillingProviderError,
  BillingQuotaError,
  BillingRejectedError,
  BillingSignatureError,
  BillingStatusItems,
  BillingTimeoutError,
  BillingUnavailableError,
  BillingUnsupportedError,
  type BillingBase,
  type BillingErrorClass,
  type BillingFeature,
  type BillingItemRequest,
  type BillingSubscription,
} from '@leyyo/billing';
import type { PaymentNotification } from '@leyyo/payment';

/** A failure the suite asks a driver to fake, by the error class it must come out as. */
export type BillingSuiteFailure =
  | 'unavailable'
  | 'authentication'
  | 'quota'
  | 'timeout'
  | 'declined'
  | 'rejected'
  | 'conflict'
  | 'not-found'
  | 'provider';

/** A connected billing connection for the suite, with what the suite may do with it. */
export interface BillingSuiteTarget {
  /** The connection, open. The suite closes it at the end. */
  readonly billing: BillingBase;
  /** A customer the fake knows. */
  readonly customerId: string;
  /** A subscription of the customer the fake knows, neither paused nor over. */
  readonly subscriptionId: string;
  /** What the suite subscribes to. */
  readonly items: readonly BillingItemRequest[];
  /** What the suite changes the subscription to. */
  readonly changed: readonly BillingItemRequest[];
  /** The page to come back to, for a provider whose checkout takes one. */
  readonly returnUrl?: string;
  /**
   * Makes the next call fail with the error the driver's library gives for `failure`; it answers
   * `false` for a failure the driver cannot fake, which the suite then skips.
   */
  readonly failNext: (failure: BillingSuiteFailure) => boolean;
  /** How many calls the driver made to its provider so far. */
  readonly calls: () => number;
  /** A notification the driver verifies, about `subscriptionId`. */
  readonly notification: () => PaymentNotification;
  /** The same notification changed so it no longer verifies; a space after its body when missing. */
  readonly tampered?: () => PaymentNotification;
}

/** Opens a connection for the suite. */
export type BillingSuiteFactory = () => Promise<BillingSuiteTarget>;

/**
 * The behaviour every billing driver must have: `billingSuite(1, async () => ({ billing, ... }))`.
 * It subscribes, opens a checkout, reads, lists, changes, pauses, resumes and cancels, reads the
 * invoices and opens the portal, as far as the `features` go; checks that everything else is
 * refused before any call; maps the library's errors; verifies a notification and refuses a
 * tampered one; and fails an operation after `close`.
 */
export function billingSuite(_file: number, create: BillingSuiteFactory): void {
  let target: BillingSuiteTarget | undefined;

  /** The target, once `beforeAll` opened it. */
  const opened = (): BillingSuiteTarget => {
    assert.ok(target !== undefined, 'the factory of billingSuite gave no connection');
    return target;
  };

  const has = (feature: BillingFeature): boolean => opened().billing.supports(feature);

  const assertSubscription = (subscription: BillingSubscription): void => {
    assert.notEqual(subscription.id, '');
    assert.ok(BillingStatusItems.includes(subscription.status), subscription.status);
    assert.notEqual(subscription.providerStatus, '');
    assert.ok(subscription.items.length > 0);
  };

  /** Every feature with a call that needs it, on requests that are right otherwise. */
  const callsOf = (): Readonly<Record<BillingFeature, () => Promise<unknown>>> => {
    const { billing, customerId, subscriptionId, items, returnUrl } = opened();
    const order = { items, reference: 'S-1001' };
    const page = returnUrl === undefined ? {} : { returnUrl };
    // The parts of an order are asked of the operation the driver has.
    const ordered = (extra: object): Promise<unknown> =>
      has('subscribe')
        ? billing.subscribe({ customerId, ...order, ...extra })
        : billing.checkout({ ...page, ...order, ...extra });
    const plan = {
      name: 'Velo Pro',
      amount: { value: 1050, currency: 'EUR' },
      interval: { unit: 'month' },
    } as const;
    return {
      subscribe: () => billing.subscribe({ customerId, ...order }),
      checkout: () => billing.checkout({ ...page, ...order }),
      get: () => billing.get(subscriptionId),
      list: () => billing.list(customerId),
      change: () => billing.change({ subscriptionId, items: opened().changed }),
      cancel: () => billing.cancel({ subscriptionId, at: 'now' }),
      resume: () => billing.resume({ subscriptionId }),
      pause: () => billing.pause({ subscriptionId, at: 'now' }),
      invoices: () => billing.invoices({ subscriptionId }),
      portal: () => billing.portal({ customerId }),
      'record-usage': () => billing.recordUsage({ customerId, meter: 'velo_api_calls', value: 25 }),
      verify: () => billing.verify(opened().notification()),
      'cancel-at-period-end': () => billing.cancel({ subscriptionId, at: 'period-end' }),
      'pause-now': () => billing.pause({ subscriptionId, at: 'now' }),
      'pause-at-period-end': () => billing.pause({ subscriptionId, at: 'period-end' }),
      'price-ids': () => ordered({ items: [{ priceId: 'price_velo' }] }),
      'inline-plans': () => ordered({ items: [{ plan }] }),
      'several-items': () => ordered({ items: [...items, ...items] }),
      quantities: () => ordered({ items: items.map((i) => ({ ...i, quantity: 2 })) }),
      'metered-prices': () => ordered({ items: [{ priceId: 'price_usage', isMetered: true }] }),
      trial: () => ordered({ trialDays: 14 }),
      coupon: () => ordered({ coupon: 'WELCOME' }),
      proration: () =>
        billing.change({ subscriptionId, items: opened().changed, proration: 'now' }),
    };
  };

  beforeAll(async () => {
    target = await create();
  });

  afterAll(async () => {
    await target?.billing.close();
  });

  describe(`operations`, () => {
    test(`[payment-t515] makes a subscription or a checkout for one, reads it and lists the customer's`, async () => {
      const { billing, customerId, subscriptionId } = opened();
      const calls = callsOf();
      if (has('subscribe')) {
        const made = (await calls.subscribe()) as BillingSubscription;
        assertSubscription(made);
        assert.equal(made.customerId, customerId);
        assert.equal(made.reference, 'S-1001');
      }
      if (has('checkout')) {
        const checkout = (await calls.checkout()) as { id: string; url: string };
        assert.notEqual(checkout.id, '');
        assert.match(checkout.url, /^https?:\/\//);
      }
      assert.ok(has('subscribe') || has('checkout'), 'a driver subscribes one way at least');
      const read = await billing.get(subscriptionId);
      assertSubscription(read);
      assert.equal(read.id, subscriptionId);
      const all = await billing.list(customerId);
      assert.ok(all.some((s) => s.id === subscriptionId));
    });

    test(`[payment-t516] changes, pauses, resumes and cancels a subscription as far as the features go, and answers it each time`, async () => {
      const { subscriptionId } = opened();
      const calls = callsOf();
      for (const feature of [
        'change',
        'proration',
        'pause-now',
        'pause-at-period-end',
        'resume',
        'cancel-at-period-end',
        'cancel',
      ] as const) {
        if (has(feature)) {
          const answer = (await calls[feature]()) as BillingSubscription;
          assertSubscription(answer);
          assert.equal(answer.id, subscriptionId, feature);
        }
      }
    });

    test(`[payment-t517] reads the invoices of a subscription and opens the customer's portal`, async () => {
      const { billing, subscriptionId } = opened();
      const invoices = await billing.invoices({ subscriptionId, limit: 5 });
      assert.ok(invoices.length > 0);
      for (const invoice of invoices) {
        assert.notEqual(invoice.id, '');
        assert.equal(invoice.subscriptionId, subscriptionId);
        assert.ok(BillingInvoiceStatusItems.includes(invoice.status), invoice.status);
        assert.ok(Number.isSafeInteger(invoice.amount?.value));
      }
      if (has('portal')) {
        const { url } = (await callsOf().portal()) as { url: string };
        assert.match(url, /^https?:\/\//);
      }
      if (has('record-usage')) {
        assert.equal(await callsOf()['record-usage'](), undefined);
      }
    });

    test(`[payment-t518] refuses what the driver lacks and an invalid request before any call`, async () => {
      const { billing, calls } = opened();
      const before = calls();
      const all = callsOf();
      for (const feature of BillingFeatureItems.filter((f) => !has(f))) {
        const e = await testTool.rejectionOf(all[feature]());
        assert.ok(e instanceof BillingUnsupportedError, `${feature}: ${String(e)}`);
      }
      const e = await testTool.rejectionOf(billing.get('a/../b'));
      assert.ok(e instanceof BillingInvalidError, String(e));
      assert.equal(calls(), before);
    });
  });

  describe(`errors`, () => {
    test(`[payment-t519] maps the errors of the library, of a read and of a change`, async () => {
      const { billing, failNext, subscriptionId } = opened();
      const reads: [BillingSuiteFailure, BillingErrorClass][] = [
        ['authentication', BillingAuthenticationError],
        ['quota', BillingQuotaError],
        ['timeout', BillingTimeoutError],
        ['not-found', BillingNotFoundError],
        ['provider', BillingProviderError],
        ['unavailable', BillingUnavailableError],
      ];
      for (const [failure, cls] of reads) {
        if (failNext(failure)) {
          const e = await testTool.rejectionOf(billing.get(subscriptionId));
          assert.ok(e instanceof cls, `${failure}: ${String(e)}`);
          assert.equal(e.params['op'], 'get');
        }
      }
      const op = has('subscribe') ? 'subscribe' : 'checkout';
      const changes: [BillingSuiteFailure, BillingErrorClass][] = [
        ['declined', BillingDeclinedError],
        ['rejected', BillingRejectedError],
        ['conflict', BillingConflictError],
        // The provider failed on its side after it may have done the work.
        ['provider', BillingOutcomeUnknownError],
        ['unavailable', BillingOutcomeUnknownError],
      ];
      for (const [failure, cls] of changes) {
        if (failNext(failure)) {
          const e = await testTool.rejectionOf(callsOf()[op]());
          assert.ok(e instanceof cls, `${failure}: ${String(e)}`);
          // The key to repeat the call with, where the provider takes one.
          assert.equal(
            typeof e.params['idempotencyKey'],
            billing.idempotentOperations.includes(op) ? 'string' : 'undefined',
          );
        }
      }
    });
  });

  describe(`notifications`, () => {
    test(`[payment-t520] verifies a notification of the subscription and refuses a tampered one; an operation after close fails as unavailable`, async () => {
      const { billing, notification, subscriptionId } = opened();
      const given = notification();
      const [event] = await billing.verify(given);
      assert.equal(event?.subscriptionId, subscriptionId);
      assert.ok(event.kind !== undefined);
      // The body as bytes, as a server hands it over.
      const bytes = new Uint8Array(Buffer.from(String(given.body), 'utf8'));
      assert.equal((await billing.verify({ ...given, body: bytes })).length, 1);
      const tampered = opened().tampered?.() ?? { ...given, body: `${String(given.body)} ` };
      const e = await testTool.rejectionOf(billing.verify(tampered));
      assert.ok(e instanceof BillingSignatureError, String(e));
      assert.equal(billing.isConnected, true);
      await billing.close();
      await assert.rejects(billing.get(subscriptionId), BillingUnavailableError);
    });
  });
}
