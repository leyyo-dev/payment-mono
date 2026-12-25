import { verify, X509Certificate } from 'node:crypto';
import { rootCertificates } from 'node:tls';
import { crc32 } from 'node:zlib';
import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentDeclinedError,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentConflictError,
  PaymentOutcomeUnknownError,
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
  type PaymentSavedMethod,
  type PaymentSettings,
  type PaymentStatus,
  type WireAmount,
  type WireCancel,
  type WireCapture,
  type WireCheckout,
  type WireCreate,
  type WireDisputeAnswer,
  type WireMethodDelete,
  type WireMethodSave,
  type WireNotification,
  type WireOrder,
  type WireRefund,
  type WireSplit,
  type PaymentTransport,
} from '@leyyo/payment';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
  oidcClientCredentials,
  OidcTokenRefusedError,
} from '@leyyo/http';
import { PaypalCertificates } from './paypal-certificates.ts';
import {
  PAYMENT_PAYPAL_BASE_URL,
  PaymentPaypalConfig,
  type PaymentPaypalOptions,
} from './config/paypal.config.ts';

/** The setup of `PaymentPaypal`: `.configure(...)`, `.attach()`. */
export class PaymentPaypalSetup extends PaymentSetup<PaymentPaypal, PaymentPaypalOptions> {}

/** An amount of PayPal: the currency and the value as decimal text. */
interface PaypalMoney {
  readonly currency_code?: string;
  readonly value?: string;
}

/** A link of an answer of PayPal. */
interface PaypalLink {
  readonly rel?: string;
  readonly href?: string;
}

/** A capture, an authorization or a refund of an order. */
interface PaypalPart {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: PaypalMoney;
  readonly custom_id?: string;
  readonly invoice_id?: string;
  readonly supplementary_data?: { readonly related_ids?: { readonly order_id?: string } };
}

/** A purchase unit of an order, with what the driver reads. */
interface PaypalUnit {
  readonly custom_id?: string;
  readonly invoice_id?: string;
  readonly amount?: PaypalMoney;
  readonly payee?: { readonly merchant_id?: string };
  /** Only on an order made with `splits`: the driver always sends one there. */
  readonly payment_instruction?: object;
  readonly payments?: {
    readonly captures?: readonly PaypalPart[];
    readonly authorizations?: readonly PaypalPart[];
    readonly refunds?: readonly PaypalPart[];
  };
}

/** An order of the Orders API v2. */
interface PaypalOrder {
  readonly id?: string;
  readonly intent?: string;
  readonly status?: string;
  readonly purchase_units?: readonly PaypalUnit[];
  readonly links?: readonly PaypalLink[];
}

/** A dispute of the Disputes API v1, with what the driver reads. */
interface PaypalDispute {
  readonly dispute_id?: string;
  readonly status?: string;
  readonly dispute_life_cycle_stage?: string;
  readonly reason?: string;
  readonly dispute_amount?: PaypalMoney;
  readonly dispute_outcome?: { readonly outcome_code?: string };
  readonly seller_response_due_date?: string;
  readonly disputed_transactions?: readonly {
    readonly seller_transaction_id?: string;
    readonly custom?: string;
  }[];
}

/** A card of a payment token: never more than a receipt shows. */
interface PaypalTokenCard {
  readonly last_digits?: string;
  readonly brand?: string;
  readonly expiry?: string;
}

/** A payment token of the Payment Method Tokens API v3. */
interface PaypalToken {
  readonly id?: string;
  readonly customer?: { readonly id?: string };
  readonly payment_source?: {
    readonly card?: PaypalTokenCard;
    readonly paypal?: object;
    readonly venmo?: object;
    readonly apple_pay?: { readonly card?: PaypalTokenCard };
  };
}

/** A page of the payment tokens of a customer. */
interface PaypalTokenPage {
  readonly total_pages?: number;
  readonly payment_tokens?: readonly PaypalToken[];
}

/** An event of a webhook. */
interface PaypalEvent {
  readonly id?: string;
  readonly event_type?: string;
  readonly create_time?: string;
  readonly resource?: PaypalOrder & PaypalPart & PaypalDispute;
}

/** The body of PayPal's errors. */
interface PaypalError {
  readonly name?: string;
  readonly error?: string;
  readonly details?: readonly { readonly issue?: string }[];
}

/**
 * The currencies of PayPal's REST APIs with their digits where they differ from ISO 4217: HUF,
 * JPY and TWD take no decimals.
 */
const CURRENCIES: Readonly<Record<string, number | undefined>> = {
  AUD: undefined,
  BRL: undefined,
  CAD: undefined,
  CNY: undefined,
  CZK: undefined,
  DKK: undefined,
  EUR: undefined,
  HKD: undefined,
  HUF: 0,
  ILS: undefined,
  JPY: 0,
  MYR: undefined,
  MXN: undefined,
  TWD: 0,
  NZD: undefined,
  NOK: undefined,
  PHP: undefined,
  PLN: undefined,
  GBP: undefined,
  RUB: undefined,
  SGD: undefined,
  SEK: undefined,
  CHF: undefined,
  THB: undefined,
  USD: undefined,
};

/** The longest `note_to_payer` of a refund. */
const MAX_NOTE = 255;

/** The headers of a notification that `verify-webhook-signature` takes. */
/** The hosts PayPal serves its certificates from. */
const CERT_HOSTS: ReadonlySet<string> = new Set([
  'api.paypal.com',
  'api-m.paypal.com',
  'api.sandbox.paypal.com',
  'api-m.sandbox.paypal.com',
]);

const SIGNATURE_HEADERS = {
  auth_algo: 'paypal-auth-algo',
  cert_url: 'paypal-cert-url',
  transmission_id: 'paypal-transmission-id',
  transmission_sig: 'paypal-transmission-sig',
  transmission_time: 'paypal-transmission-time',
} as const;

/** The statuses of an order. */
const ORDER_STATUSES: Readonly<Record<string, PaymentStatus>> = {
  CREATED: 'requires-action',
  SAVED: 'requires-action',
  PAYER_ACTION_REQUIRED: 'requires-action',
  // The buyer approved; the money is taken only when the merchant captures (or authorizes).
  APPROVED: 'authorized',
  VOIDED: 'canceled',
  COMPLETED: 'succeeded',
};

/** The statuses of an authorization that has no capture. */
const AUTHORIZATION_STATUSES: Readonly<Record<string, PaymentStatus>> = {
  CREATED: 'authorized',
  PENDING: 'pending',
  DENIED: 'failed',
  VOIDED: 'canceled',
  EXPIRED: 'expired',
};

/** The statuses of a capture that is not completed. */
const CAPTURE_STATUSES: Readonly<Record<string, PaymentStatus>> = {
  PENDING: 'pending',
  DECLINED: 'failed',
  FAILED: 'failed',
};

/** The statuses of a refund. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  PENDING: 'pending',
  COMPLETED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'canceled',
};

/**
 * The outcomes of a resolved dispute: the customer's favour and an accepted claim are `lost`; the
 * merchant's favour, a payout of PayPal (its protection), a dispute the customer canceled, a
 * denied one and one closed without a decision leave the money with the merchant.
 */
const DISPUTE_OUTCOMES: Readonly<Record<string, PaymentDisputeStatus>> = {
  RESOLVED_BUYER_FAVOUR: 'lost',
  ACCEPTED: 'lost',
  RESOLVED_SELLER_FAVOUR: 'won',
  RESOLVED_WITH_PAYOUT: 'won',
  CANCELED_BY_BUYER: 'won',
  DENIED: 'won',
  NONE: 'won',
};

/** The statuses of a dispute that is not resolved, past the inquiry stage. */
const DISPUTE_STATUSES: Readonly<Record<string, PaymentDisputeStatus>> = {
  OPEN: 'needs-response',
  WAITING_FOR_SELLER_RESPONSE: 'needs-response',
  WAITING_FOR_BUYER_RESPONSE: 'under-review',
  UNDER_REVIEW: 'under-review',
  OTHER: 'under-review',
};

/** The note of an accepted claim, which PayPal requires; PayPal sees it, the customer does not. */
const ACCEPT_NOTE = 'The merchant accepts the claim.';

/**
 * The payment sources of an order that take a `vault_id`, with the fields of their
 * `experience_context` the driver fills.
 */
const VAULT_SOURCES: Readonly<Record<string, readonly ('return_url' | 'cancel_url' | 'locale')[]>> =
  {
    card: ['return_url', 'cancel_url'],
    paypal: ['return_url', 'cancel_url', 'locale'],
    venmo: [],
    apple_pay: ['return_url', 'cancel_url'],
  };

/** The merchant id (`payer_id`) of a PayPal account. */
const MERCHANT_ID = /^[2-9A-HJ-NP-Z]{13}$/;
/** An id of the vault (a payment token, a setup token, a customer): 7 to 36 characters. */
const VAULT_ID = /^[0-9a-zA-Z_-]{7,36}$/;

/** The tokens of a page of the vault's list, and the pages it has at most. */
const TOKEN_PAGE_SIZE = 5;
const TOKEN_PAGES = 10;

/** PayPal's issues (`details[].issue`) and names that say more than the status. */
const ISSUES: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  INSTRUMENT_DECLINED: PaymentDeclinedError,
  TRANSACTION_REFUSED: PaymentDeclinedError,
  PAYER_CANNOT_PAY: PaymentDeclinedError,
  PAYEE_BLOCKED_TRANSACTION: PaymentDeclinedError,
  RESOURCE_NOT_FOUND: PaymentNotFoundError,
  INVALID_RESOURCE_ID: PaymentNotFoundError,
  RATE_LIMIT_REACHED: PaymentQuotaError,
  AUTHENTICATION_FAILURE: PaymentAuthenticationError,
  PERMISSION_DENIED: PaymentAuthenticationError,
  NOT_AUTHORIZED: PaymentAuthenticationError,
  invalid_client: PaymentAuthenticationError,
};

/** The issue of a key PayPal knows with another body. */
const REUSED = 'PAYPAL_REQUEST_ID_PREVIOUSLY_USED';

/** The classes of a refusal of a change to a capture or authorization that is done. */
const KEY_REFUSALS: readonly PaymentErrorClass[] = [
  PaymentRejectedError,
  PaymentConflictError,
  PaymentDeclinedError,
  PaymentNotFoundError,
];

/**
 * PayPal over its Orders API v2, Payments API v2, Payment Method Tokens API v3 and Disputes API
 * v1 through `HttpClient` of `@leyyo/http`, without the SDK: an OAuth token of the
 * client-credentials grant (`oidcClientCredentials`) as a bearer token, `PayPal-Request-Id` on
 * every call that changes something and takes one, `Prefer: return=representation`. A payment is
 * an order: `checkout` creates it and answers the buyer's approval page, `create` pays one with a
 * saved payment method of the vault, `capture` captures (or authorizes and captures) it, `refund`
 * refunds its capture. A saved method is a payment token of the vault, made from an approved
 * setup token; PayPal keeps no customers of its own to manage. A dispute is read and its claim
 * accepted; contesting needs documents, which go through `native`. Notifications are confirmed by
 * PayPal's `verify-webhook-signature`. Opening makes no call; the first call takes the token.
 */
export class PaymentPaypal extends PaymentBase<HttpClient, PaymentPaypalOptions> {
  /** PayPal's certificates by address, kept until they expire. */
  private readonly _certificates = new PaypalCertificates(
    (url) => this._fetchCertificate(url),
    () => this._certificateFailure(),
  );
  /** The roots of certificate chains in place of those of Node.js; only tests set them. */
  private _roots: readonly X509Certificate[] | undefined;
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
    'saved-methods',
    'splits',
  ];
  /**
   * The calls that send `PayPal-Request-Id`: PayPal's reference lists the header for orders,
   * payments and payment tokens, and for no call of the Disputes API, so an answer to a dispute
   * carries no key.
   */
  override readonly idempotentOperations: readonly PaymentOperation[] = [
    'create',
    'checkout',
    'capture',
    'cancel',
    'refund',
    'save-method',
  ];

  /** How long PayPal keeps the key of an order is not confirmed: 6 hours are taken. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<PaymentOperation, number>>> = {
    create: 6 * 3_600_000,
  };

  /** The setup of a PayPal connection; `main` without a name. */
  static create(name?: string): PaymentPaypalSetup {
    return new PaymentPaypalSetup(
      name,
      (settings, n, _library, hooks) => new PaymentPaypal(n, settings, hooks),
      PaymentPaypalConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentPaypalOptions, PaymentPaypalOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('paypal', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentPaypalOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client and its token provider; makes no call.
   * @throws {DeveloperError} `leyyo.payment.paypal.missing-credentials`.
   */
  protected open(): Promise<HttpClient> {
    const { clientId, clientSecret, baseUrl, callTimeoutMs, partnerAttributionId } =
      this.resolved();
    if (clientId === '' || clientSecret === '') {
      throw new DeveloperError(
        'leyyo.payment.paypal.missing-credentials',
        'A PayPal connection needs the client id and the secret of a REST app',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'PayPal gives an OAuth token for the client id and the secret of a REST app (client credentials).',
          fix: 'Give PAYMENT_PAYPAL_CLIENT_ID and PAYMENT_PAYPAL_CLIENT_SECRET from the app in the developer dashboard.',
        },
      );
    }
    const base = (baseUrl ?? PAYMENT_PAYPAL_BASE_URL).replace(/\/+$/, '');
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'paypal',
        baseUrl: base,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        tokenProvider: oidcClientCredentials({
          tokenUrl: `${base}/v1/oauth2/token`,
          clientId,
          clientSecret,
        }),
        headers: {
          Prefer: 'return=representation',
          ...(partnerAttributionId === undefined
            ? {}
            : { 'PayPal-Partner-Attribution-Id': partnerAttributionId }),
        },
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
   * An order paid with a saved payment method of the vault (`payment_source.<kind>.vault_id`):
   * PayPal authorizes or captures it at once, without the customer. The kind of the method
   * (`card`, `paypal`, `venmo`, `apple_pay`) is `paymentMethodType`; without it the payment token
   * is read first and its own kind used. The `returnUrl`, the `cancelUrl` and the locale go into
   * the source's `experience_context` as far as it has them. A payment without a saved method is
   * PayPal's own page: `checkout`.
   * @throws {PaymentInvalidError} `payment-method` without one, `payment-method-type` for a kind
   * that takes no `vault_id`, `metadata`.
   */
  protected override async createPayment(
    native: HttpClient,
    wire: WireCreate,
    signal: AbortSignal,
  ): Promise<Payment> {
    const { paymentMethod, paymentMethodType } = wire;
    if (paymentMethod === undefined) {
      this.refuse('create', 'payment-method');
    }
    if (wire.metadata !== undefined) {
      this.refuse('create', 'metadata');
    }
    if (paymentMethodType !== undefined && !Object.hasOwn(VAULT_SOURCES, paymentMethodType)) {
      this.refuse('create', 'payment-method-type');
    }
    const unit = this._unitOf(wire, 'create');
    const kind =
      paymentMethodType ??
      (await this.readFirst('create', async () =>
        this._kindOf(await this._token(native, paymentMethod, signal)),
      ));
    const fields = Object.hasOwn(VAULT_SOURCES, kind) ? VAULT_SOURCES[kind] : undefined;
    if (fields === undefined) {
      // A token of a kind the Orders API takes no `vault_id` for.
      throw this.notSent(
        new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'create' }),
        'create',
      );
    }
    const given = { return_url: wire.returnUrl, cancel_url: wire.cancelUrl, locale: wire.locale };
    const context = Object.fromEntries(
      fields.filter((f) => given[f] !== undefined).map((f) => [f, given[f]]),
    );
    const body = {
      intent: wire.capture === 'manual' ? 'AUTHORIZE' : 'CAPTURE',
      purchase_units: [unit],
      payment_source: {
        [kind]: {
          vault_id: paymentMethod,
          ...(Object.keys(context).length === 0 ? {} : { experience_context: context }),
        },
      },
    };
    return this._paymentOf(
      await this._post<PaypalOrder>(
        native,
        'v2/checkout/orders',
        body,
        signal,
        wire.idempotencyKey,
      ),
    );
  }

  protected override async createCheckout(
    native: HttpClient,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    if (wire.metadata !== undefined) {
      this.refuse('checkout', 'metadata');
    }
    if (wire.expiresAt !== undefined) {
      this.refuse('checkout', 'expires-at');
    }
    const body = {
      intent: wire.capture === 'manual' ? 'AUTHORIZE' : 'CAPTURE',
      purchase_units: [this._unitOf(wire, 'checkout')],
      payment_source: {
        paypal: {
          ...(wire.customer?.email === undefined ? {} : { email_address: wire.customer.email }),
          experience_context: {
            return_url: wire.returnUrl,
            ...(wire.cancelUrl === undefined ? {} : { cancel_url: wire.cancelUrl }),
            ...(wire.locale === undefined ? {} : { locale: wire.locale }),
            user_action: 'PAY_NOW',
          },
        },
      },
    };
    const order = await this._post<PaypalOrder>(
      native,
      'v2/checkout/orders',
      body,
      signal,
      wire.idempotencyKey,
    );
    const url = this._linkOf(order, 'payer-action') ?? this._linkOf(order, 'approve');
    if (typeof order.id !== 'string' || url === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    return { id: order.id, url, paymentId: order.id };
  }

  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._paymentOf(await this._order(native, paymentId, signal));
  }

  /**
   * Captures an approved order (intent `CAPTURE`, in full), or authorizes an approved order of
   * intent `AUTHORIZE` and captures its authorization, `amount` of it with `final_capture`. An
   * order that was already captured (a call again after an unknown outcome or a timeout) answers
   * its capture, when it is the one asked for: in full, or of the same `amount`.
   * @throws {PaymentInvalidError} `amount` for a part of an order of intent `CAPTURE`;
   * {PaymentRejectedError} for an order that has nothing to capture, or that was captured with
   * another amount.
   */
  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const id = encodeURIComponent(wire.paymentId);
    let order = await this.readFirst('capture', () => this._order(native, wire.paymentId, signal));
    const seller = this._sellerOf(order, wire.splits, 'capture');
    if (order.intent === 'CAPTURE') {
      if (wire.splits !== undefined) {
        // It is captured as it was made; only the capture of an authorization takes its own fee.
        this.refuse('capture', 'splits');
      }
      const full = this._amountOf(order.purchase_units?.[0]?.amount);
      if (wire.amount !== undefined && wire.amount.value !== full?.value) {
        // An order of intent CAPTURE is captured in full.
        throw new PaymentInvalidError({
          connection: this.name,
          driver: this.tech,
          op: 'capture',
          field: 'amount',
        });
      }
      if (order.status === 'COMPLETED' && this._isCaptured(order, undefined)) {
        const done = order;
        return this.readFirst('capture', () => Promise.resolve(this._paymentOf(done)));
      }
      if (order.status !== 'APPROVED') {
        this._reject('capture');
      }
      order = await this._post<PaypalOrder>(
        native,
        `v2/checkout/orders/${id}/capture`,
        {},
        signal,
        `${wire.idempotencyKey}-capture`,
        seller,
      );
      return this._paymentOf(order);
    }
    if (order.status === 'APPROVED') {
      order = await this._post<PaypalOrder>(
        native,
        `v2/checkout/orders/${id}/authorize`,
        {},
        signal,
        `${wire.idempotencyKey}-authorize`,
        seller,
      );
    }
    const authorization = this._partsOf(order, 'authorizations').find(
      (a) => a.status === 'CREATED' || a.status === 'PARTIALLY_CAPTURED' || a.status === 'PENDING',
    );
    if (authorization?.id === undefined) {
      if (this._isCaptured(order, wire.amount)) {
        return this._paymentOf(order);
      }
      this._reject('capture');
    }
    await this._postPart(
      wire,
      'capture',
      this._partsOf(order, 'authorizations'),
      { open: ['CREATED', 'PENDING'], begun: 'PARTIALLY_CAPTURED', done: 'CAPTURED' },
      (id) =>
        this._post<PaypalPart>(
          native,
          `v2/payments/authorizations/${encodeURIComponent(id)}/capture`,
          {
            final_capture: true,
            ...(wire.amount === undefined
              ? {}
              : { amount: this._moneyFor(wire.amount, 'capture') }),
            ...this._instructionOf(wire.splits, 'capture'),
          },
          signal,
          `${wire.idempotencyKey}-capture`,
          seller,
        ),
    );
    return this.readBack('capture', async () =>
      this._paymentOf(await this._order(native, wire.paymentId, signal)),
    );
  }

  /**
   * Voids the authorization of an order of intent `AUTHORIZE`; an order without one cannot be
   * voided through the API (it expires). One voided before is answered as it is.
   * @throws {PaymentRejectedError} for an order without an authorization to void.
   */
  protected override async cancelPayment(
    native: HttpClient,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const order = await this.readFirst('cancel', () => this._order(native, wire.paymentId, signal));
    const authorization = this._partsOf(order, 'authorizations').find(
      (a) => a.status === 'CREATED' || a.status === 'PENDING',
    );
    if (authorization?.id === undefined) {
      if (this._isVoided(order)) {
        // Asked again after its answer was lost.
        return this.readFirst('cancel', () => Promise.resolve(this._paymentOf(order)));
      }
      this._reject('cancel');
    }
    await this._post<undefined>(
      native,
      `v2/payments/authorizations/${encodeURIComponent(authorization.id)}/void`,
      undefined,
      signal,
      wire.idempotencyKey,
      this._sellerOf(order, undefined, 'cancel'),
    );
    return this.readBack('cancel', async () =>
      this._paymentOf(await this._order(native, wire.paymentId, signal)),
    );
  }

  /**
   * Refunds a capture of the order that has money left, one refunded in part before another: all of it, or `amount`. A call with
   * a key of the caller's own goes to the refunded captures first (`_postPart`).
   * @throws {PaymentInvalidError} `reason` above 255 characters; {PaymentRejectedError} for an
   * order without such a capture.
   */
  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    if (wire.reason !== undefined && wire.reason.length > MAX_NOTE) {
      this.refuse('refund', 'reason');
    }
    const amount = wire.amount === undefined ? undefined : this._moneyFor(wire.amount, 'refund');
    const order = await this.readFirst('refund', () => this._order(native, wire.paymentId, signal));
    const seller = this._sellerOf(order, wire.splits, 'refund');
    const customId = this.markOf(wire);
    // PayPal forgets a key after 45 days at most; the refund keeps it as its `custom_id`.
    const kept = this._partsOf(order, 'refunds').find(
      (r) => r.custom_id === customId && REFUND_STATUSES[r.status ?? ''] !== 'failed',
    );
    const known = this.madeOnce(wire, 'refund', {
      made: kept && { answer: kept, amount: this._amountOf(kept.amount) },
      isComplete: true,
    });
    const { capture, answer: refund } =
      known !== undefined
        ? { capture: known, answer: known }
        : await this._postPart(
            wire,
            'refund',
            this._partsOf(order, 'captures'),
            { open: ['COMPLETED'], begun: 'PARTIALLY_REFUNDED', done: 'REFUNDED' },
            (id) =>
              this._post<PaypalPart>(
                native,
                `v2/payments/captures/${encodeURIComponent(id)}/refund`,
                {
                  ...(amount === undefined ? {} : { amount }),
                  ...(wire.reason === undefined ? {} : { note_to_payer: wire.reason }),
                  ...(wire.reference === undefined ? {} : { invoice_id: wire.reference }),
                  custom_id: customId,
                  ...this._instructionOf(wire.splits, 'refund'),
                },
                signal,
                wire.idempotencyKey,
                seller,
              ),
          );
    const money = this._amountOf(refund.amount ?? capture.amount);
    if (typeof refund.id !== 'string' || typeof refund.status !== 'string' || money === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id: refund.id,
      paymentId: wire.paymentId,
      status: REFUND_STATUSES[refund.status] ?? 'pending',
      providerStatus: refund.status,
      amount: money,
    };
  }

  /**
   * Sends a change to the capture or authorization of an order it is for: the first that is begun,
   * else the first that is open. The change itself moves its part on in this order, so a repeat of a
   * call finds the same part. With a key of the caller's own (`isKeyGiven`) those that are done are
   * asked before: PayPal answers a key it knows with the change made for it, and changes nothing
   * that is done. When they refuse the key, it cannot be
   * told whether the call was made before (PayPal keeps a key for a time only), so the money of the
   * next open one is never touched.
   * @throws {PaymentOutcomeUnknownError} `unknown-key` then, or `nothing-left` for a refund with
   * none open; {PaymentRejectedError} when there is none to send it to.
   */
  private async _postPart<T>(
    wire: Pick<WireRefund, 'isKeyGiven'>,
    op: 'capture' | 'refund',
    parts: readonly PaypalPart[],
    states: { readonly open: readonly string[]; readonly begun: string; readonly done: string },
    post: (id: string) => Promise<T>,
  ): Promise<{ readonly capture: PaypalPart; readonly answer: T }> {
    const isIn = (p: PaypalPart, ...of: string[]): boolean => of.includes(p.status ?? '');
    const open =
      parts.find((p) => isIn(p, states.begun)) ?? parts.find((p) => isIn(p, ...states.open));
    const done = wire.isKeyGiven === true ? parts.filter((p) => isIn(p, states.done)) : [];
    let refusal: BaseError | undefined;
    for (const part of done) {
      if (part.id === undefined) {
        continue;
      }
      try {
        return { capture: part, answer: await post(part.id) };
      } catch (e) {
        refusal = this.mapError(e, op);
        if (!KEY_REFUSALS.some((cls) => refusal instanceof cls)) {
          throw refusal;
        }
      }
    }
    const params = { connection: this.name, driver: this.tech, op, reason: 'unknown-key' };
    if (refusal !== undefined) {
      throw op === 'refund' && open === undefined
        ? this.nothingLeft(wire, refusal)
        : new PaymentOutcomeUnknownError(params);
    }
    if (open?.id === undefined) {
      this._reject(op);
    }
    try {
      return { capture: open, answer: await post(open.id) };
    } catch (e) {
      // A key PayPal knows with another body: an older version sent it.
      const mapped = this.mapError(e, op);
      throw wire.isKeyGiven === true && mapped.params['reason'] === REUSED
        ? PaymentOutcomeUnknownError.from(mapped, params)
        : e;
    }
  }

  /**
   * A dispute (`GET /v1/customer/disputes/{id}`). Its `paymentId` is the order of the disputed
   * capture: the dispute names the capture (`seller_transaction_id`), so the capture is read for
   * its order (`GET /v2/payments/captures/{id}`); a transaction PayPal knows no capture for
   * leaves the `paymentId` out.
   */
  protected override async readDispute(
    native: HttpClient,
    disputeId: string,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    const { body } = await native.get<PaypalDispute>(
      `v1/customer/disputes/${encodeURIComponent(disputeId)}`,
      { signal, retry: false },
    );
    const captureId = body.disputed_transactions?.find(
      (t) => typeof t.seller_transaction_id === 'string',
    )?.seller_transaction_id;
    const orderId =
      captureId === undefined ? undefined : await this._orderIdOf(native, captureId, signal);
    return this._disputeOf(body, orderId);
  }

  /**
   * `accept` accepts the claim in full (`POST /v1/customer/disputes/{id}/accept-claim` with the
   * note PayPal requires): the dispute closes in the customer's favour and PayPal refunds from the
   * merchant's account. The answer is the dispute read again. `contest` is not taken: PayPal asks
   * for evidence of the types it names, mostly as documents (`provide-evidence`), and takes notes
   * alone only in some stages (`provide-supporting-info`); both go through `native`.
   * @throws {PaymentInvalidError} `action` for `contest`.
   */
  protected override async answerPaymentDispute(
    native: HttpClient,
    wire: WireDisputeAnswer,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    if (wire.action !== 'accept') {
      this.refuse('answer-dispute', 'action');
    }
    await this._post<unknown>(
      native,
      `v1/customer/disputes/${encodeURIComponent(wire.disputeId)}/accept-claim`,
      { note: ACCEPT_NOTE },
      signal,
    );
    return this.readBack('answer-dispute', () => this.readDispute(native, wire.disputeId, signal));
  }

  /**
   * A payment token of the vault from a setup token the customer approved
   * (`POST /v3/vault/payment-tokens`); `customerId`, when given, is the customer the token is
   * kept under, else PayPal uses the one of the setup token (or makes one) and answers it.
   * @throws {PaymentInvalidError} `customer-id` for one that is not 7 to 36 letters, digits, `_`
   * and `-`.
   */
  protected override async savePaymentMethod(
    native: HttpClient,
    wire: WireMethodSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedMethod> {
    if (wire.customerId !== undefined && !VAULT_ID.test(wire.customerId)) {
      this.refuse('save-method', 'customer-id');
    }
    const body = {
      payment_source: { token: { id: wire.paymentMethod, type: 'SETUP_TOKEN' } },
      ...(wire.customerId === undefined ? {} : { customer: { id: wire.customerId } }),
    };
    const token = await this._post<PaypalToken>(
      native,
      'v3/vault/payment-tokens',
      body,
      signal,
      wire.idempotencyKey,
    );
    return this._methodOf(token, 'save-method');
  }

  /**
   * The payment tokens of a customer (`GET /v3/vault/payment-tokens?customer_id=`), page by page:
   * PayPal answers 5 a page and 10 pages at most.
   * @throws {PaymentInvalidError} `customer-id` for one that is not 7 to 36 letters, digits, `_`
   * and `-`.
   */
  protected override async listPaymentMethods(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly PaymentSavedMethod[]> {
    if (!VAULT_ID.test(customerId)) {
      this.refuse('list-methods', 'customer-id');
    }
    const methods: PaymentSavedMethod[] = [];
    let pages = 1;
    for (let page = 1; page <= Math.min(pages, TOKEN_PAGES); page++) {
      const { body } = await native.get<PaypalTokenPage>('v3/vault/payment-tokens', {
        query: {
          customer_id: customerId,
          page_size: TOKEN_PAGE_SIZE,
          page,
          total_required: true,
        },
        signal,
        retry: false,
      });
      // The count of the first page holds for the walk.
      pages = page === 1 ? (body.total_pages ?? 1) : pages;
      for (const token of body.payment_tokens ?? []) {
        methods.push(this._methodOf({ customer: { id: customerId }, ...token }, 'list-methods'));
      }
    }
    return methods;
  }

  /** Deletes a payment token (`DELETE /v3/vault/payment-tokens/{id}`); its customer is not needed. */
  protected override async deletePaymentMethod(
    native: HttpClient,
    wire: WireMethodDelete,
    signal: AbortSignal,
  ): Promise<void> {
    await native.delete(`v3/vault/payment-tokens/${encodeURIComponent(wire.methodId)}`, {
      signal,
      retry: false,
    });
  }

  /**
   * Has PayPal confirm a notification (`POST /v1/notifications/verify-webhook-signature`), with
   * its five `PAYPAL-*` headers, the webhook's id and the event exactly as it came.
   * @throws {DeveloperError} `leyyo.payment.paypal.missing-webhook-id`.
   */
  protected override async verifyNotification(
    native: HttpClient,
    wire: WireNotification,
    signal: AbortSignal,
  ): Promise<readonly PaymentEvent[]> {
    const { webhookId } = this.resolved();
    if (webhookId === undefined || webhookId === '') {
      throw new DeveloperError(
        'leyyo.payment.paypal.missing-webhook-id',
        'Verifying a PayPal notification needs the id of the webhook',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'PayPal signs every notification for one webhook of the app; its id is part of what is verified.',
          fix: 'Give PAYMENT_PAYPAL_WEBHOOK_ID, the id of the webhook in the app of the developer dashboard.',
        },
      );
    }
    if (this.resolved().shouldVerifyOffline === true) {
      await this._verifyOffline(wire, webhookId);
      let offline: PaypalEvent;
      try {
        offline = JSON.parse(wire.text) as PaypalEvent;
      } catch {
        return this.unverified('body');
      }
      return [this._eventOf(offline)];
    }
    const fields: string[] = [];
    for (const [field, header] of Object.entries(SIGNATURE_HEADERS)) {
      const value = wire.headers[header] ?? this.unverified('no-signature');
      fields.push(`${JSON.stringify(field)}:${JSON.stringify(value)}`);
    }
    let event: PaypalEvent;
    try {
      event = JSON.parse(wire.text) as PaypalEvent;
    } catch {
      return this.unverified('body');
    }
    // The event goes back as it came: a parsed and printed copy would not match the signature.
    const body = `{${fields.join(',')},"webhook_id":${JSON.stringify(webhookId)},"webhook_event":${wire.text}}`;
    const { body: answer } = await native.post<{ verification_status?: string } | undefined>(
      'v1/notifications/verify-webhook-signature',
      body,
      { headers: { 'Content-Type': 'application/json' }, signal, retry: false },
    );
    if (answer?.verification_status !== 'SUCCESS') {
      this.unverified('signature');
    }
    return [this._eventOf(event)];
  }

  /**
   * Checks a notification with PayPal's certificate: `PAYPAL-AUTH-ALGO` is `SHA256withRSA`,
   * `PAYPAL-CERT-URL` an https address of PayPal's API under `/v1/notifications/certs/`, its
   * certificate (kept until it expires) valid now, for a PayPal name and chained to a root of
   * Node.js, `PAYPAL-TRANSMISSION-TIME` within `webhookToleranceMs`, and `PAYPAL-TRANSMISSION-SIG`
   * the RSA-SHA256 signature of `{transmission id}|{transmission time}|{webhook id}|{CRC32 of the
   * body, unsigned decimal}` under it.
   * @see https://developer.paypal.com/api/rest/webhooks/rest/
   */
  private async _verifyOffline(wire: WireNotification, webhookId: string): Promise<void> {
    const header = (name: string): string => wire.headers[name] ?? this.unverified('no-signature');
    if (header('paypal-auth-algo') !== 'SHA256withRSA') {
      this.unverified('algorithm');
    }
    const id = header('paypal-transmission-id');
    const time = header('paypal-transmission-time');
    const at = Date.parse(time);
    if (Number.isNaN(at) || Math.abs(Date.now() - at) > this.webhookToleranceMs) {
      this.unverified('stale');
    }
    const certificate = await this._certificateOf(header('paypal-cert-url'));
    const message = `${id}|${time}|${webhookId}|${String(crc32(wire.bytes))}`;
    const signature = Buffer.from(header('paypal-transmission-sig'), 'base64');
    if (!verify('sha256', Buffer.from(message, 'utf8'), certificate.publicKey, signature)) {
      this.unverified('signature');
    }
  }

  /**
   * The certificate of an allowed address, read once and kept until it expires. The query of the
   * address is not sent, so it makes no other certificate.
   */
  private async _certificateOf(address: string): Promise<X509Certificate> {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      return this.unverified('certificate-url');
    }
    if (
      url.protocol !== 'https:' ||
      !CERT_HOSTS.has(url.hostname) ||
      url.port !== '' ||
      !url.pathname.startsWith('/v1/notifications/certs/')
    ) {
      return this.unverified('certificate-url');
    }
    return this._certificates.of(url);
  }

  /**
   * Asks PayPal for a certificate and checks its chain. A failure says nothing of the API: anyone
   * can post a notification that names a certificate, so it never takes the connection down.
   * @throws {PaymentSignatureError} `certificate` when PayPal does not have it, or it is not valid;
   * {PaymentProviderError} `certificate-fetch` when PayPal was not reached or failed: a 5xx, so a
   * genuine notification is sent again.
   */
  private async _fetchCertificate(url: URL): Promise<X509Certificate> {
    const client = new HttpClient({
      name: 'paypal-certs',
      baseUrl: url.origin,
      shouldSendCorrelationId: false,
      shouldPropagate: false,
    });
    let body: string | Uint8Array;
    try {
      ({ body } = await client.get<string | Uint8Array>(url.pathname, { retry: false }));
    } catch (e) {
      if (e instanceof DeveloperError) {
        throw e;
      }
      const status = this.statusOf(e);
      if (status !== undefined && status >= 400 && status < 500 && ![408, 429].includes(status)) {
        return this.unverified('certificate');
      }
      throw this._certificateFailure(e);
    }
    return this._chainedCertificate(
      typeof body === 'string' ? body : Buffer.from(body).toString('utf8'),
    );
  }

  /** The error of a certificate that was not fetched. */
  private _certificateFailure(cause?: unknown): PaymentProviderError {
    const params = {
      connection: this.name,
      driver: this.tech,
      op: 'verify',
      reason: 'certificate-fetch',
    };
    return cause === undefined
      ? new PaymentProviderError(params)
      : PaymentProviderError.from(cause, params);
  }

  /**
   * The first certificate of a PEM chain, when it is valid now, names PayPal, and each certificate
   * is signed by the next one up to a root that Node.js trusts.
   */
  private _chainedCertificate(pem: string): X509Certificate {
    const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
    let chain: X509Certificate[];
    try {
      chain = blocks.map((b) => new X509Certificate(b));
    } catch {
      return this.unverified('certificate');
    }
    const [leaf] = chain;
    const now = Date.now();
    if (
      leaf === undefined ||
      Date.parse(leaf.validFrom) > now ||
      Date.parse(leaf.validTo) < now ||
      !/(^|\n)CN=[^\n]*paypal\.com/i.test(leaf.subject)
    ) {
      return this.unverified('certificate');
    }
    for (let index = 0; index + 1 < chain.length; index++) {
      const child = chain[index];
      const parent = chain[index + 1];
      if (
        child === undefined ||
        parent === undefined ||
        !child.checkIssued(parent) ||
        !child.verify(parent.publicKey)
      ) {
        return this.unverified('certificate-chain');
      }
    }
    const top = chain[chain.length - 1] ?? leaf;
    const roots = this._roots ?? rootCertificates.map((r) => new X509Certificate(r));
    const isRooted = roots.some(
      (root) =>
        root.fingerprint256 === top.fingerprint256 ||
        (top.checkIssued(root) && top.verify(root.publicKey)),
    );
    if (!isRooted) {
      return this.unverified('certificate-chain');
    }
    return leaf;
  }

  /**
   * Trusts `pem` as the only root of certificate chains, in place of the roots of Node.js. Only
   * for tests, whose certificates no public authority signs.
   */
  $testTrust(pem: string): void {
    this._roots = [new X509Certificate(pem)];
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const answer = (e.sensitive['body'] ?? {}) as PaypalError;
    return (
      answer.details?.find((d) => typeof d.issue === 'string')?.issue ?? answer.name ?? answer.error
    );
  }

  protected errorClassOf(e: unknown): PaymentErrorClass | undefined {
    // The signal of the call ran out, or the client's own limit.
    if (e instanceof HttpClientTimeoutError || e instanceof HttpClientCanceledError) {
      return PaymentTimeoutError;
    }
    if (e instanceof HttpClientNetworkError) {
      return this.classOfNetwork(e);
    }
    if (e instanceof OidcTokenRefusedError) {
      return PaymentAuthenticationError;
    }
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const answer = (e.sensitive['body'] ?? {}) as PaypalError;
    const names = [...(answer.details ?? []).map((d) => d.issue), answer.name, answer.error].filter(
      (n): n is string => typeof n === 'string',
    );
    const byIssue = names.map((n) => ISSUES[n]).find((c) => c !== undefined);
    if (byIssue !== undefined) {
      return byIssue;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /** `GET` of an order. */
  private async _order(native: HttpClient, id: string, signal: AbortSignal): Promise<PaypalOrder> {
    const { body } = await native.get<PaypalOrder>(`v2/checkout/orders/${encodeURIComponent(id)}`, {
      signal,
      retry: false,
    });
    return body;
  }

  /** `GET` of a payment token of the vault. */
  private async _token(native: HttpClient, id: string, signal: AbortSignal): Promise<PaypalToken> {
    const { body } = await native.get<PaypalToken>(
      `v3/vault/payment-tokens/${encodeURIComponent(id)}`,
      { signal, retry: false },
    );
    return body;
  }

  /**
   * The order of a capture (`supplementary_data.related_ids.order_id`); `undefined` for a
   * transaction PayPal has no capture of (one made outside the Orders API).
   */
  private async _orderIdOf(
    native: HttpClient,
    captureId: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    try {
      const { body } = await native.get<PaypalPart>(
        `v2/payments/captures/${encodeURIComponent(captureId)}`,
        { signal, retry: false },
      );
      return body.supplementary_data?.related_ids?.order_id;
    } catch (e) {
      if (this.mapError(e, 'get-dispute') instanceof PaymentNotFoundError) {
        return undefined;
      }
      throw e;
    }
  }

  /** The purchase unit of an order: the reference, the description, the amount and the items. */
  private _unitOf(wire: WireOrder, op: PaymentOperation): Readonly<Record<string, unknown>> {
    const total = this._moneyFor(wire.amount, op);
    return {
      custom_id: wire.reference,
      ...(wire.description === undefined ? {} : { description: wire.description }),
      amount: wire.hasItems ? { ...total, breakdown: { item_total: { ...total } } } : total,
      ...(wire.hasItems
        ? {
            items: wire.items.map((i) => ({
              name: i.name,
              quantity: String(i.quantity),
              unit_amount: this._moneyFor(i.unitAmount, op),
              ...(i.id === undefined ? {} : { sku: i.id }),
            })),
          }
        : {}),
      ...(wire.splits === undefined
        ? {}
        : { payee: { merchant_id: this._splitOf(wire.splits, op).seller } }),
      ...this._instructionOf(wire.splits, op),
    };
  }

  /**
   * The one seller of an order of the driver.
   * @throws {PaymentInvalidError} `splits` for several sellers or an id that is no merchant id.
   */
  private _splitOf(splits: readonly WireSplit[], op: PaymentOperation): WireSplit {
    const [split] = splits;
    if (split === undefined || splits.length > 1 || !MERCHANT_ID.test(split.seller)) {
      this.refuse(op, 'splits');
    }
    return split;
  }

  /**
   * The platform's fee of an order or a capture; of a refund, what the platform gives back of it
   * (PayPal takes no `disbursement_mode` there).
   */
  private _instructionOf(
    splits: readonly WireSplit[] | undefined,
    op: PaymentOperation,
  ): { readonly payment_instruction?: Readonly<Record<string, unknown>> } {
    if (splits === undefined) {
      return {};
    }
    const { fee } = this._splitOf(splits, op);
    const fees = fee === undefined ? {} : { platform_fees: [{ amount: this._moneyFor(fee, op) }] };
    if (op === 'refund') {
      return fee === undefined ? {} : { payment_instruction: fees };
    }
    return { payment_instruction: { disbursement_mode: 'INSTANT', ...fees } };
  }

  /**
   * The seller of an order made with `splits`, whose money the platform acts on; `undefined` for
   * an order of the application itself.
   * @throws {PaymentInvalidError} `splits` when the request names another seller.
   */
  private _sellerOf(
    order: PaypalOrder,
    splits: readonly WireSplit[] | undefined,
    op: PaymentOperation,
  ): string | undefined {
    const unit = order.purchase_units?.[0];
    const seller = unit?.payment_instruction === undefined ? undefined : unit.payee?.merchant_id;
    if (splits !== undefined && this._splitOf(splits, op).seller !== seller) {
      this.refuse(op, 'splits');
    }
    return seller;
  }

  /** `PayPal-Auth-Assertion`: an unsigned JWT that names the seller the platform acts for. */
  private _assertionOf(seller: string): string {
    const encode = (value: object): string =>
      Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
    const { clientId } = this.resolved();
    return `${encode({ alg: 'none' })}.${encode({ iss: clientId, payer_id: seller })}.`;
  }

  /** The kind of a payment token: the name of its payment source (`card`, `paypal`). */
  private _kindOf(token: PaypalToken): string {
    return Object.keys(token.payment_source ?? {})[0] ?? 'unknown';
  }

  /**
   * A payment token as a saved method: its kind and, of a card, the brand, the last digits and
   * the expiry; never more.
   * @throws {PaymentProviderError} for an answer without an id.
   */
  private _methodOf(token: PaypalToken, op: PaymentOperation): PaymentSavedMethod {
    if (typeof token.id !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op });
    }
    return {
      id: token.id,
      ...(token.customer?.id === undefined ? {} : { customerId: token.customer.id }),
      kind: this._kindOf(token),
      ...this._cardOf(token.payment_source?.card ?? token.payment_source?.apple_pay?.card ?? {}),
    };
  }

  /** What a receipt shows of a card: the brand, two to four last digits, the expiry (`YYYY-MM`). */
  private _cardOf(
    card: PaypalTokenCard,
  ): Pick<PaymentSavedMethod, 'brand' | 'last4' | 'expiryMonth' | 'expiryYear'> {
    const expiry = /^([0-9]{4})-(0[1-9]|1[0-2])$/.exec(card.expiry ?? '');
    const last4 = card.last_digits;
    return {
      ...(card.brand === undefined ? {} : { brand: card.brand }),
      ...(last4 !== undefined && /^[0-9]{2,4}$/.test(last4) ? { last4 } : {}),
      ...(expiry === null ? {} : { expiryMonth: Number(expiry[2]), expiryYear: Number(expiry[1]) }),
    };
  }

  /**
   * Where a dispute stands: a resolved one by its outcome, one in the inquiry stage `inquiry`,
   * any other by its status; `undefined` when PayPal does not tell (a resolved dispute without an
   * outcome the driver knows).
   */
  private _disputeStatusOf(dispute: PaypalDispute): PaymentDisputeStatus | undefined {
    if (dispute.status === 'RESOLVED') {
      return DISPUTE_OUTCOMES[dispute.dispute_outcome?.outcome_code ?? ''];
    }
    if (dispute.dispute_life_cycle_stage === 'INQUIRY') {
      return 'inquiry';
    }
    return DISPUTE_STATUSES[dispute.status ?? ''];
  }

  /**
   * A dispute, mapped. One whose standing PayPal does not tell stays `under-review`, with
   * PayPal's status in `providerStatus`.
   * @throws {PaymentProviderError} for an answer without an id or a status.
   */
  private _disputeOf(dispute: PaypalDispute, orderId: string | undefined): PaymentDispute {
    const { dispute_id: id, status: providerStatus } = dispute;
    if (typeof id !== 'string' || typeof providerStatus !== 'string') {
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op: 'get-dispute',
      });
    }
    const status = this._disputeStatusOf(dispute) ?? 'under-review';
    const amount = this._amountOf(dispute.dispute_amount);
    const due =
      dispute.seller_response_due_date === undefined
        ? undefined
        : new Date(dispute.seller_response_due_date);
    const isWaiting = status === 'needs-response' || status === 'inquiry';
    return {
      id,
      ...(orderId === undefined ? {} : { paymentId: orderId }),
      status,
      providerStatus,
      ...(amount === undefined ? {} : { amount }),
      ...(dispute.reason === undefined ? {} : { reason: dispute.reason }),
      ...(isWaiting && due !== undefined && !Number.isNaN(due.getTime()) ? { respondBy: due } : {}),
    };
  }

  /** A `POST` of JSON, with `PayPal-Request-Id` when the call takes a key. */
  private async _post<T>(
    native: HttpClient,
    path: string,
    body: unknown,
    signal: AbortSignal,
    key?: string,
    seller?: string,
  ): Promise<T> {
    const answer = await native.post<T>(path, body ?? {}, {
      headers: {
        ...(key === undefined ? {} : { 'PayPal-Request-Id': key }),
        ...(seller === undefined ? {} : { 'PayPal-Auth-Assertion': this._assertionOf(seller) }),
      },
      signal,
      retry: false,
    });
    return answer.body;
  }

  /**
   * An amount as PayPal takes it, in its digits.
   * @throws {PaymentInvalidError} `currency` for one PayPal does not take, `amount` for a fraction
   * of HUF, JPY or TWD.
   */
  private _moneyFor(
    amount: WireAmount,
    op: PaymentOperation,
  ): { currency_code: string; value: string } {
    const { currency } = amount;
    if (!(currency in CURRENCIES)) {
      this.refuse(op, 'currency');
    }
    const digits = CURRENCIES[currency] ?? amount.exponent;
    const value = paymentCurrencyTool.rescale(amount.value, amount.exponent, digits);
    if (value === undefined) {
      this.refuse(op, 'amount');
    }
    return {
      currency_code: currency,
      value: paymentCurrencyTool.toDecimal(value, currency, digits),
    };
  }

  /** An amount of PayPal in ISO 4217 minor units; `undefined` when it cannot be read. */
  private _amountOf(money: PaypalMoney | undefined): PaymentAmount | undefined {
    const currency = money?.currency_code;
    if (currency === undefined || money?.value === undefined) {
      return undefined;
    }
    const iso = paymentCurrencyTool.findExponent(currency);
    const digits = CURRENCIES[currency] ?? iso;
    const minor = paymentCurrencyTool.toMinor(money.value, currency, digits);
    const value =
      minor === undefined || digits === undefined || iso === undefined
        ? minor
        : paymentCurrencyTool.rescale(minor, digits, iso);
    return value === undefined ? undefined : { value, currency };
  }

  /** The sum of amounts of parts in one status of a set. */
  private _sumOf(parts: readonly PaypalPart[], statuses: readonly string[]): number {
    return parts
      .filter((p) => p.status !== undefined && statuses.includes(p.status))
      .reduce((sum, p) => sum + (this._amountOf(p.amount)?.value ?? 0), 0);
  }

  /**
   * Whether the order was captured already as asked: a capture that is done or on its way, of
   * `amount` when one is given (the sum of its captures), of any amount for a capture in full.
   */
  private _isCaptured(order: PaypalOrder, amount: WireCapture['amount']): boolean {
    const done = this._sumOf(this._partsOf(order, 'captures'), [
      'COMPLETED',
      'PENDING',
      'PARTIALLY_REFUNDED',
      'REFUNDED',
    ]);
    return done > 0 && (amount === undefined || amount.value === done);
  }

  /** Whether the authorizations of the order were voided and nothing of it was captured. */
  private _isVoided(order: PaypalOrder): boolean {
    const authorizations = this._partsOf(order, 'authorizations');
    return (
      authorizations.length > 0 &&
      authorizations.every((a) => a.status === 'VOIDED') &&
      this._partsOf(order, 'captures').length === 0
    );
  }

  /** The captures, authorizations or refunds of every purchase unit. */
  private _partsOf(
    order: PaypalOrder,
    kind: 'captures' | 'authorizations' | 'refunds',
  ): readonly PaypalPart[] {
    return (order.purchase_units ?? []).flatMap((u) => u.payments?.[kind] ?? []);
  }

  private _linkOf(order: PaypalOrder, rel: string): string | undefined {
    return order.links?.find((l) => l.rel === rel)?.href;
  }

  private _reject(op: PaymentOperation): never {
    throw new PaymentRejectedError({ connection: this.name, driver: this.tech, op });
  }

  /**
   * An order, mapped: a completed one by its captures (and their refunds) or its authorization.
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(order: PaypalOrder): Payment {
    const { id, status } = order;
    const unit = order.purchase_units?.[0];
    const amount = this._amountOf(unit?.amount);
    if (typeof id !== 'string' || typeof status !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const captures = this._partsOf(order, 'captures');
    const captured = this._sumOf(captures, ['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED']);
    const refunded = this._sumOf(this._partsOf(order, 'refunds'), ['COMPLETED']);
    const mapped = this._statusOf(order, captured, refunded);
    const url = this._linkOf(order, 'payer-action') ?? this._linkOf(order, 'approve');
    const { currency } = amount;
    return {
      id,
      status: mapped,
      providerStatus: status,
      amount,
      ...(captured === 0 ? {} : { capturedAmount: { value: captured, currency } }),
      ...(refunded === 0 ? {} : { refundedAmount: { value: refunded, currency } }),
      ...(unit?.custom_id === undefined ? {} : { reference: unit.custom_id }),
      ...(mapped === 'requires-action' && url !== undefined
        ? { action: { kind: 'redirect' as const, url } }
        : {}),
    };
  }

  /** The status of an order, from its captures and authorizations when it is completed. */
  private _statusOf(order: PaypalOrder, captured: number, refunded: number): PaymentStatus {
    const mapped = ORDER_STATUSES[order.status ?? ''] ?? 'pending';
    if (mapped !== 'succeeded') {
      return mapped;
    }
    const [capture] = this._partsOf(order, 'captures');
    if (capture === undefined) {
      const [authorization] = this._partsOf(order, 'authorizations');
      return AUTHORIZATION_STATUSES[authorization?.status ?? ''] ?? 'pending';
    }
    const failed = CAPTURE_STATUSES[capture.status ?? ''];
    if (failed !== undefined && captured === 0) {
      return failed;
    }
    if (refunded > 0) {
      return refunded >= captured ? 'refunded' : 'partially-refunded';
    }
    return 'succeeded';
  }

  /**
   * What an event of a dispute tells: the dispute, where it stands, the disputed amount and the
   * reference of the order (`custom` of the disputed transaction). Never the `paymentId`: the
   * dispute names the disputed capture, not its order, which `getDispute` answers.
   */
  private _disputeEventOf(
    dispute: PaypalDispute,
  ): Pick<PaymentEvent, 'disputeId' | 'disputeStatus' | 'amount' | 'reference'> {
    const disputeStatus = this._disputeStatusOf(dispute);
    const amount = this._amountOf(dispute.dispute_amount);
    const custom = dispute.disputed_transactions?.find((t) => t.custom !== undefined)?.custom;
    return {
      ...(dispute.dispute_id === undefined ? {} : { disputeId: dispute.dispute_id }),
      ...(disputeStatus === undefined ? {} : { disputeStatus }),
      ...(amount === undefined ? {} : { amount }),
      ...(custom === undefined ? {} : { reference: custom }),
    };
  }

  /** An event of a webhook as a payment event. */
  private _eventOf(event: PaypalEvent): PaymentEvent {
    const type = event.event_type ?? 'unknown';
    const resource = event.resource ?? {};
    const time = event.create_time === undefined ? undefined : new Date(event.create_time);
    const base = {
      ...(event.id === undefined ? {} : { id: event.id }),
      type,
      ...(time === undefined || Number.isNaN(time.getTime()) ? {} : { occurredAt: time }),
    };
    if (type.startsWith('CHECKOUT.ORDER.')) {
      const payment = this._paymentOf(resource);
      return {
        ...base,
        paymentId: payment.id,
        status: payment.status,
        amount: payment.amount,
        ...(payment.reference === undefined ? {} : { reference: payment.reference }),
      };
    }
    if (type.startsWith('CUSTOMER.DISPUTE.')) {
      return { ...base, ...this._disputeEventOf(resource) };
    }
    const amount = this._amountOf(resource.amount);
    const orderId = resource.supplementary_data?.related_ids?.order_id;
    const statuses: Readonly<Record<string, PaymentStatus>> = {
      'PAYMENT.CAPTURE.COMPLETED': 'succeeded',
      'PAYMENT.CAPTURE.PENDING': 'pending',
      'PAYMENT.CAPTURE.DENIED': 'failed',
      'PAYMENT.CAPTURE.DECLINED': 'failed',
      'PAYMENT.AUTHORIZATION.CREATED': 'authorized',
      'PAYMENT.AUTHORIZATION.VOIDED': 'canceled',
    };
    const status = statuses[type];
    const isRefund = type === 'PAYMENT.CAPTURE.REFUNDED' || type === 'PAYMENT.CAPTURE.REVERSED';
    // The `custom_id` of a refund is the mark of its key, its `invoice_id` the reference.
    const reference = isRefund ? resource.invoice_id : resource.custom_id;
    return {
      ...base,
      ...(orderId === undefined ? {} : { paymentId: orderId }),
      ...(isRefund && resource.id !== undefined ? { refundId: resource.id } : {}),
      ...(status === undefined ? {} : { status }),
      ...(amount === undefined ? {} : { amount }),
      ...(reference === undefined ? {} : { reference }),
    };
  }
}
