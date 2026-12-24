import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentConflictError,
  PaymentDeclinedError,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentQuotaError,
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

/** The setup of `PaymentStripe`: `.configure(...)`, `.attach()`. */
export class PaymentStripeSetup extends PaymentSetup<PaymentStripe, PaymentStripeOptions> {}

/** A value of a form of Stripe: nested objects and lists become `a[b][0]=...`. */
type StripeValue = string | number | boolean | undefined | StripeFields | readonly StripeValue[];

/** The fields of a form of Stripe. */
interface StripeFields {
  readonly [key: string]: StripeValue;
}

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

/**
 * The digits Stripe takes for a currency where it differs from ISO 4217: ISK and UGX as two
 * decimals (always `00`), MGA as none.
 */
const EXPONENTS: Readonly<Record<string, number>> = { ISK: 2, UGX: 2, MGA: 0 };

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

/** The id of a connected account. */
const ACCOUNT = /^acct_[A-Za-z0-9]+$/;

/** How many saved methods a page of the list holds, and how many pages are read at most. */
const METHOD_PAGE = 100;
const MAX_METHOD_PAGES = 10;

/** Stripe's error types (`error.type`) that say more than the status. */
const TYPES: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  card_error: PaymentDeclinedError,
  idempotency_error: PaymentConflictError,
};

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
  ];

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
      metadata: this._metadataOf(wire.metadata, wire.reference, 'create'),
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
      ...this._shareOf(wire.splits, 'create'),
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
    const metadata = this._metadataOf(wire.metadata, wire.reference, 'checkout');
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
        ...this._shareOf(wire.splits, 'checkout'),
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
    const fields: StripeFields = {
      payment_intent: wire.paymentId,
      amount: wire.amount === undefined ? undefined : this._amountOf(wire.amount, 'refund'),
      ...(await this._refundShareOf(native, wire, signal)),
      // `reason` of Stripe is a fixed list; the text and the reference go into the metadata.
      metadata: { reason: wire.reason, reference: wire.reference },
    };
    const refund = await this._post<StripeRefund>(native, 'v1/refunds', fields, signal, wire);
    const { id, status } = refund;
    const amount = this._moneyOf(refund.amount, refund.currency);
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
    const methods: PaymentSavedMethod[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_METHOD_PAGES; page++) {
      const { body } = await native.get<StripeList<StripeMethod>>(path, {
        query: {
          limit: String(METHOD_PAGE),
          ...(after === undefined ? {} : { starting_after: after }),
        },
        signal,
        retry: false,
      });
      const data = body.data ?? [];
      methods.push(...data.map((i) => this._methodOf(i, 'list-methods')));
      after = data.at(-1)?.id;
      if (body.has_more !== true || after === undefined) {
        break;
      }
    }
    return methods;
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
    const header = wire.headers['stripe-signature'] ?? this.unverified('no-signature');
    const parts = header.split(',').map((p) => p.trim().split('='));
    const timestamp = parts.find(([k]) => k === 't')?.[1];
    const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v);
    if (timestamp === undefined || signatures.length === 0) {
      this.unverified('malformed-signature');
    }
    const expected = webhookHmac.hmac(
      'sha256',
      webhookSecret,
      Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), wire.bytes]),
      'hex',
    );
    if (!signatures.some((s) => webhookHmac.isEqual(expected, s))) {
      this.unverified('signature');
    }
    if (!webhookHmac.isFresh(timestamp, this.webhookToleranceMs)) {
      this.unverified('timestamp');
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

  /**
   * The one connected account of a destination charge; several need transfers of their own.
   * @throws {PaymentInvalidError} `splits` for several sellers or an id that is no `acct_...`.
   */
  private _splitOf(
    splits: readonly WireSplit[],
    op: 'create' | 'checkout' | 'capture' | 'refund',
  ): WireSplit {
    const [split] = splits;
    if (split === undefined || splits.length > 1 || !ACCOUNT.test(split.seller)) {
      this.refuse(op, 'splits');
    }
    return split;
  }

  /**
   * The fields of a destination charge: the whole charge goes to the seller's account, the fee
   * comes back to the platform.
   */
  private _shareOf(
    splits: readonly WireSplit[] | undefined,
    op: 'create' | 'checkout',
  ): StripeFields {
    if (splits === undefined) {
      return {};
    }
    const { seller, fee } = this._splitOf(splits, op);
    return {
      application_fee_amount: fee === undefined ? undefined : this._amountOf(fee, op),
      transfer_data: { destination: seller },
    };
  }

  /**
   * The payment of a capture or a refund with splits, read to check its seller.
   * @throws {PaymentInvalidError} `splits` for a payment that has another seller or none.
   */
  private async _sharedIntentOf(
    native: HttpClient,
    paymentId: string,
    split: WireSplit,
    op: 'capture' | 'refund',
    signal: AbortSignal,
  ): Promise<StripeIntent> {
    const intent = await this._intentOf(native, paymentId, signal);
    if (intent.transfer_data?.destination !== split.seller) {
      this.refuse(op, 'splits');
    }
    return intent;
  }

  /**
   * The fee of a captured part. Without one Stripe keeps the fee of the whole payment, so a payment
   * with a fee needs it named.
   * @throws {PaymentInvalidError} `splits` without the fee of a payment that has one.
   */
  private async _captureShareOf(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<StripeFields> {
    if (wire.splits === undefined) {
      return {};
    }
    const split = this._splitOf(wire.splits, 'capture');
    const intent = await this._sharedIntentOf(native, wire.paymentId, split, 'capture', signal);
    if (split.fee === undefined) {
      if ((intent.application_fee_amount ?? 0) > 0) {
        this.refuse('capture', 'splits');
      }
      return {};
    }
    return { application_fee_amount: this._amountOf(split.fee, 'capture') };
  }

  /**
   * Who bears a refund: `reverse_transfer` takes it from the seller, `refund_application_fee` gives
   * the seller the fee back in proportion to the refund. Stripe knows no other division, so a fee
   * must be exactly that proportion.
   * @throws {PaymentInvalidError} `splits` for another fee.
   */
  private async _refundShareOf(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<StripeFields> {
    if (wire.splits === undefined) {
      return {};
    }
    const split = this._splitOf(wire.splits, 'refund');
    const intent = await this._sharedIntentOf(native, wire.paymentId, split, 'refund', signal);
    if (split.fee === undefined) {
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
    const { body } = await native.post<T>(path, this._encode(fields), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': wire.idempotencyKey,
      },
      signal,
      retry: false,
    });
    return body;
  }

  /** A form of Stripe: `a[b][0][c]=v`, `undefined` left out. */
  private _encode(fields: StripeFields): string {
    const form = new URLSearchParams();
    const add = (key: string, value: StripeValue): void => {
      if (value === undefined) {
        return;
      }
      if (Array.isArray(value)) {
        (value as readonly StripeValue[]).forEach((v, i) => {
          add(`${key}[${String(i)}]`, v);
        });
      } else if (typeof value === 'object') {
        for (const [k, v] of Object.entries(value as StripeFields)) {
          add(`${key}[${k}]`, v);
        }
      } else {
        form.append(key, String(value));
      }
    };
    for (const [key, value] of Object.entries(fields)) {
      add(key, value);
    }
    return form.toString();
  }

  /**
   * An amount in Stripe's minor units.
   * @throws {PaymentInvalidError} `amount` for an amount Stripe cannot take (a fraction of MGA,
   * a last digit of a three-decimal currency).
   */
  private _amountOf(amount: WireAmount, op: 'create' | 'checkout' | 'capture' | 'refund'): number {
    const to = EXPONENTS[amount.currency] ?? amount.exponent;
    const value = paymentCurrencyTool.rescale(amount.value, amount.exponent, to);
    if (value === undefined || (THREE_DECIMALS.has(amount.currency) && value % 10 !== 0)) {
      this.refuse(op, 'amount');
    }
    return value;
  }

  /** An amount of Stripe in ISO 4217 minor units; `undefined` when it cannot be read. */
  private _moneyOf(value: unknown, currency: unknown): PaymentAmount | undefined {
    if (typeof value !== 'number' || typeof currency !== 'string') {
      return undefined;
    }
    const code = currency.toUpperCase();
    const iso = paymentCurrencyTool.findExponent(code);
    const scaled =
      iso === undefined ? value : paymentCurrencyTool.rescale(value, EXPONENTS[code] ?? iso, iso);
    return scaled === undefined ? undefined : { value: scaled, currency: code };
  }

  /**
   * The metadata with the reference of the order.
   * @throws {PaymentInvalidError} `metadata` when it holds `reference` or has no room for it.
   */
  private _metadataOf(
    metadata: Readonly<Record<string, string>> | undefined,
    reference: string,
    op: 'create' | 'checkout',
  ): StripeFields {
    const given = metadata ?? {};
    if (REFERENCE_KEY in given || Object.keys(given).length >= MAX_METADATA) {
      this.refuse(op, 'metadata');
    }
    return { ...given, [REFERENCE_KEY]: reference };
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
    const amount = this._moneyOf(intent.amount, intent.currency);
    if (typeof id !== 'string' || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const charge = typeof intent.latest_charge === 'object' ? intent.latest_charge : undefined;
    const captured = this._moneyOf(
      charge?.amount_captured ?? intent.amount_received,
      intent.currency,
    );
    const refunded = this._moneyOf(charge?.amount_refunded, intent.currency);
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
    const amount = this._moneyOf(dispute.amount, dispute.currency);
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
      const amount = this._moneyOf(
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
      const amount = this._moneyOf(refund.amount, refund.currency);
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
    const amount = this._moneyOf(dispute.amount, dispute.currency);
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
    const amount = this._moneyOf(session.amount_total, session.currency);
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
