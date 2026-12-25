import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentConflictError,
  PaymentDeclinedError,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentRejectedError,
  PaymentSetup,
  PaymentTimeoutError,
  paymentCurrencyTool,
  type Payment,
  type PaymentAmount,
  type PaymentCheckout,
  type PaymentDispute,
  type PaymentDisputeStatus,
  type PaymentErrorClass,
  type PaymentEvent,
  type PaymentFeature,
  type PaymentHook,
  type PaymentOperation,
  type PaymentRefund,
  type PaymentRefundStatus,
  type PaymentSavedCustomer,
  type PaymentSavedMethod,
  type PaymentSettings,
  type PaymentStatus,
  type WireAmount,
  type WireCancel,
  type WireCapture,
  type WireCheckout,
  type WireCreate,
  type WireCustomerSave,
  type WireDisputeAnswer,
  type WireMethodDelete,
  type WireMethodSave,
  type WireNotification,
  type WireRefund,
  type WireSplit,
  type WireSplitRelease,
  type PaymentTransport,
} from '@leyyo/payment';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  PAYMENT_STRIPE_BASE_URL,
  PaymentStripeConfig,
  type PaymentStripeOptions,
} from './config/stripe.config.ts';
import { stripeShares, type StripeTransfer } from './shares.ts';
import { stripeWire, type StripeFields } from './wire.ts';

const DAY_MS = 86_400_000;

/** The setup of `PaymentStripe`: `.configure(...)`, `.attach()`. */
export class PaymentStripeSetup extends PaymentSetup<PaymentStripe, PaymentStripeOptions> {}

/** A Charge, as `latest_charge` is expanded. */
interface StripeCharge {
  readonly amount_captured?: number;
  readonly amount_refunded?: number;
  readonly payment_intent?: string | null;
  readonly id?: string;
  readonly application_fee_amount?: number | null;
}

/** A PaymentIntent, with what the driver reads. */
interface StripeIntent {
  readonly id?: string;
  readonly object?: string;
  readonly status?: string;
  readonly amount?: number;
  readonly amount_received?: number;
  readonly currency?: string;
  readonly client_secret?: string | null;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly next_action?: { readonly redirect_to_url?: { readonly url?: string } } | null;
  readonly last_payment_error?: { readonly code?: string; readonly decline_code?: string } | null;
  readonly latest_charge?: StripeCharge | string | null;
  readonly application_fee_amount?: number | null;
  readonly transfer_data?: { readonly destination?: string } | null;
  readonly transfer_group?: string | null;
}

/** A Checkout Session, with what the driver reads. */
interface StripeSession {
  readonly id?: string;
  readonly url?: string | null;
  readonly payment_intent?: string | null;
  readonly expires_at?: number;
  readonly client_reference_id?: string | null;
  readonly amount_total?: number | null;
  readonly currency?: string | null;
  readonly payment_status?: string;
}

/** A Refund, with what the driver reads. */
interface StripeRefund {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: number;
  readonly currency?: string;
  readonly payment_intent?: string | null;
  readonly metadata?: Readonly<Record<string, string>> | null;
}

/** A Dispute, with what the driver reads. */
interface StripeDispute {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: number;
  readonly currency?: string;
  readonly reason?: string;
  readonly payment_intent?: string | null;
  readonly evidence_details?: { readonly due_by?: number | null } | null;
}

/** A Customer, with what the driver reads. */
interface StripeCustomer {
  readonly id?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

/** The last digits and the expiry of a PaymentMethod's card or account. */
interface StripeMethodDetails {
  readonly brand?: string;
  readonly last4?: string;
  readonly exp_month?: number;
  readonly exp_year?: number;
}

/**
 * A PaymentMethod, with what the driver reads: never its fingerprint, its billing details or the
 * cardholder's name.
 */
interface StripeMethod {
  readonly id?: string;
  readonly type?: string;
  readonly customer?: string | null;
  readonly card?: StripeMethodDetails;
  readonly sepa_debit?: StripeMethodDetails;
  readonly us_bank_account?: StripeMethodDetails;
}

/** A page of a list. */
interface StripeList<T> {
  readonly data?: readonly T[];
  readonly has_more?: boolean;
}

/** An Event of a webhook. */
interface StripeEvent {
  readonly id?: string;
  readonly type?: string;
  readonly created?: number;
  readonly data?: { readonly object?: Readonly<Record<string, unknown>> };
}

/** The body of Stripe's errors. */
interface StripeError {
  readonly error?: {
    readonly type?: string;
    readonly code?: string;
    /** The issuer's reason of a declined card (`insufficient_funds`). */
    readonly decline_code?: string;
  };
}

/** The three-decimal currencies, whose amounts Stripe takes only with a last digit of 0. */
const THREE_DECIMALS = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);

/** How long a Checkout Session may stay open: 30 minutes to 24 hours. */
const MIN_SESSION_MS = 30 * 60 * 1000;
const MAX_SESSION_MS = 24 * 60 * 60 * 1000;

/** The metadata key of the reference of an order on the PaymentIntent. */
const REFERENCE_KEY = 'reference';

/** The most metadata keys Stripe keeps. */
const MAX_METADATA = 50;

/** The statuses of a PaymentIntent. */
const STATUSES: Readonly<Record<string, PaymentStatus>> = {
  requires_payment_method: 'requires-action',
  requires_confirmation: 'requires-action',
  requires_action: 'requires-action',
  processing: 'pending',
  requires_capture: 'authorized',
  succeeded: 'succeeded',
  canceled: 'canceled',
};

/** The statuses of a Refund. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  pending: 'pending',
  requires_action: 'pending',
  succeeded: 'succeeded',
  failed: 'failed',
  canceled: 'canceled',
};

/** Stripe's error codes (`error.code`) that say more than the status. */
const CODES: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  resource_missing: PaymentNotFoundError,
  lock_timeout: PaymentQuotaError,
  rate_limit: PaymentQuotaError,
  api_key_expired: PaymentAuthenticationError,
  secret_key_required: PaymentAuthenticationError,
};

/**
 * The statuses of a Dispute: the `warning_` ones are an inquiry (an early fraud warning of the
 * card scheme: no money was taken back), closed in the merchant's favour.
 */
const DISPUTE_STATUSES: Readonly<Record<string, PaymentDisputeStatus>> = {
  warning_needs_response: 'inquiry',
  warning_under_review: 'under-review',
  warning_closed: 'won',
  needs_response: 'needs-response',
  under_review: 'under-review',
  won: 'won',
  lost: 'lost',
};

/** How many records a page of a list holds, and how many pages are read at most. */
const LIST_PAGE = 100;
const MAX_LIST_PAGES = 10;

/** How often a transfer whose saved failure Stripe answers again is tried under a new key. */
const MAX_KEYS = 10;

/** Stripe's error types (`error.type`) that say more than the status. */
const TYPES: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  card_error: PaymentDeclinedError,
  idempotency_error: PaymentConflictError,
};

/** The records of a list, and whether they are all of them. */
interface StripeAll<T> {
  readonly records: readonly T[];
  readonly isComplete: boolean;
}

/**
 * Stripe over its API v1 through `HttpClient` of `@leyyo/http`, without the SDK: a form body,
 * the secret key as a bearer token, `Idempotency-Key` on every call that changes something.
 * `create` is a PaymentIntent (confirmed with a `paymentMethod`), `checkout` a Checkout Session,
 * `refund` a Refund; notifications are verified with `Stripe-Signature`. Opening makes no call.
 */
export class PaymentStripe extends PaymentBase<HttpClient, PaymentStripeOptions> {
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
    'get-dispute',
    'answer-dispute',
    'saved-customers',
    'saved-methods',
    'splits',
    'release-split',
    'hold-split',
  ];

  /** Stripe keeps a key for at least 24 hours. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<PaymentOperation, number>>> = {
    create: DAY_MS,
  };

  /** The setup of a Stripe connection; `main` without a name. */
  static create(name?: string): PaymentStripeSetup {
    return new PaymentStripeSetup(
      name,
      (settings, n, _library, hooks) => new PaymentStripe(n, settings, hooks),
      PaymentStripeConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentStripeOptions, PaymentStripeOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('stripe', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentStripeOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call (a restricted key may read nothing but what it changes).
   * @throws {DeveloperError} `leyyo.payment.stripe.missing-key`.
   */
  protected open(): Promise<HttpClient> {
    const { secretKey, apiVersion, baseUrl, callTimeoutMs } = this.resolved();
    if (!/^(sk|rk)_/.test(secretKey)) {
      throw new DeveloperError(
        'leyyo.payment.stripe.missing-key',
        'A Stripe connection needs a secret or restricted key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Stripe takes the secret key (sk_...) or a restricted key (rk_...) as a bearer token; a publishable key (pk_...) belongs to the browser.',
          fix: 'Give PAYMENT_STRIPE_SECRET_KEY=sk_test_... (or sk_live_..., rk_...).',
        },
      );
    }
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'stripe',
        baseUrl: baseUrl ?? PAYMENT_STRIPE_BASE_URL,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        tokenProvider: () => secretKey,
        ...(apiVersion === undefined ? {} : { headers: { 'Stripe-Version': apiVersion } }),
        // 0 leaves the time to the client's provider.
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    );
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  protected override async createPayment(
    native: HttpClient,
    wire: WireCreate,
    signal: AbortSignal,
  ): Promise<Payment> {
    const confirm = wire.paymentMethod !== undefined;
    const fields: StripeFields = {
      amount: this._amountOf(wire.amount, 'create'),
      currency: wire.amount.currency.toLowerCase(),
      description: wire.description,
      metadata: this._metadataOf(wire, 'create'),
      capture_method: wire.capture === 'manual' ? 'manual' : undefined,
      payment_method: wire.paymentMethod,
      // The customer of a saved method; Stripe charges an attached method only with it.
      customer: wire.customerId,
      confirm: confirm ? true : undefined,
      return_url: confirm ? wire.returnUrl : undefined,
      // Without a return address a confirmed payment must not need a redirect.
      automatic_payment_methods:
        confirm && wire.returnUrl === undefined
          ? { enabled: true, allow_redirects: 'never' }
          : undefined,
      ...this._shareOf(wire, 'create'),
      expand: ['latest_charge'],
    };
    const intent = await this._post<StripeIntent>(
      native,
      'v1/payment_intents',
      fields,
      signal,
      wire,
    );
    return this._paymentOf(intent);
  }

  protected override async createCheckout(
    native: HttpClient,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    const currency = wire.amount.currency.toLowerCase();
    const metadata = this._metadataOf(wire, 'checkout');
    const fields: StripeFields = {
      mode: 'payment',
      success_url: wire.returnUrl,
      cancel_url: wire.cancelUrl,
      client_reference_id: wire.reference,
      customer_email: wire.customer?.email,
      locale: wire.locale,
      expires_at: this._expiresOf(wire.expiresAt),
      metadata,
      line_items: wire.items.map((i) => ({
        quantity: i.quantity,
        price_data: {
          currency,
          unit_amount: this._amountOf(i.unitAmount, 'checkout'),
          product_data: { name: i.name },
        },
      })),
      payment_intent_data: {
        capture_method: wire.capture === 'manual' ? 'manual' : undefined,
        description: wire.description,
        metadata,
        ...this._shareOf(wire, 'checkout'),
      },
    };
    const session = await this._post<StripeSession>(
      native,
      'v1/checkout/sessions',
      fields,
      signal,
      wire,
    );
    const { id, url } = session;
    if (typeof id !== 'string' || typeof url !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    return {
      id,
      url,
      ...(typeof session.payment_intent === 'string' ? { paymentId: session.payment_intent } : {}),
      ...(typeof session.expires_at === 'number'
        ? { expiresAt: new Date(session.expires_at * 1000) }
        : {}),
    };
  }

  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._paymentOf(await this._intentOf(native, paymentId, signal));
  }

  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const fields: StripeFields = {
      amount_to_capture:
        wire.amount === undefined ? undefined : this._amountOf(wire.amount, 'capture'),
      ...(await this._captureShareOf(native, wire, signal)),
      expand: ['latest_charge'],
    };
    const path = `v1/payment_intents/${encodeURIComponent(wire.paymentId)}/capture`;
    return this._paymentOf(await this._post<StripeIntent>(native, path, fields, signal, wire));
  }

  protected override async cancelPayment(
    native: HttpClient,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const path = `v1/payment_intents/${encodeURIComponent(wire.paymentId)}/cancel`;
    const fields: StripeFields = { expand: ['latest_charge'] };
    return this._paymentOf(await this._post<StripeIntent>(native, path, fields, signal, wire));
  }

  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const refund = await this._refundOf(native, wire, signal);
    const { id, status } = refund;
    const amount = stripeWire.moneyOf(refund.amount, refund.currency);
    if (typeof id !== 'string' || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id,
      paymentId: refund.payment_intent ?? wire.paymentId,
      status: REFUND_STATUSES[status] ?? 'pending',
      providerStatus: status,
      amount,
    };
  }

  protected override async readDispute(
    native: HttpClient,
    disputeId: string,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    const { body } = await native.get<StripeDispute>(
      `v1/disputes/${encodeURIComponent(disputeId)}`,
      { signal, retry: false },
    );
    return this._disputeOf(body, 'get-dispute');
  }

  /**
   * An answer to a dispute: `accept` closes it (`POST /v1/disputes/{id}/close`, the dispute is
   * lost and cannot be opened again), `contest` sends the text as `evidence[uncategorized_text]`
   * with `submit: true`, in one call; Stripe takes one submission.
   */
  protected override async answerPaymentDispute(
    native: HttpClient,
    wire: WireDisputeAnswer,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    const id = encodeURIComponent(wire.disputeId);
    const dispute =
      wire.action === 'accept'
        ? await this._post<StripeDispute>(native, `v1/disputes/${id}/close`, {}, signal, wire)
        : await this._post<StripeDispute>(
            native,
            `v1/disputes/${id}`,
            { evidence: { uncategorized_text: wire.evidence }, submit: true },
            signal,
            wire,
          );
    return this._disputeOf(dispute, 'answer-dispute');
  }

  /**
   * A Customer: the name, the e-mail, the phone and the address; the application's own id goes
   * into its metadata (`reference`). The IP address and the national id are not kept.
   */
  protected override async saveProviderCustomer(
    native: HttpClient,
    wire: WireCustomerSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedCustomer> {
    const { id: reference, name, email, phone, address } = wire.customer;
    const fields: StripeFields = {
      name,
      email,
      phone,
      address:
        address === undefined
          ? undefined
          : {
              line1: address.line,
              city: address.city,
              postal_code: address.postalCode,
              country: address.country,
            },
      metadata: reference === undefined ? undefined : { [REFERENCE_KEY]: reference },
    };
    const customer = await this._post<StripeCustomer>(native, 'v1/customers', fields, signal, wire);
    if (typeof customer.id !== 'string') {
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op: 'save-customer',
      });
    }
    const kept = customer.metadata?.[REFERENCE_KEY] ?? reference;
    return { id: customer.id, ...(kept === undefined ? {} : { reference: kept }) };
  }

  /** Deletes the Customer; Stripe detaches its payment methods with it. */
  protected override async deleteProviderCustomer(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<void> {
    await native.delete(`v1/customers/${encodeURIComponent(customerId)}`, {
      signal,
      retry: false,
    });
  }

  /** Attaches the PaymentMethod (`pm_...`) that Stripe.js or Elements made to the Customer. */
  protected override async savePaymentMethod(
    native: HttpClient,
    wire: WireMethodSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedMethod> {
    if (!wire.paymentMethod.startsWith('pm_')) {
      // Only a PaymentMethod attaches; a token or a card number never does.
      this.refuse('save-method', 'payment-method');
    }
    const path = `v1/payment_methods/${encodeURIComponent(wire.paymentMethod)}/attach`;
    const method = await this._post<StripeMethod>(
      native,
      path,
      { customer: wire.customerId },
      signal,
      wire,
    );
    return this._methodOf(method, 'save-method');
  }

  /** The Customer's PaymentMethods of every type, page by page (100 each, 10 pages at most). */
  protected override async listPaymentMethods(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly PaymentSavedMethod[]> {
    const path = `v1/customers/${encodeURIComponent(customerId)}/payment_methods`;
    const { records: methods } = await this._listOf<StripeMethod>(native, path, {}, signal);
    return methods.map((i) => this._methodOf(i, 'list-methods'));
  }

  /** Detaches the PaymentMethod from its Customer; a detached one cannot be used again. */
  protected override async deletePaymentMethod(
    native: HttpClient,
    wire: WireMethodDelete,
    signal: AbortSignal,
  ): Promise<void> {
    const path = `v1/payment_methods/${encodeURIComponent(wire.methodId)}/detach`;
    await native.post(path, '', {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal,
      retry: false,
    });
  }

  /**
   * Transfers a seller's share (`POST /v1/transfers`, out of the payment's charge) for a payment of
   * several sellers, less what refunds took from it. What was transferred before is not sent again;
   * the one seller of a destination charge has the money already.
   * @throws {PaymentInvalidError} `seller` for one the payment has no share of;
   * {PaymentRejectedError} (`not-paid`) for a payment not taken or given back whole.
   */
  protected override async releasePaymentSplit(
    native: HttpClient,
    wire: WireSplitRelease,
    signal: AbortSignal,
  ): Promise<void> {
    const op = 'release-split';
    const { paymentId, seller } = wire;
    const intent = await this.readFirst(op, () => this._intentOf(native, paymentId, signal));
    if (intent.transfer_data?.destination === seller) {
      return;
    }
    const share = stripeShares.of(intent).get(seller) ?? this.refuse(op, 'seller');
    const { status } = this._paymentOf(intent);
    const charge = typeof intent.latest_charge === 'object' ? intent.latest_charge?.id : undefined;
    if ((status !== 'succeeded' && status !== 'partially-refunded') || charge === undefined) {
      this._rejected(op, 'not-paid');
    }
    const [allTransfers, allRefunds] = await this.readFirst(op, () =>
      Promise.all([
        this._transfersOf(native, intent, signal),
        this._refundsOf(native, paymentId, signal),
      ]),
    );
    const transfers = this._wholeOf(allTransfers, op);
    const refunds = this._wholeOf(allRefunds, op);
    const due = share.amount - stripeShares.refundedOf(refunds, seller);
    const amount = due - stripeShares.sentOf(transfers, seller);
    if (amount <= 0) {
      return;
    }
    // Two calls at once see the same transfers, so they send one key and Stripe makes one transfer.
    const made = transfers.filter((t) => t.destination === seller).length;
    await this._move(
      native,
      'v1/transfers',
      {
        amount,
        currency: intent.currency,
        destination: seller,
        source_transaction: charge,
        metadata: { [REFERENCE_KEY]: share.reference },
      },
      `release-${paymentId}-${seller}-${String(made)}`,
      signal,
    );
  }

  /**
   * Takes a seller's transfers of a payment of several sellers back
   * (`POST /v1/transfers/{id}/reversals`), as far as the seller's balance at Stripe has the money.
   * @throws {PaymentInvalidError} `seller` for one the payment has no share of;
   * {PaymentRejectedError} (`destination-charge`) for a payment of one seller, which Stripe never
   * holds.
   */
  protected override async holdPaymentSplit(
    native: HttpClient,
    wire: WireSplitRelease,
    signal: AbortSignal,
  ): Promise<void> {
    const op = 'hold-split';
    const intent = await this.readFirst(op, () => this._intentOf(native, wire.paymentId, signal));
    if (intent.transfer_data?.destination === wire.seller) {
      this._rejected(op, 'destination-charge');
    }
    if (!stripeShares.of(intent).has(wire.seller)) {
      this.refuse(op, 'seller');
    }
    const all = await this.readFirst(op, () => this._transfersOf(native, intent, signal));
    const transfers = this._wholeOf(all, op);
    await this._takeBack(native, transfers, wire.seller, 0, signal);
  }

  /**
   * Verifies `Stripe-Signature`: `t=<seconds>,v1=<hex>[,v1=...]`, the HMAC-SHA256 of
   * `<t>.<raw body>` with the webhook's signing secret; any `v1` that matches (several during a
   * secret's roll), the timestamp within `webhookToleranceMs`.
   * @throws {DeveloperError} `leyyo.payment.stripe.missing-webhook-secret`.
   */
  protected override verifyNotification(
    _native: HttpClient,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const { webhookSecret } = this.resolved();
    if (webhookSecret === undefined || webhookSecret === '') {
      throw new DeveloperError(
        'leyyo.payment.stripe.missing-webhook-secret',
        'Verifying a Stripe notification needs the signing secret of the webhook endpoint',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Stripe signs every webhook with the secret of its endpoint (whsec_...); without it nothing can be verified.',
          fix: 'Give PAYMENT_STRIPE_WEBHOOK_SECRET=whsec_... from the endpoint in the Dashboard (or `stripe listen`).',
        },
      );
    }
    const problem = stripeWire.signatureProblem(
      wire.headers['stripe-signature'],
      wire.bytes,
      webhookSecret,
      this.webhookToleranceMs,
    );
    if (problem !== undefined) {
      this.unverified(problem);
    }
    return Promise.resolve([this._eventOf(JSON.parse(wire.text) as StripeEvent)]);
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { error } = (e.sensitive['body'] ?? {}) as StripeError;
    return error?.decline_code ?? error?.code;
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
    const { error } = (e.sensitive['body'] ?? {}) as StripeError;
    const byCode = error?.code === undefined ? undefined : CODES[error.code];
    const byType = error?.type === undefined ? undefined : TYPES[error.type];
    if (byCode !== undefined || byType !== undefined) {
      return byCode ?? byType;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /** A PaymentIntent with its latest charge. */
  private async _intentOf(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<StripeIntent> {
    const { body } = await native.get<StripeIntent>(
      `v1/payment_intents/${encodeURIComponent(paymentId)}`,
      { query: { 'expand[]': 'latest_charge' }, signal, retry: false },
    );
    return body;
  }

  /** All records of a list, page by page. */
  private async _listOf<T extends { readonly id?: string }>(
    native: HttpClient,
    path: string,
    query: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<StripeAll<T>> {
    const records: T[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const { body } = await native.get<StripeList<T>>(path, {
        query: {
          ...query,
          limit: String(LIST_PAGE),
          ...(after === undefined ? {} : { starting_after: after }),
        },
        signal,
        retry: false,
      });
      const data = body.data ?? [];
      records.push(...data);
      after = data.at(-1)?.id;
      if (body.has_more !== true) {
        return { records, isComplete: true };
      }
      if (after === undefined) {
        break;
      }
    }
    return { records, isComplete: false };
  }

  /**
   * The records of a list a sum of money is made from.
   * @throws {PaymentOutcomeUnknownError} `unknown-key` when the list is longer than the driver
   * reads: what was done before cannot be told, so nothing is sent.
   */
  private _wholeOf<T>({ records, isComplete }: StripeAll<T>, op: PaymentOperation): readonly T[] {
    if (!isComplete) {
      throw this.unknownKey(op);
    }
    return records;
  }

  /** The transfers made for a payment of several sellers. */
  private _transfersOf(
    native: HttpClient,
    intent: StripeIntent,
    signal: AbortSignal,
  ): Promise<StripeAll<StripeTransfer>> {
    const { transfer_group: group } = intent;
    return typeof group === 'string'
      ? this._listOf(native, 'v1/transfers', { transfer_group: group }, signal)
      : Promise.resolve({ records: [], isComplete: true });
  }

  /** The refunds of a payment. */
  private _refundsOf(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<StripeAll<StripeRefund>> {
    return this._listOf(native, 'v1/refunds', { payment_intent: paymentId }, signal);
  }

  /** Reverses the transfers of a seller, the newest first, until `keep` is left at the seller. */
  private async _takeBack(
    native: HttpClient,
    transfers: readonly StripeTransfer[],
    seller: string,
    keep: number,
    signal: AbortSignal,
  ): Promise<void> {
    let above = stripeShares.sentOf(transfers, seller) - keep;
    // Stripe lists the newest first.
    for (const transfer of stripeShares.openOf(transfers, seller)) {
      if (above <= 0) {
        return;
      }
      const id = transfer.id ?? '';
      const amount = Math.min(above, stripeShares.leftOf(transfer));
      await this._move(
        native,
        `v1/transfers/${encodeURIComponent(id)}/reversals`,
        { amount },
        `hold-${id}-${String(transfer.amount_reversed ?? 0)}`,
        signal,
      );
      above -= amount;
    }
  }

  /**
   * Moves money between the platform and a seller, under a key made of what was moved before: the
   * same state asked twice moves once. Stripe answers a saved failure of that key for a day, also
   * after its reason is gone (an account that may take transfers now), so a failure answered again
   * is tried under the next key; one of Stripe's side is not, since it may have moved the money.
   */
  private async _move(
    native: HttpClient,
    path: string,
    fields: StripeFields,
    key: string,
    signal: AbortSignal,
  ): Promise<void> {
    for (let count = 0; ; count++) {
      const idempotencyKey = `leyyo-${key}-${String(count)}`;
      const { status, headers } = await native.post(path, stripeWire.encode(fields), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': idempotencyKey,
        },
        signal,
        retry: false,
        shouldReturnErrorStatus: true,
      });
      if (status < 400) {
        return;
      }
      const isSaved = headers['idempotent-replayed'] === 'true' && status < 500;
      if (!isSaved || count + 1 >= MAX_KEYS) {
        // The same key again, now thrown: Stripe answers what it saved, or checks the request anew.
        await this._post(native, path, fields, signal, { idempotencyKey });
        return;
      }
    }
  }

  /** @throws {PaymentRejectedError} always, with the reason. */
  private _rejected(op: 'release-split' | 'hold-split' | 'refund', reason: string): never {
    throw new PaymentRejectedError({ connection: this.name, driver: this.tech, op, reason });
  }

  /**
   * The fields of a split payment. One seller is a destination charge: the whole charge goes to the
   * seller's account and the fee comes back to the platform. Several get transfers of their own
   * later (`releaseSplit`), found again by the `transfer_group`; their shares are in the metadata.
   * @throws {PaymentInvalidError} `splits` for an id that is no `acct_...`.
   */
  private _shareOf(wire: WireCreate | WireCheckout, op: 'create' | 'checkout'): StripeFields {
    const { splits } = wire;
    if (splits === undefined) {
      return {};
    }
    const [split] = splits;
    if (split === undefined || !splits.every((s) => stripeShares.isAccount(s.seller))) {
      this.refuse(op, 'splits');
    }
    if (splits.length > 1) {
      return { transfer_group: `leyyo_${wire.idempotencyKey}` };
    }
    return {
      application_fee_amount: split.fee === undefined ? undefined : this._amountOf(split.fee, op),
      transfer_data: { destination: split.seller },
    };
  }

  /**
   * The payment of a capture or a refund with splits, read to check its sellers.
   * @throws {PaymentInvalidError} `splits` for a payment that has other sellers or none.
   */
  private async _sharedIntentOf(
    native: HttpClient,
    paymentId: string,
    splits: readonly WireSplit[],
    op: 'capture' | 'refund',
    signal: AbortSignal,
  ): Promise<StripeIntent> {
    const intent = await this.readFirst(op, () => this._intentOf(native, paymentId, signal));
    const one = intent.transfer_data?.destination;
    const shares = stripeShares.of(intent);
    if (!splits.every((s) => (one === undefined ? shares.has(s.seller) : s.seller === one))) {
      this.refuse(op, 'splits');
    }
    return intent;
  }

  /**
   * The shares of a captured part. Of one seller it is the fee: without one Stripe keeps the fee of
   * the whole payment, so a payment with a fee needs it named. Of several they replace the shares of
   * the whole; a seller not named gets nothing.
   * @throws {PaymentInvalidError} `splits` without the fee of a payment that has one.
   */
  private async _captureShareOf(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<StripeFields> {
    const { splits } = wire;
    const [split] = splits ?? [];
    if (splits === undefined || split === undefined) {
      return {};
    }
    const intent = await this._sharedIntentOf(native, wire.paymentId, splits, 'capture', signal);
    if (typeof intent.transfer_data?.destination !== 'string') {
      const shares = stripeShares.of(intent);
      const named = new Map(splits.map((s) => [s.seller, s]));
      const metadata = stripeShares.toMetadata(
        splits.map((s) => ({ ...s, reference: s.reference ?? shares.get(s.seller)?.reference })),
        (s) => this._amountOf(s.amount, 'capture'),
      );
      const others = [...shares.keys()].filter((s) => !named.has(s));
      return {
        metadata: {
          ...(metadata ?? this.refuse('capture', 'splits')),
          ...Object.fromEntries(others.map((s) => [`split_${s}`, '0'])),
        },
      };
    }
    if (split.fee === undefined) {
      if ((intent.application_fee_amount ?? 0) > 0) {
        this.refuse('capture', 'splits');
      }
      return {};
    }
    return { application_fee_amount: this._amountOf(split.fee, 'capture') };
  }

  /** A refund: a plain one, one of a destination charge, or one of several sellers. */
  private async _refundOf(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<StripeRefund> {
    const { splits, paymentId } = wire;
    // `reason` of Stripe is a fixed list; the text and the reference go into the metadata.
    const metadata: StripeFields = {
      reason: wire.reason,
      reference: wire.reference,
      refund_key: this.markOf(wire),
    };
    const fields: StripeFields = {
      payment_intent: paymentId,
      amount: wire.amount === undefined ? undefined : this._amountOf(wire.amount, 'refund'),
      metadata,
    };
    if (splits === undefined) {
      return this._refundOnce(native, wire, fields, signal);
    }
    const intent = await this._sharedIntentOf(native, paymentId, splits, 'refund', signal);
    if (typeof intent.transfer_data?.destination === 'string') {
      const share = this._reversalOf(intent, splits);
      return this._refundOnce(native, wire, { ...fields, ...share }, signal);
    }
    return this._refundShared(native, wire, splits, intent, fields, metadata, signal);
  }

  private _madeAmountOf(refund: StripeRefund): PaymentAmount | undefined {
    return stripeWire.moneyOf(refund.amount, refund.currency);
  }

  /** Sends a refund, or answers the one its key made before: Stripe forgets a key after a day. */
  private _refundOnce(
    native: HttpClient,
    wire: WireRefund,
    fields: StripeFields,
    signal: AbortSignal,
  ): Promise<StripeRefund> {
    const key = this.markOf(wire);
    return this.sendOnce(
      wire,
      'refund',
      async () => {
        const { records, isComplete } = await this._refundsOf(native, wire.paymentId, signal);
        const answer = records.find(
          (r) =>
            r.metadata?.['refund_key'] === key && r.status !== 'failed' && r.status !== 'canceled',
        );
        return { made: answer && { answer, amount: this._madeAmountOf(answer) }, isComplete };
      },
      () => this._post<StripeRefund>(native, 'v1/refunds', fields, signal, wire),
      // A 409 is a call with the key in flight.
      (e, mapped) => mapped instanceof PaymentConflictError && this.statusOf(e) !== 409,
    );
  }

  /**
   * A refund of a payment of several sellers: the refund first, since the customer waits for it,
   * then what a seller got above the rest of the share comes back. The refund keeps what it takes
   * from whom, so a later `releaseSplit` pays out only the rest, and the same call again after a
   * failure makes no second refund but goes on with the sellers.
   * @throws {PaymentRejectedError} (`above-share`) for more than is left of a seller's share;
   * {PaymentProviderError} (`not-taken-back`, with the `sellers`) when the refund was made and a
   * seller's part did not come back.
   */
  private async _refundShared(
    native: HttpClient,
    wire: WireRefund,
    splits: readonly WireSplit[],
    intent: StripeIntent,
    fields: StripeFields,
    metadata: StripeFields,
    signal: AbortSignal,
  ): Promise<StripeRefund> {
    const [allTransfers, allRefunds] = await this.readFirst('refund', () =>
      Promise.all([
        this._transfersOf(native, intent, signal),
        this._refundsOf(native, wire.paymentId, signal),
      ]),
    );
    const transfers = this._wholeOf(allTransfers, 'refund');
    const before = this._wholeOf(allRefunds, 'refund');
    const amountOf = (s: WireSplit): number => this._amountOf(s.amount, 'refund');
    const shares = stripeShares.of(intent);
    const leftOf = (seller: string, refunds: readonly StripeRefund[]): number =>
      (shares.get(seller)?.amount ?? 0) - stripeShares.refundedOf(refunds, seller);
    const kept = stripeShares.findRefund(before, wire.idempotencyKey);
    const taken = kept && stripeShares.of(kept);
    const isSame =
      taken?.size === splits.length &&
      splits.every((s) => taken.get(s.seller)?.amount === amountOf(s));
    let refund = this.madeOnce(wire, 'refund', {
      made: kept && { answer: kept, amount: this._madeAmountOf(kept), isSame },
      isComplete: true,
    });
    let refunds = before;
    if (refund === undefined) {
      if (splits.some((s) => amountOf(s) > leftOf(s.seller, before))) {
        this._rejected('refund', 'above-share');
      }
      const shared = stripeShares.toRefund(splits, amountOf, wire.idempotencyKey);
      refund = await this._post<StripeRefund>(
        native,
        'v1/refunds',
        { ...fields, metadata: { ...metadata, ...shared } },
        signal,
        wire,
      );
      refunds = [refund, ...before];
    }
    const failed: string[] = [];
    let cause: unknown;
    for (const { seller } of splits) {
      try {
        await this._takeBack(native, transfers, seller, leftOf(seller, refunds), signal);
      } catch (e) {
        failed.push(seller);
        cause ??= e;
      }
    }
    if (failed.length > 0) {
      throw PaymentProviderError.from(cause, {
        connection: this.name,
        driver: this.tech,
        op: 'refund',
        reason: 'not-taken-back',
        refundId: refund.id,
        sellers: failed,
      });
    }
    return refund;
  }

  /**
   * Who bears the refund of a destination charge: `reverse_transfer` takes it from the seller,
   * `refund_application_fee` gives the seller the fee back in proportion to the refund. Stripe knows
   * no other division, so a fee must be exactly that proportion.
   * @throws {PaymentInvalidError} `splits` for another fee.
   */
  private _reversalOf(intent: StripeIntent, splits: readonly WireSplit[]): StripeFields {
    const [split] = splits;
    if (split?.fee === undefined) {
      return { reverse_transfer: true };
    }
    const charge = typeof intent.latest_charge === 'object' ? intent.latest_charge : undefined;
    const taken = charge?.amount_captured ?? intent.amount_received ?? 0;
    const kept = charge?.application_fee_amount ?? intent.application_fee_amount ?? 0;
    // Products of amounts leave the safe integers.
    const given = BigInt(this._amountOf(split.fee, 'refund')) * BigInt(taken);
    if (given !== BigInt(kept) * BigInt(this._amountOf(split.total, 'refund'))) {
      this.refuse('refund', 'splits');
    }
    return { reverse_transfer: true, refund_application_fee: true };
  }

  /** A `POST` of a form with the idempotency key of the call. */
  private async _post<T>(
    native: HttpClient,
    path: string,
    fields: StripeFields,
    signal: AbortSignal,
    wire: { readonly idempotencyKey: string },
  ): Promise<T> {
    const { body } = await native.post<T>(path, stripeWire.encode(fields), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': wire.idempotencyKey,
      },
      signal,
      retry: false,
    });
    return body;
  }

  /**
   * An amount in Stripe's minor units.
   * @throws {PaymentInvalidError} `amount` for an amount Stripe cannot take (a fraction of MGA,
   * a last digit of a three-decimal currency).
   */
  private _amountOf(amount: WireAmount, op: 'create' | 'checkout' | 'capture' | 'refund'): number {
    const to = stripeWire.exponentOf(amount.currency) ?? amount.exponent;
    const value = paymentCurrencyTool.rescale(amount.value, amount.exponent, to);
    if (value === undefined || (THREE_DECIMALS.has(amount.currency) && value % 10 !== 0)) {
      this.refuse(op, 'amount');
    }
    return value;
  }

  /**
   * The metadata with the reference of the order and the shares of several sellers.
   * @throws {PaymentInvalidError} `metadata` when it holds a key of the driver's own or has no room
   * for them; `splits` for a reference of a share that is too long.
   */
  private _metadataOf(wire: WireCreate | WireCheckout, op: 'create' | 'checkout'): StripeFields {
    const given = wire.metadata ?? {};
    const several = (wire.splits?.length ?? 0) > 1 ? wire.splits : undefined;
    const shares =
      several === undefined
        ? {}
        : (stripeShares.toMetadata(several, (s) => this._amountOf(s.amount, op)) ??
          this.refuse(op, 'splits'));
    const count = Object.keys(given).length + Object.keys(shares).length;
    const isTaken = Object.keys(given).some((k) => k === REFERENCE_KEY || stripeShares.isOwnKey(k));
    if (isTaken || count >= MAX_METADATA) {
      this.refuse(op, 'metadata');
    }
    return { ...given, ...shares, [REFERENCE_KEY]: wire.reference };
  }

  /**
   * `expires_at` of a session in seconds.
   * @throws {PaymentInvalidError} `expires-at` outside 30 minutes to 24 hours from now.
   */
  private _expiresOf(expiresAt: Date | undefined): number | undefined {
    if (expiresAt === undefined) {
      return undefined;
    }
    const ahead = expiresAt.getTime() - Date.now();
    if (ahead < MIN_SESSION_MS || ahead > MAX_SESSION_MS) {
      this.refuse('checkout', 'expires-at');
    }
    return Math.floor(expiresAt.getTime() / 1000);
  }

  /**
   * A PaymentIntent, mapped: the refunds of its latest charge make `refunded` and
   * `partially-refunded`; a payment method that failed `failed`.
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(intent: StripeIntent): Payment {
    const { id, status } = intent;
    const amount = stripeWire.moneyOf(intent.amount, intent.currency);
    if (typeof id !== 'string' || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const charge = typeof intent.latest_charge === 'object' ? intent.latest_charge : undefined;
    const captured = stripeWire.moneyOf(
      charge?.amount_captured ?? intent.amount_received,
      intent.currency,
    );
    const refunded = stripeWire.moneyOf(charge?.amount_refunded, intent.currency);
    const failure = intent.last_payment_error?.decline_code ?? intent.last_payment_error?.code;
    const mapped = this._statusOf(status, failure, captured, refunded);
    const redirect = intent.next_action?.redirect_to_url?.url;
    const secret = intent.client_secret;
    const reference = intent.metadata?.[REFERENCE_KEY];
    return {
      id,
      status: mapped,
      providerStatus: status,
      amount,
      ...(captured === undefined || captured.value === 0 ? {} : { capturedAmount: captured }),
      ...(refunded === undefined || refunded.value === 0 ? {} : { refundedAmount: refunded }),
      ...(reference === undefined ? {} : { reference }),
      ...(failure === undefined ? {} : { failure }),
      ...(mapped !== 'requires-action'
        ? {}
        : redirect !== undefined
          ? { action: { kind: 'redirect' as const, url: redirect } }
          : typeof secret === 'string'
            ? { action: { kind: 'client' as const, token: secret } }
            : {}),
    };
  }

  /**
   * A Dispute, mapped; `respondBy` only while it waits for an answer.
   * @throws {PaymentProviderError} for an answer without an id or a status.
   */
  private _disputeOf(dispute: StripeDispute, op: 'get-dispute' | 'answer-dispute'): PaymentDispute {
    const { id, status } = dispute;
    if (typeof id !== 'string' || typeof status !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op });
    }
    const mapped = DISPUTE_STATUSES[status] ?? 'under-review';
    const amount = stripeWire.moneyOf(dispute.amount, dispute.currency);
    const dueBy = dispute.evidence_details?.due_by;
    const isOpen = mapped === 'needs-response' || mapped === 'inquiry';
    return {
      id,
      ...(typeof dispute.payment_intent === 'string' ? { paymentId: dispute.payment_intent } : {}),
      status: mapped,
      providerStatus: status,
      ...(amount === undefined ? {} : { amount }),
      ...(dispute.reason === undefined ? {} : { reason: dispute.reason }),
      ...(isOpen && typeof dueBy === 'number' ? { respondBy: new Date(dueBy * 1000) } : {}),
    };
  }

  /**
   * A PaymentMethod as a saved method: its type, and of a card or an account only the brand, the
   * last four digits and the expiry.
   * @throws {PaymentProviderError} for an answer without an id.
   */
  private _methodOf(method: StripeMethod, op: 'save-method' | 'list-methods'): PaymentSavedMethod {
    if (typeof method.id !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op });
    }
    const details = method.card ?? method.sepa_debit ?? method.us_bank_account ?? {};
    const { brand, last4, exp_month: month, exp_year: year } = details;
    return {
      id: method.id,
      ...(typeof method.customer === 'string' ? { customerId: method.customer } : {}),
      kind: method.type ?? 'unknown',
      ...(typeof brand === 'string' ? { brand } : {}),
      ...(typeof last4 === 'string' && /^[0-9]{4}$/.test(last4) ? { last4 } : {}),
      ...(typeof month === 'number' ? { expiryMonth: month } : {}),
      ...(typeof year === 'number' ? { expiryYear: year } : {}),
    };
  }

  /** The status of a PaymentIntent, with its refunds and its failure. */
  private _statusOf(
    status: string,
    failure: string | undefined,
    captured: PaymentAmount | undefined,
    refunded: PaymentAmount | undefined,
  ): PaymentStatus {
    if (status === 'requires_payment_method' && failure !== undefined) {
      return 'failed';
    }
    const mapped = STATUSES[status] ?? 'pending';
    if (mapped === 'succeeded' && refunded !== undefined && refunded.value > 0) {
      return captured !== undefined && refunded.value >= captured.value
        ? 'refunded'
        : 'partially-refunded';
    }
    return mapped;
  }

  /** An Event of a webhook as a payment event. */
  private _eventOf(event: StripeEvent): PaymentEvent {
    const type = event.type ?? 'unknown';
    const object = event.data?.object ?? {};
    const base = {
      ...(event.id === undefined ? {} : { id: event.id }),
      type,
      ...(event.created === undefined ? {} : { occurredAt: new Date(event.created * 1000) }),
    };
    if (type.startsWith('payment_intent.')) {
      const payment = this._paymentOf(object);
      return {
        ...base,
        paymentId: payment.id,
        status: payment.status,
        amount: payment.amount,
        ...(payment.reference === undefined ? {} : { reference: payment.reference }),
      };
    }
    if (type.startsWith('checkout.session.')) {
      return { ...base, ...this._sessionEventOf(type, object) };
    }
    if (type.startsWith('charge.dispute.')) {
      return { ...base, ...this._disputeEventOf(object) };
    }
    if (type.startsWith('charge.')) {
      const charge = object as StripeCharge & { amount?: number; currency?: string };
      const refunded = charge.amount_refunded ?? 0;
      const captured = charge.amount_captured ?? charge.amount ?? 0;
      const amount = stripeWire.moneyOf(
        type === 'charge.refunded' ? refunded : captured,
        charge.currency,
      );
      return {
        ...base,
        ...(typeof charge.payment_intent === 'string' ? { paymentId: charge.payment_intent } : {}),
        ...(type === 'charge.refunded'
          ? {
              status:
                refunded >= captured ? ('refunded' as const) : ('partially-refunded' as const),
            }
          : {}),
        ...(amount === undefined ? {} : { amount }),
      };
    }
    if (type.startsWith('refund.')) {
      const refund = object as StripeRefund;
      const amount = stripeWire.moneyOf(refund.amount, refund.currency);
      return {
        ...base,
        ...(refund.id === undefined ? {} : { refundId: refund.id }),
        ...(typeof refund.payment_intent === 'string' ? { paymentId: refund.payment_intent } : {}),
        ...(amount === undefined ? {} : { amount }),
      };
    }
    return base;
  }

  /**
   * The fields of an event of a dispute (`charge.dispute.*`): its object is the Dispute, not the
   * Charge, so the payment's status is not told.
   */
  private _disputeEventOf(dispute: StripeDispute): Omit<PaymentEvent, 'type'> {
    const amount = stripeWire.moneyOf(dispute.amount, dispute.currency);
    const status = dispute.status === undefined ? undefined : DISPUTE_STATUSES[dispute.status];
    return {
      ...(typeof dispute.payment_intent === 'string' ? { paymentId: dispute.payment_intent } : {}),
      ...(dispute.id === undefined ? {} : { disputeId: dispute.id }),
      ...(status === undefined ? {} : { disputeStatus: status }),
      ...(amount === undefined ? {} : { amount }),
    };
  }

  /** The fields of an event of a Checkout Session. */
  private _sessionEventOf(type: string, session: StripeSession): Omit<PaymentEvent, 'type'> {
    const amount = stripeWire.moneyOf(session.amount_total, session.currency);
    const status: PaymentStatus | undefined =
      type === 'checkout.session.expired'
        ? 'expired'
        : type === 'checkout.session.async_payment_failed'
          ? 'failed'
          : session.payment_status === 'paid'
            ? 'succeeded'
            : undefined;
    return {
      ...(session.id === undefined ? {} : { checkoutId: session.id }),
      ...(typeof session.payment_intent === 'string' ? { paymentId: session.payment_intent } : {}),
      ...(typeof session.client_reference_id === 'string'
        ? { reference: session.client_reference_id }
        : {}),
      ...(status === undefined ? {} : { status }),
      ...(amount === undefined ? {} : { amount }),
    };
  }
}
