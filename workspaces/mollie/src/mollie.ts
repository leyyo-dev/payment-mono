import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentBase,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentRejectedError,
  PaymentSetup,
  PaymentTimeoutError,
  paymentCurrencyTool,
  type Payment,
  type PaymentAmount,
  type PaymentCheckout,
  type PaymentErrorClass,
  type PaymentEvent,
  type PaymentFeature,
  type PaymentHook,
  type PaymentOperation,
  type PaymentRefund,
  type PaymentRefundStatus,
  type PaymentSavedCustomer,
  type PaymentSettings,
  type PaymentStatus,
  type WireAmount,
  type WireCancel,
  type WireCapture,
  type WireCheckout,
  type WireCreate,
  type WireCustomerSave,
  type WireNotification,
  type WireOrder,
  type WireRefund,
  type PaymentTransport,
  type PaymentKeyLookup,
  type PaymentMade,
} from '@leyyo/payment';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  PAYMENT_MOLLIE_BASE_URL,
  PaymentMollieConfig,
  type PaymentMollieOptions,
} from './config/mollie.config.ts';

/** The setup of `PaymentMollie`: `.configure(...)`, `.attach()`. */
export class PaymentMollieSetup extends PaymentSetup<PaymentMollie, PaymentMollieOptions> {}

/** An amount of Mollie: the currency and the value as decimal text. */
interface MollieMoney {
  readonly currency?: string;
  readonly value?: string;
}

/** A payment of the Payments API, with what the driver reads. */
interface MolliePayment {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: MollieMoney;
  readonly amountRefunded?: MollieMoney;
  readonly amountRemaining?: MollieMoney;
  readonly amountCaptured?: MollieMoney;
  readonly metadata?: { readonly reference?: unknown } | null;
  readonly details?: { readonly failureReason?: string } | null;
  readonly expiresAt?: string;
  readonly _links?: { readonly checkout?: { readonly href?: string } };
}

/** A refund, with what the driver reads. */
interface MollieRefund {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: MollieMoney;
  readonly paymentId?: string;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

/** A page of the refunds or the captures of a payment. */
interface MollieRefunds {
  readonly _embedded?: {
    readonly refunds?: readonly MollieRefund[];
    readonly captures?: readonly MollieRefund[];
  };
  readonly _links?: { readonly next?: { readonly href?: string } | null } | null;
}

/** What was read of them, with the one that has the mark of the call. */
interface MollieFound extends PaymentKeyLookup<PaymentMade<MollieRefund>> {
  readonly all: readonly MollieRefund[];
}

/** An event of a next-gen webhook. */
interface MollieEvent {
  readonly id?: string;
  readonly type?: string;
  readonly entityId?: string;
  readonly createdAt?: string;
  readonly _embedded?: { readonly entity?: MolliePayment };
}

/** The statuses of a payment. */
const STATUSES: Readonly<Record<string, PaymentStatus>> = {
  open: 'requires-action',
  pending: 'pending',
  authorized: 'authorized',
  paid: 'succeeded',
  canceled: 'canceled',
  expired: 'expired',
  failed: 'failed',
};

/** The statuses of a refund. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  queued: 'pending',
  pending: 'pending',
  processing: 'pending',
  refunded: 'succeeded',
  failed: 'failed',
  canceled: 'canceled',
};

/** The locales of Mollie's pages (`xx_XX`). */
const LOCALES = new Set(
  (
    'ca_ES cs_CZ da_DK de_AT de_CH de_DE de_LU el_GR en_BE en_GB en_NL en_US es_ES fi_FI fr_BE ' +
    'fr_FR fr_LU hu_HU is_IS it_IT lt_LT lv_LV nb_NO nl_BE nl_NL pl_PL pt_PT sk_SK sl_SI sv_SE tr_TR'
  ).split(' '),
);

/** The locale of a language alone. */
const LANGUAGES: Readonly<Record<string, string>> = {
  ca: 'ca_ES',
  cs: 'cs_CZ',
  da: 'da_DK',
  de: 'de_DE',
  el: 'el_GR',
  en: 'en_US',
  es: 'es_ES',
  fi: 'fi_FI',
  fr: 'fr_FR',
  hu: 'hu_HU',
  is: 'is_IS',
  it: 'it_IT',
  lt: 'lt_LT',
  lv: 'lv_LV',
  nb: 'nb_NO',
  nl: 'nl_NL',
  pl: 'pl_PL',
  pt: 'pt_PT',
  sk: 'sk_SK',
  sl: 'sl_SI',
  sv: 'sv_SE',
  tr: 'tr_TR',
};

/** The longest description of a payment and of a refund. */
const MAX_DESCRIPTION = 255;

/** The largest page of Mollie, and how many a lookup reads. */
const LIST_PAGE = 250;
const MAX_LIST_PAGES = 20;

/** The most bytes of metadata Mollie keeps (about 1 kB). */
const MAX_METADATA_BYTES = 1024;

/** The longest `sku` of an order line Mollie takes. */
const MAX_SKU = 64;

/** The prefix of a mandate of a customer: a `paymentMethod` with it is charged, not tokenized. */
const MANDATE = 'mdt_';

/** A customer of the Customers API, with what the driver reads. */
interface MollieCustomer {
  readonly id?: string;
  readonly metadata?: { readonly reference?: unknown } | null;
}

/** The id of a payment in a classic webhook. */
const PAYMENT_ID = /^tr_[A-Za-z0-9]+$/;

/**
 * Mollie over its Payments API v2 through `HttpClient` of `@leyyo/http`, without the SDK: the API
 * key as a bearer token, `Idempotency-Key` on every `POST`. A payment is a Mollie payment:
 * `checkout` creates one and answers its hosted checkout, `create` the same with a card token of
 * Mollie Components; `capture` creates a capture of an authorized payment, `cancel` cancels it (or
 * releases its authorization), `refund` creates a refund. A saved customer is a Mollie customer;
 * `create` with its id makes the first payment that sets a mandate up, or charges a mandate
 * (`mdt_...`) without the customer. Notifications are a classic webhook
 * (`id=tr_...`, unsigned: the payment is read from the API, which is the trusted source) or a
 * next-gen one signed in `X-Mollie-Signature`. Opening makes no call.
 */
export class PaymentMollie extends PaymentBase<HttpClient, PaymentMollieOptions> {
  readonly features: readonly PaymentFeature[] = [
    'create',
    'checkout',
    'get',
    'capture',
    'partial-capture',
    'cancel',
    'refund',
    'partial-refund',
    'verify',
    'saved-customers',
  ];

  /** Mollie keeps a key for an hour. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<PaymentOperation, number>>> = {
    create: 3_600_000,
  };

  /** The setup of a Mollie connection; `main` without a name. */
  static create(name?: string): PaymentMollieSetup {
    return new PaymentMollieSetup(
      name,
      (settings, n, _library, hooks) => new PaymentMollie(n, settings, hooks),
      PaymentMollieConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentMollieOptions, PaymentMollieOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('mollie', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentMollieOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call.
   * @throws {DeveloperError} `leyyo.payment.mollie.missing-key`.
   */
  protected open(): Promise<HttpClient> {
    const { apiKey, baseUrl, callTimeoutMs } = this.resolved();
    if (!/^(test|live|access)_/.test(apiKey)) {
      throw new DeveloperError(
        'leyyo.payment.mollie.missing-key',
        'A Mollie connection needs an API key or an organization access token',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Mollie takes an API key (test_... or live_...) or an organization access token (access_...) as a bearer token.',
          fix: 'Give PAYMENT_MOLLIE_API_KEY=test_... from the Developers page of the Mollie dashboard.',
        },
      );
    }
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'mollie',
        baseUrl: baseUrl ?? PAYMENT_MOLLIE_BASE_URL,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        tokenProvider: () => apiKey,
        // 0 leaves the time to the client's provider.
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    );
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  /**
   * A payment of a card token of Mollie Components (`method=creditcard`, `cardToken`); without a
   * token, the same as `checkout`. With a `customerId` (a Mollie customer, `saveCustomer`) the
   * payment belongs to the customer: a `paymentMethod` that is a mandate (`mdt_...`) is charged
   * without the customer (`sequenceType: recurring`, `mandateId`; no `returnUrl` needed), any
   * other is the first payment that sets a mandate up (`sequenceType: first`), with the card token
   * or on Mollie's page.
   * @throws {PaymentInvalidError} `customer-id` for a mandate without its customer, `return-url`
   * for a payment the customer makes without one.
   */
  protected override async createPayment(
    native: HttpClient,
    wire: WireCreate,
    signal: AbortSignal,
  ): Promise<Payment> {
    const { paymentMethod, customerId } = wire;
    const isMandate = paymentMethod?.startsWith(MANDATE) === true;
    if (isMandate && customerId === undefined) {
      // A mandate is one of a customer; Mollie charges it only with the customer's id.
      this.refuse('create', 'customer-id');
    }
    const method = isMandate
      ? { mandateId: paymentMethod }
      : paymentMethod === undefined
        ? {}
        : { method: 'creditcard', cardToken: paymentMethod };
    const body = {
      ...this._bodyOf(wire, 'create', isMandate),
      ...method,
      ...(customerId === undefined
        ? {}
        : { customerId, sequenceType: isMandate ? 'recurring' : 'first' }),
    };
    return this._paymentOf(
      await this._post<MolliePayment>(native, 'v2/payments', body, signal, wire),
    );
  }

  /**
   * A customer of Mollie (`POST /v2/customers`): the name, the e-mail and the application's own
   * id as `metadata.reference`; the rest of the customer is dropped.
   */
  protected override async saveProviderCustomer(
    native: HttpClient,
    wire: WireCustomerSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedCustomer> {
    const { id, name, email } = wire.customer;
    const body = {
      ...(name === undefined ? {} : { name }),
      ...(email === undefined ? {} : { email }),
      ...(id === undefined ? {} : { metadata: { reference: id } }),
    };
    const customer = await this._post<MollieCustomer>(native, 'v2/customers', body, signal, wire);
    if (typeof customer.id !== 'string') {
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op: 'save-customer',
      });
    }
    const reference = customer.metadata?.reference;
    return { id: customer.id, ...(typeof reference === 'string' ? { reference } : {}) };
  }

  /**
   * Deletes a customer (`DELETE /v2/customers/{id}`); Mollie cancels its mandates and its
   * subscriptions with it.
   */
  protected override async deleteProviderCustomer(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<void> {
    await native.delete(`v2/customers/${encodeURIComponent(customerId)}`, {
      signal,
      retry: false,
    });
  }

  protected override async createCheckout(
    native: HttpClient,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    if (wire.expiresAt !== undefined) {
      // Mollie sets the expiry of a payment by its method; only bank transfers take a due date.
      this.refuse('checkout', 'expires-at');
    }
    const body = this._bodyOf(wire, 'checkout');
    const payment = await this._post<MolliePayment>(native, 'v2/payments', body, signal, wire);
    const url = payment._links?.checkout?.href;
    if (typeof payment.id !== 'string' || url === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    const expiresAt = payment.expiresAt === undefined ? undefined : new Date(payment.expiresAt);
    return {
      id: payment.id,
      url,
      paymentId: payment.id,
      ...(expiresAt === undefined || Number.isNaN(expiresAt.getTime()) ? {} : { expiresAt }),
    };
  }

  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._paymentOf(await this._read(native, paymentId, signal));
  }

  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const captureKey = this.markOf(wire);
    const body = {
      ...(wire.amount === undefined ? {} : { amount: this._moneyFor(wire.amount) }),
      metadata: { captureKey },
    };
    const path = `v2/payments/${encodeURIComponent(wire.paymentId)}/captures`;
    await this.sendOnce<object>(
      wire,
      'capture',
      () => this._listOf(native, wire.paymentId, 'captures', captureKey, signal),
      () => this._post<object>(native, path, body, signal, wire),
      // `400` without a code: a key Mollie knows with another body.
      (e) => this.statusOf(e) === 400,
    );
    return this.readBack('capture', async () =>
      this._paymentOf(await this._read(native, wire.paymentId, signal)),
    );
  }

  /**
   * Releases the authorization of an `authorized` payment
   * (`POST .../release-authorization`), cancels any other (`DELETE /v2/payments/{id}`); Mollie
   * refuses one that can no longer be canceled (422).
   */
  protected override async cancelPayment(
    native: HttpClient,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const path = `v2/payments/${encodeURIComponent(wire.paymentId)}`;
    const current = await this.readFirst('cancel', () =>
      this._read(native, wire.paymentId, signal),
    );
    if (current.status === 'authorized') {
      await this._post<unknown>(native, `${path}/release-authorization`, {}, signal, wire);
      return this.readBack('cancel', async () =>
        this._paymentOf(await this._read(native, wire.paymentId, signal)),
      );
    }
    if (current.status === 'canceled') {
      // A cancel asked again after its answer was lost: Mollie would refuse it.
      return this.readFirst('cancel', () => Promise.resolve(this._paymentOf(current)));
    }
    const { body } = await native.delete<MolliePayment>(path, { signal, retry: false });
    return this._paymentOf(body);
  }

  /**
   * A refund of `amount`, or of all that is left (read first: Mollie needs an amount).
   * @throws {PaymentInvalidError} `reason` above 255 characters; {PaymentRejectedError} for a
   * payment with nothing left to refund.
   */
  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    if (wire.reason !== undefined && wire.reason.length > MAX_DESCRIPTION) {
      this.refuse('refund', 'reason');
    }
    const amount =
      wire.amount === undefined
        ? await this.readFirst('refund', async () =>
            this._leftOf(await this._read(native, wire.paymentId, signal)),
          )
        : this._moneyFor(wire.amount);
    if (amount === undefined) {
      return this._refundOf(await this._refundMade(native, wire, signal), wire.paymentId);
    }
    const body = {
      amount,
      ...(wire.reason === undefined ? {} : { description: wire.reason }),
      // The key too, so a repeat finds its own refund.
      metadata: {
        ...(wire.reference === undefined ? {} : { reference: wire.reference }),
        refundKey: this.markOf(wire),
      },
    };
    const path = `v2/payments/${encodeURIComponent(wire.paymentId)}/refunds`;
    const refund = await this.sendOnce(
      wire,
      'refund',
      () => this._listOf(native, wire.paymentId, 'refunds', this.markOf(wire), signal),
      () => this._post<MollieRefund>(native, path, body, signal, wire),
      // `400` without a code: a key Mollie knows with another body.
      (e) => this.statusOf(e) === 400,
    );
    return this._refundOf(refund, wire.paymentId);
  }

  /**
   * The refund of the key (in its metadata), made by a call whose answer was lost.
   * @throws {PaymentOutcomeUnknownError} `nothing-left` when none has it, with the `refundId` of the
   * one refund that has the reference; {PaymentRejectedError} for a call without a key and such a
   * refund.
   */
  private async _refundMade(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<MollieRefund> {
    const { reference } = wire;
    const refusal = new PaymentRejectedError({
      connection: this.name,
      driver: this.tech,
      op: 'refund',
    });
    if (wire.isKeyGiven !== true && reference === undefined) {
      throw refusal;
    }
    const refunds = await this.readFirst('refund', () =>
      this._listOf(native, wire.paymentId, 'refunds', this.markOf(wire), signal),
    );
    const made = this.madeOnce(wire, 'refund', refunds);
    if (made === undefined) {
      const named = refunds.all.filter(
        (r) => reference !== undefined && r.metadata?.['reference'] === reference,
      );
      throw this.nothingLeft(wire, refusal, named.length === 1 ? named[0]?.id : undefined);
    }
    return made;
  }

  /**
   * The refunds or captures of a payment that took or take money, page after page until one has the
   * mark.
   */
  private async _listOf(
    native: HttpClient,
    paymentId: string,
    kind: 'refunds' | 'captures',
    mark: string,
    signal: AbortSignal,
  ): Promise<MollieFound> {
    const all: MollieRefund[] = [];
    let from: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const { body } = await native.get<MollieRefunds>(
        `v2/payments/${encodeURIComponent(paymentId)}/${kind}`,
        {
          query: { limit: LIST_PAGE, ...(from === undefined ? {} : { from }) },
          signal,
          retry: false,
        },
      );
      const taken = (body._embedded?.[kind] ?? []).filter(
        (r) => r.status !== 'failed' && r.status !== 'canceled',
      );
      all.push(...taken);
      const answer = taken.find(
        (r) => r.metadata?.[kind === 'refunds' ? 'refundKey' : 'captureKey'] === mark,
      );
      // Only the cursor of the link is used; the driver never follows an address of an answer.
      const next = body._links?.next?.href;
      from = next === undefined ? undefined : (URL.parse(next)?.searchParams.get('from') ?? '');
      if (answer !== undefined || next === undefined) {
        const made =
          answer === undefined ? undefined : { answer, amount: this._amountOf(answer.amount) };
        return { all, made, isComplete: true };
      }
      if (from === '') {
        break;
      }
    }
    return { all, isComplete: false };
  }

  private _refundOf(refund: MollieRefund, paymentId: string): PaymentRefund {
    const money = this._amountOf(refund.amount);
    if (typeof refund.id !== 'string' || typeof refund.status !== 'string' || money === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id: refund.id,
      paymentId: refund.paymentId ?? paymentId,
      status: REFUND_STATUSES[refund.status] ?? 'pending',
      providerStatus: refund.status,
      amount: money,
    };
  }

  /**
   * A next-gen webhook (`X-Mollie-Signature: sha256=<hex>`, the HMAC-SHA256 of the raw body with
   * the signing secret), or a classic one (`id=tr_...`): the payment of the id is read from the
   * API, so nothing of the notification but the id is trusted.
   * @throws {DeveloperError} `leyyo.payment.mollie.missing-webhook-secret` for a signed
   * notification without the secret.
   */
  protected override async verifyNotification(
    native: HttpClient,
    wire: WireNotification,
    signal: AbortSignal,
  ): Promise<readonly PaymentEvent[]> {
    const signature = wire.headers['x-mollie-signature'];
    if (signature !== undefined) {
      return [this._signedEventOf(wire, signature)];
    }
    const form = new URLSearchParams(wire.text);
    const id = form.get('id') ?? '';
    if (!PAYMENT_ID.test(id) || [...form.keys()].length !== 1) {
      this.unverified('no-signature');
    }
    let payment: Payment;
    try {
      payment = this._paymentOf(await this._read(native, id, signal));
    } catch (e) {
      if (this.mapError(e, 'verify') instanceof PaymentNotFoundError) {
        this.unverified('unknown-payment');
      }
      throw e;
    }
    return [
      {
        type: 'payment.updated',
        paymentId: payment.id,
        status: payment.status,
        amount: payment.amount,
        ...(payment.reference === undefined ? {} : { reference: payment.reference }),
      },
    ];
  }

  protected errorClassOf(e: unknown): PaymentErrorClass | undefined {
    // The signal of the call ran out, or the client's own limit.
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
      return PaymentTimeoutError;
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

  /**
   * The body of a new payment.
   * @throws {PaymentInvalidError} `description` above 255 characters, `metadata` above 1 kB,
   * `locale` Mollie has no page in, `return-url` without one unless the payment is made without
   * the customer (`isUnattended`).
   */
  private _bodyOf(
    wire: WireOrder,
    op: PaymentOperation,
    isUnattended = false,
  ): Readonly<Record<string, unknown>> {
    const { webhookUrl } = this.resolved();
    const description = wire.description ?? wire.reference;
    if (description.length > MAX_DESCRIPTION) {
      this.refuse(op, 'description');
    }
    const metadata = { ...wire.metadata, reference: wire.reference };
    if (wire.metadata !== undefined && 'reference' in wire.metadata) {
      this.refuse(op, 'metadata');
    }
    if (Buffer.byteLength(JSON.stringify(metadata), 'utf8') > MAX_METADATA_BYTES) {
      this.refuse(op, 'metadata');
    }
    if (wire.returnUrl === undefined && !isUnattended) {
      // Only a payment made without the customer (a charged mandate) needs no page to return to.
      this.refuse(op, 'return-url');
    }
    const locale = wire.locale === undefined ? undefined : this._localeOf(wire.locale, op);
    return {
      amount: this._moneyFor(wire.amount),
      description,
      ...(wire.returnUrl === undefined ? {} : { redirectUrl: wire.returnUrl }),
      ...(wire.cancelUrl === undefined ? {} : { cancelUrl: wire.cancelUrl }),
      ...(webhookUrl === undefined ? {} : { webhookUrl }),
      ...(locale === undefined ? {} : { locale }),
      ...(wire.capture === 'manual' ? { captureMode: 'manual' } : {}),
      ...(wire.customer?.email === undefined
        ? {}
        : { billingAddress: { email: wire.customer.email } }),
      ...(wire.hasItems ? { lines: this._linesOf(wire, op) } : {}),
      metadata,
    };
  }

  /**
   * The order lines of a payment, from the items the request gave: Klarna, in3, Billie, Riverty
   * and vouchers need them, the other methods keep them. Each line's `totalAmount` is its quantity
   * times its unit price, so the lines add up to the amount as Mollie checks.
   * @throws {PaymentInvalidError} `items` for a name above 255 characters or an id above 64.
   */
  private _linesOf(
    wire: WireOrder,
    op: PaymentOperation,
  ): readonly Readonly<Record<string, unknown>>[] {
    return wire.items.map((i) => {
      if (i.name.length > MAX_DESCRIPTION || (i.id !== undefined && i.id.length > MAX_SKU)) {
        this.refuse(op, 'items');
      }
      return {
        description: i.name,
        quantity: i.quantity,
        unitPrice: this._moneyFor(i.unitAmount),
        totalAmount: this._moneyFor(i.total),
        ...(i.id === undefined ? {} : { sku: i.id }),
      };
    });
  }

  /**
   * A locale of Mollie: `tr-TR` as `tr_TR`, a language alone as its usual country.
   * @throws {PaymentInvalidError} `locale` for one Mollie has no page in.
   */
  private _localeOf(locale: string, op: PaymentOperation): string {
    const [language = '', country] = locale.split('-');
    const mapped =
      country === undefined ? LANGUAGES[language] : `${language}_${country.toUpperCase()}`;
    if (mapped === undefined || !LOCALES.has(mapped)) {
      this.refuse(op, 'locale');
    }
    return mapped;
  }

  /** `GET` of a payment. */
  private async _read(native: HttpClient, id: string, signal: AbortSignal): Promise<MolliePayment> {
    const { body } = await native.get<MolliePayment>(`v2/payments/${encodeURIComponent(id)}`, {
      signal,
      retry: false,
    });
    return body;
  }

  /** A `POST` of JSON with the call's `Idempotency-Key`. */
  private async _post<T>(
    native: HttpClient,
    path: string,
    body: unknown,
    signal: AbortSignal,
    wire: { readonly idempotencyKey: string },
  ): Promise<T> {
    const answer = await native.post<T>(path, body, {
      headers: { 'Idempotency-Key': wire.idempotencyKey },
      signal,
      retry: false,
    });
    return answer.body;
  }

  /** An amount as Mollie takes it: the currency and the value with its digits. */
  private _moneyFor(amount: WireAmount): { currency: string; value: string } {
    return { currency: amount.currency, value: amount.decimal };
  }

  /**
   * What is left to refund of a payment: `amountRemaining`, never above what was taken
   * (`amountCaptured`, else `amount`) less `amountRefunded`. Mollie's docs do not bound
   * `amountRemaining` by the payment, so a full refund never sends more than it took.
   * @throws {PaymentProviderError} for a payment without them; {PaymentRejectedError} when nothing
   * was captured. `undefined` when nothing is left.
   */
  private _leftOf(payment: MolliePayment): { currency: string; value: string } | undefined {
    const remaining = this._amountOf(payment.amountRemaining);
    const taken = this._amountOf(payment.amountCaptured) ?? this._amountOf(payment.amount);
    if (remaining === undefined || taken === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    if (taken.value === 0) {
      throw this.notCaptured();
    }
    const refunded = this._amountOf(payment.amountRefunded)?.value ?? 0;
    const left = Math.min(remaining.value, taken.value - refunded);
    if (left <= 0) {
      return undefined;
    }
    const { currency } = remaining;
    return { currency, value: paymentCurrencyTool.toDecimal(left, currency) };
  }

  /** An amount of Mollie in minor units; `undefined` when it cannot be read. */
  private _amountOf(money: MollieMoney | undefined): PaymentAmount | undefined {
    const { currency, value } = money ?? {};
    if (currency === undefined || value === undefined) {
      return undefined;
    }
    const minor = paymentCurrencyTool.toMinor(value, currency);
    return minor === undefined ? undefined : { value: minor, currency };
  }

  /**
   * A payment, mapped: a paid one with refunds is `refunded` or `partially-refunded`.
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(payment: MolliePayment): Payment {
    const { id, status } = payment;
    const amount = this._amountOf(payment.amount);
    if (typeof id !== 'string' || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const refunded = this._amountOf(payment.amountRefunded);
    const captured = this._amountOf(payment.amountCaptured);
    let mapped = STATUSES[status] ?? 'pending';
    if (mapped === 'succeeded' && refunded !== undefined && refunded.value > 0) {
      mapped =
        refunded.value >= (captured?.value ?? amount.value) ? 'refunded' : 'partially-refunded';
    }
    const url = payment._links?.checkout?.href;
    const reference = payment.metadata?.reference;
    const failure = payment.details?.failureReason;
    return {
      id,
      status: mapped,
      providerStatus: status,
      amount,
      ...(captured === undefined || captured.value === 0 ? {} : { capturedAmount: captured }),
      ...(refunded === undefined || refunded.value === 0 ? {} : { refundedAmount: refunded }),
      ...(typeof reference === 'string' ? { reference } : {}),
      ...(mapped === 'failed' && failure !== undefined ? { failure } : {}),
      ...(mapped === 'requires-action' && url !== undefined
        ? { action: { kind: 'redirect' as const, url } }
        : {}),
    };
  }

  /**
   * A next-gen event, its signature checked.
   * @throws {DeveloperError} `leyyo.payment.mollie.missing-webhook-secret`.
   */
  private _signedEventOf(wire: WireNotification, signature: string): PaymentEvent {
    const { webhookSecret } = this.resolved();
    if (webhookSecret === undefined || webhookSecret === '') {
      throw new DeveloperError(
        'leyyo.payment.mollie.missing-webhook-secret',
        'Verifying a signed Mollie notification needs the signing secret of the webhook',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Next-gen webhooks of Mollie are signed in X-Mollie-Signature with the secret shown when the webhook was made.',
          fix: 'Give PAYMENT_MOLLIE_WEBHOOK_SECRET, the signing secret of the webhook in the Mollie dashboard.',
        },
      );
    }
    const expected = webhookHmac.hmac('sha256', webhookSecret, wire.bytes, 'hex');
    if (!webhookHmac.isEqual(`sha256=${expected}`, signature)) {
      this.unverified('signature');
    }
    let event: MollieEvent;
    try {
      event = JSON.parse(wire.text) as MollieEvent;
    } catch {
      return this.unverified('body');
    }
    const type = event.type ?? 'unknown';
    const time = event.createdAt === undefined ? undefined : new Date(event.createdAt);
    const base = {
      ...(event.id === undefined ? {} : { id: event.id }),
      type,
      ...(time === undefined || Number.isNaN(time.getTime()) ? {} : { occurredAt: time }),
    };
    if (!type.startsWith('payment.')) {
      return base;
    }
    const entity = event._embedded?.entity;
    const status = STATUSES[type.slice('payment.'.length)];
    const amount = this._amountOf(entity?.amount);
    const reference = entity?.metadata?.reference;
    return {
      ...base,
      ...(event.entityId === undefined ? {} : { paymentId: event.entityId }),
      ...(status === undefined ? {} : { status }),
      ...(amount === undefined ? {} : { amount }),
      ...(typeof reference === 'string' ? { reference } : {}),
    };
  }
}
