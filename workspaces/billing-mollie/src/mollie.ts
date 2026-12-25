import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { paymentCurrencyTool, type PaymentAmount } from '@leyyo/payment';
import {
  BILLING_CALL_TIMEOUT_MS,
  BillingBase,
  BillingNotFoundError,
  BillingProviderError,
  BillingSetup,
  BillingTimeoutError,
  type BillingErrorClass,
  type BillingEvent,
  type BillingEventKind,
  type BillingFeature,
  type BillingHook,
  type BillingInterval,
  type BillingIntervalUnit,
  type BillingInvoice,
  type BillingInvoiceStatus,
  type BillingItem,
  type BillingOperation,
  type BillingSettings,
  type BillingStatus,
  type BillingSubscription,
  type BillingTransport,
  type WireBillingInterval,
  type WireBillingItem,
  type WireBillingNotification,
  type WireChange,
  type WireInvoices,
  type WireStop,
  type WireSubscribe,
} from '@leyyo/billing';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  BILLING_MOLLIE_BASE_URL,
  BillingMollieConfig,
  type BillingMollieOptions,
} from './config/mollie.config.ts';

/** The setup of `BillingMollie`: `.configure(...)`, `.attach()`. */
export class BillingMollieSetup extends BillingSetup<BillingMollie, BillingMollieOptions> {}

/** An amount of Mollie: a decimal text and an ISO code. */
interface MollieAmount {
  readonly currency?: string;
  readonly value?: string;
}

/** A subscription of Mollie, with what the driver reads. */
interface MollieSubscription {
  readonly id?: string;
  readonly status?: string;
  readonly customerId?: string;
  readonly amount?: MollieAmount;
  readonly interval?: string;
  readonly description?: string;
  readonly nextPaymentDate?: string | null;
  readonly canceledAt?: string | null;
  readonly createdAt?: string;
  readonly metadata?: unknown;
}

/** What the driver keeps in the metadata of a subscription; another program may keep anything. */
type MollieMetadata =
  { readonly subscribeKey?: unknown; readonly subscribeOrder?: unknown } | null | undefined;

/** A payment of Mollie, with what the driver reads. */
interface MolliePayment {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: MollieAmount;
  readonly createdAt?: string;
  readonly paidAt?: string | null;
  readonly customerId?: string | null;
  readonly subscriptionId?: string | null;
}

/** A page of a list. */
interface MollieList {
  readonly _embedded?: {
    readonly subscriptions?: readonly MollieSubscription[];
    readonly payments?: readonly MolliePayment[];
  };
  readonly _links?: { readonly next?: { readonly href?: string } | null };
}

/** The two ids a subscription of Mollie is addressed with. */
interface MollieKey {
  readonly customerId: string;
  readonly id: string;
}

/** The statuses of a subscription. */
const STATUSES: Readonly<Record<string, BillingStatus>> = {
  pending: 'incomplete',
  active: 'active',
  suspended: 'unpaid',
  canceled: 'canceled',
  completed: 'ended',
};

/** The statuses of a payment. */
const INVOICE_STATUSES: Readonly<Record<string, BillingInvoiceStatus>> = {
  open: 'open',
  pending: 'open',
  authorized: 'open',
  paid: 'paid',
  failed: 'failed',
  canceled: 'void',
  expired: 'void',
};

/** The payments of a subscription that say something of it. */
const EVENTS: Readonly<Partial<Record<BillingInvoiceStatus, BillingEventKind>>> = {
  paid: 'invoice-paid',
  failed: 'payment-failed',
};

/** The longest interval Mollie takes: a year. */
const MAX_COUNTS: Readonly<Record<BillingIntervalUnit, number>> = {
  day: 365,
  week: 52,
  month: 12,
  year: 1,
};
const MONTHS_OF_YEAR = 12;
/** An interval of an answer: `1 month`, `14 days`. */
const INTERVAL = /^(\d+) (day|week|month)s?$/;
const CUSTOMER_ID = /^cst_[A-Za-z0-9]+$/;
/** An id of the driver: the customer's and the subscription's. */
const SUBSCRIPTION_ID = /^(cst_[A-Za-z0-9]+):(sub_[A-Za-z0-9]+)$/;
const PAYMENT_ID = /^tr_[A-Za-z0-9]+$/;
const DAY_MS = 86_400_000;
const PAGE = 250;
const MAX_PAGES = 4;

/**
 * Mollie subscriptions over its API v2 through `HttpClient` of `@leyyo/http`, without the SDK: JSON
 * bodies, the API key as a bearer token. Mollie charges a mandate of the customer, which the first
 * payment sets up (`@leyyo/payment-mollie` with a `customerId`); the plan is given with the
 * request, since Mollie has no catalog. Its paths need the customer, so the id of a subscription is
 * `cst_...:sub_...`. Mollie has no hosted checkout or portal for a subscription, no pause, coupon,
 * quantity or proration, and cancels at once only. Its invoices are the payments of the
 * subscription. Opening makes no call.
 */
export class BillingMollie extends BillingBase<HttpClient, BillingMollieOptions> {
  readonly features: readonly BillingFeature[] = [
    'subscribe',
    'get',
    'list',
    'change',
    'cancel',
    'invoices',
    'verify',
    'inline-plans',
    'trial',
  ];
  /** Mollie takes `Idempotency-Key` on a `POST` only. */
  override readonly idempotentOperations: readonly BillingOperation[] = ['subscribe'];

  /** The setup of a Mollie subscriptions connection; `main` without a name. */
  static create(name?: string): BillingMollieSetup {
    return new BillingMollieSetup(
      name,
      (settings, n, _library, hooks) => new BillingMollie(n, settings, hooks),
      BillingMollieConfig,
    );
  }

  protected constructor(
    name: string,
    settings: BillingSettings<BillingMollieOptions, BillingMollieOptions>,
    hooks: HookSet<BillingHook> | undefined,
  ) {
    super('mollie', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: BillingMollieOptions): readonly BillingTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call.
   * @throws {DeveloperError} `leyyo.billing.mollie.missing-key`.
   */
  protected open(): Promise<HttpClient> {
    const { apiKey, baseUrl, callTimeoutMs } = this.resolved();
    if (!/^(test|live|access)_/.test(apiKey)) {
      throw new DeveloperError(
        'leyyo.billing.mollie.missing-key',
        'A Mollie subscriptions connection needs an API key or an organization access token',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Mollie takes an API key (test_... or live_...) or an organization access token (access_...) as a bearer token.',
          fix: 'Give BILLING_MOLLIE_API_KEY=test_... from the Developers page of the Mollie dashboard.',
        },
      );
    }
    const timeoutMs = callTimeoutMs ?? BILLING_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'mollie-billing',
        baseUrl: baseUrl ?? BILLING_MOLLIE_BASE_URL,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        tokenProvider: () => apiKey,
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    );
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  /**
   * `POST /v2/customers/:id/subscriptions` with `Idempotency-Key`. A trial is a `startDate` that
   * many days from today (UTC); without one Mollie takes the first payment today. `paymentMethod`
   * is a mandate (`mdt_...`), any valid one of the customer when missing.
   * @throws {BillingInvalidError} `customer-id` that is no `cst_...`, `plan` with an interval above
   * a year.
   */
  protected override async createSubscription(
    native: HttpClient,
    wire: WireSubscribe,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    this._checkCustomer(wire.customerId, 'subscribe');
    const { webhookUrl } = this.resolved();
    const subscribeKey = this.markOf(wire);
    const made = await this.sendOnce(
      wire,
      'subscribe',
      async () => {
        const { all, isComplete } = await this._subscriptionsOf(native, wire.customerId, signal);
        const answer = all.find(
          (s) => (s.metadata as MollieMetadata)?.subscribeKey === subscribeKey,
        );
        return {
          made: answer && {
            answer,
            orderMark: (answer.metadata as MollieMetadata)?.subscribeOrder,
            items: [this._itemOf(answer)],
          },
          isComplete,
        };
      },
      async () => {
        const { body } = await native.post<MollieSubscription>(
          `v2/customers/${wire.customerId}/subscriptions`,
          {
            ...this._planOf(wire.items, 'subscribe'),
            ...(wire.trialDays === undefined
              ? {}
              : {
                  startDate: new Date(Date.now() + wire.trialDays * DAY_MS)
                    .toISOString()
                    .slice(0, 10),
                }),
            ...(wire.paymentMethod === undefined ? {} : { mandateId: wire.paymentMethod }),
            ...(webhookUrl === undefined ? {} : { webhookUrl }),
            // The key too, so a repeat finds its own subscription: Mollie forgets a key after an hour.
            metadata: {
              reference: wire.reference,
              subscribeKey,
              subscribeOrder: this.orderMarkOf(wire),
            },
          },
          { headers: { 'Idempotency-Key': wire.idempotencyKey }, signal, retry: false },
        );
        return body;
      },
      // `400` without a code: a key Mollie knows with another body.
      (e) => this.statusOf(e) === 400,
    );
    return this._subscriptionOf(made, wire.customerId, 'subscribe');
  }

  protected override async readSubscription(
    native: HttpClient,
    subscriptionId: string,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    return this._read(native, this._keyOf(subscriptionId, 'get'), signal, 'get');
  }

  /** `GET /v2/customers/:id/subscriptions`, up to 4 pages of 250. */
  protected override async listSubscriptions(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly BillingSubscription[]> {
    this._checkCustomer(customerId, 'list');
    const { all } = await this._subscriptionsOf(native, customerId, signal);
    return all.map((s) => this._subscriptionOf(s, customerId, 'list'));
  }

  private async _subscriptionsOf(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<{ readonly all: readonly MollieSubscription[]; readonly isComplete: boolean }> {
    const all: MollieSubscription[] = [];
    let from: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { body } = await native.get<MollieList>(`v2/customers/${customerId}/subscriptions`, {
        query: { limit: String(PAGE), ...(from === undefined ? {} : { from }) },
        signal,
        retry: false,
      });
      const data = body._embedded?.subscriptions ?? [];
      all.push(...data);
      // Only the cursor of the link is used; the driver never follows an address of an answer.
      const next = URL.parse(body._links?.next?.href ?? '')?.searchParams.get('from');
      if (body._links?.next?.href === undefined) {
        return { all, isComplete: true };
      }
      if (next === undefined || next === null) {
        break;
      }
      from = next;
    }
    return { all, isComplete: false };
  }

  /** `PATCH` of the amount, the interval and the name; it counts from the next payment. */
  protected override async changeSubscription(
    native: HttpClient,
    wire: WireChange,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    const key = this._keyOf(wire.subscriptionId, 'change');
    const { body } = await native.patch<MollieSubscription>(
      this._pathOf(key),
      this._planOf(wire.items, 'change'),
      { signal, retry: false },
    );
    return this._subscriptionOf(body, key.customerId, 'change');
  }

  protected override async cancelSubscription(
    native: HttpClient,
    wire: WireStop,
    signal: AbortSignal,
  ): Promise<BillingSubscription> {
    const key = this._keyOf(wire.subscriptionId, 'cancel');
    const { body } = await native.delete<MollieSubscription>(this._pathOf(key), {
      signal,
      retry: false,
    });
    return this._subscriptionOf(body, key.customerId, 'cancel');
  }

  /** `GET .../payments` of the subscription, newest first. */
  protected override async listInvoices(
    native: HttpClient,
    wire: WireInvoices,
    signal: AbortSignal,
  ): Promise<readonly BillingInvoice[]> {
    const { body } = await native.get<MollieList>(
      `${this._pathOf(this._keyOf(wire.subscriptionId, 'invoices'))}/payments`,
      { query: { limit: String(wire.limit) }, signal, retry: false },
    );
    return (body._embedded?.payments ?? []).map((p) =>
      this._invoiceOf(p, wire.subscriptionId, 'invoices'),
    );
  }

  /**
   * A classic webhook of Mollie: only `id=tr_...`, unsigned. The payment is read back, so nothing
   * of the post is trusted, and its subscription with it, since Mollie posts nothing when a
   * subscription itself changes. A payment without a subscription keeps its type only.
   * @throws {BillingSignatureError} for any other body, or a payment Mollie does not know.
   */
  protected override async verifyNotification(
    native: HttpClient,
    wire: WireBillingNotification,
    signal: AbortSignal,
  ): Promise<readonly BillingEvent[]> {
    const form = new URLSearchParams(wire.text);
    const id = form.get('id') ?? '';
    if (!PAYMENT_ID.test(id) || [...form.keys()].length !== 1) {
      this.unverified('no-signature');
    }
    const type = 'payment.updated';
    let payment: MolliePayment;
    try {
      ({ body: payment } = await native.get<MolliePayment>(`v2/payments/${id}`, {
        signal,
        retry: false,
      }));
    } catch (e) {
      if (this.errorClassOf(e) === BillingNotFoundError) {
        this.unverified('unknown-payment');
      }
      throw e;
    }
    const { customerId, subscriptionId } = payment;
    if (typeof customerId !== 'string' || typeof subscriptionId !== 'string') {
      return [{ type }];
    }
    const key: MollieKey = { customerId, id: subscriptionId };
    const invoice = this._invoiceOf(payment, this._idOf(key), 'verify');
    const subscription = await this._read(native, key, signal, 'verify');
    const kind = EVENTS[invoice.status];
    return [
      {
        type,
        ...(kind === undefined ? {} : { kind }),
        subscriptionId: subscription.id,
        customerId,
        status: subscription.status,
        subscription,
        invoiceId: invoice.id,
        ...(invoice.amount === undefined ? {} : { amount: invoice.amount }),
        ...(subscription.reference === undefined ? {} : { reference: subscription.reference }),
      },
    ];
  }

  protected errorClassOf(e: unknown): BillingErrorClass | undefined {
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
      return BillingTimeoutError;
    }
    if (e instanceof HttpClientNetworkError) {
      return this.classOfNetwork(e);
    }
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    // Mollie's errors (`{ status, title, detail, field }`) say no more than their status.
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /** @throws {BillingInvalidError} `customer-id`. */
  private _checkCustomer(customerId: string, op: BillingOperation): void {
    if (!CUSTOMER_ID.test(customerId)) {
      this.refuse(op, 'customer-id');
    }
  }

  /**
   * The ids of `cst_...:sub_...`.
   * @throws {BillingInvalidError} `subscription-id`.
   */
  private _keyOf(subscriptionId: string, op: BillingOperation): MollieKey {
    const [, customerId, id] = SUBSCRIPTION_ID.exec(subscriptionId) ?? [];
    if (customerId === undefined || id === undefined) {
      this.refuse(op, 'subscription-id');
    }
    return { customerId, id };
  }

  private _idOf(key: MollieKey): string {
    return `${key.customerId}:${key.id}`;
  }

  private _pathOf(key: MollieKey): string {
    return `v2/customers/${encodeURIComponent(key.customerId)}/subscriptions/${encodeURIComponent(key.id)}`;
  }

  private async _read(
    native: HttpClient,
    key: MollieKey,
    signal: AbortSignal,
    op: BillingOperation,
  ): Promise<BillingSubscription> {
    const { body } = await native.get<MollieSubscription>(this._pathOf(key), {
      signal,
      retry: false,
    });
    return this._subscriptionOf(body, key.customerId, op);
  }

  /**
   * The one plan of a request as Mollie takes it.
   * @throws {BillingInvalidError} `plan`.
   */
  private _planOf(
    items: readonly WireBillingItem[],
    op: BillingOperation,
  ): Readonly<Record<string, unknown>> {
    const plan = items[0]?.plan;
    if (plan === undefined || plan.interval.count > MAX_COUNTS[plan.interval.unit]) {
      this.refuse(op, 'plan');
    }
    return {
      amount: { currency: plan.amount.currency, value: plan.amount.decimal },
      interval: this._intervalFor(plan.interval),
      description: plan.name,
    };
  }

  /** `1 month`, `14 days`; a year is 12 months. */
  private _intervalFor({ unit, count }: WireBillingInterval): string {
    if (unit === 'year') {
      return `${String(count * MONTHS_OF_YEAR)} months`;
    }
    return `${String(count)} ${unit}${count === 1 ? '' : 's'}`;
  }

  private _intervalOf(interval: string | undefined): BillingInterval | undefined {
    const [, count, unit] = INTERVAL.exec(interval ?? '') ?? [];
    return count === undefined
      ? undefined
      : { unit: unit as BillingIntervalUnit, count: Number(count) };
  }

  /**
   * A subscription, mapped; a status the driver does not know is `incomplete`, which gives no
   * access.
   * @throws {BillingProviderError} for an answer without an id or a status.
   */
  private _subscriptionOf(
    subscription: MollieSubscription,
    customerId: string,
    op: BillingOperation,
  ): BillingSubscription {
    const { id, status: providerStatus, metadata } = subscription;
    if (typeof id !== 'string' || typeof providerStatus !== 'string') {
      throw new BillingProviderError({ connection: this.name, driver: this.tech, op });
    }
    const { reference } = (metadata ?? {}) as { readonly reference?: unknown };
    return {
      id: this._idOf({ customerId, id }),
      customerId,
      status: STATUSES[providerStatus] ?? 'incomplete',
      providerStatus,
      items: [this._itemOf(subscription)],
      ...this._date('currentPeriodEnd', subscription.nextPaymentDate),
      ...this._date('canceledAt', subscription.canceledAt),
      ...this._date('createdAt', subscription.createdAt),
      ...(typeof reference === 'string' ? { reference } : {}),
    };
  }

  private _itemOf(subscription: MollieSubscription): BillingItem {
    const unitAmount = this._moneyOf(subscription.amount);
    const interval = this._intervalOf(subscription.interval);
    return {
      ...(subscription.description === undefined ? {} : { name: subscription.description }),
      quantity: 1,
      ...(unitAmount === undefined ? {} : { unitAmount }),
      ...(interval === undefined ? {} : { interval }),
    };
  }

  /**
   * A payment, mapped into an invoice.
   * @throws {BillingProviderError} for an answer without an id or a status.
   */
  private _invoiceOf(
    payment: MolliePayment,
    subscriptionId: string,
    op: BillingOperation,
  ): BillingInvoice {
    const { id, status: providerStatus } = payment;
    if (typeof id !== 'string' || typeof providerStatus !== 'string') {
      throw new BillingProviderError({ connection: this.name, driver: this.tech, op });
    }
    const amount = this._moneyOf(payment.amount);
    return {
      id,
      subscriptionId,
      status: INVOICE_STATUSES[providerStatus] ?? 'open',
      providerStatus,
      ...(amount === undefined ? {} : { amount }),
      ...this._date('createdAt', payment.createdAt),
      ...this._date('paidAt', payment.paidAt),
    };
  }

  /** An amount of Mollie in minor units; `undefined` when it cannot be read. */
  private _moneyOf(amount: MollieAmount | undefined): PaymentAmount | undefined {
    const { currency, value } = amount ?? {};
    if (typeof currency !== 'string' || typeof value !== 'string') {
      return undefined;
    }
    const minor = paymentCurrencyTool.toMinor(value, currency);
    return minor === undefined ? undefined : { value: minor, currency };
  }

  /** `{ [key]: Date }` of a time or a day of Mollie (a day is its midnight in UTC). */
  private _date<K extends string>(
    key: K,
    time: string | null | undefined,
  ): Partial<Record<K, Date>> {
    return typeof time === 'string' ? ({ [key]: new Date(time) } as Partial<Record<K, Date>>) : {};
  }
}
