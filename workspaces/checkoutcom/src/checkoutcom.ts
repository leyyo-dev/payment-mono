import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentBase,
  PaymentConflictError,
  PaymentNotFoundError,
  PaymentProviderError,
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
  PaymentCheckoutcomConfig,
  type PaymentCheckoutcomOptions,
} from './config/checkoutcom.config.ts';

const DAY_MS = 86_400_000;

/** The setup of `PaymentCheckoutcom`: `.configure(...)`, `.attach()`. */
export class PaymentCheckoutcomSetup extends PaymentSetup<
  PaymentCheckoutcom,
  PaymentCheckoutcomOptions
> {}

/** A payment of the Payments API, with what the driver reads. */
interface CkoPayment {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: number;
  readonly currency?: string;
  readonly reference?: string;
  readonly response_code?: string;
  readonly balances?: {
    readonly total_captured?: number;
    readonly total_refunded?: number;
    readonly available_to_refund?: number;
  };
  readonly _links?: { readonly redirect?: { readonly href?: string } };
}

/** The answer of `POST /hosted-payments`. */
interface CkoPage {
  readonly id?: string;
  readonly _links?: { readonly redirect?: { readonly href?: string } };
}

/** The answer of a capture, a void or a refund (`202 Accepted`). */
interface CkoAction {
  readonly action_id?: string;
  readonly reference?: string;
}

/** An action of a payment (`GET /payments/{id}/actions`). */
interface CkoPaymentAction {
  readonly id?: string;
  readonly type?: string;
  readonly amount?: number;
  readonly approved?: boolean;
  readonly reference?: string;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
}

/** A dispute of the Disputes API (`GET /disputes/{id}`), with what the driver reads. */
interface CkoDispute {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: number;
  readonly currency?: string;
  readonly reason_code?: string;
  readonly evidence_required_by?: string;
  readonly payment?: { readonly id?: string };
}

/**
 * A payment instrument of the Instruments API and of a customer's `instruments`, with what the
 * driver reads: never more of a card than its scheme, its last four digits and its expiry.
 * Checkout.com's examples show `last4` as a number in places, its schema as a string.
 */
interface CkoInstrument {
  readonly id?: string;
  readonly type?: string;
  readonly scheme?: string;
  readonly last4?: string | number;
  readonly expiry_month?: number;
  readonly expiry_year?: number;
  readonly customer?: { readonly id?: string };
}

/**
 * An event of a webhook. Of a dispute (`dispute_...`), `data.id` is the dispute's id and the
 * payment's comes in `payment_id` and `payment_reference`.
 */
interface CkoEvent {
  readonly id?: string;
  readonly type?: string;
  readonly created_on?: string;
  readonly data?: {
    readonly id?: string;
    readonly action_id?: string;
    readonly amount?: number;
    readonly currency?: string;
    readonly reference?: string;
    readonly payment_id?: string;
    readonly payment_reference?: string;
  };
}

/** The body of Checkout.com's errors. */
interface CkoError {
  readonly error_type?: string;
  readonly error_codes?: readonly string[];
}

/** The statuses of a payment. */
const STATUSES: Readonly<Record<string, PaymentStatus>> = {
  Pending: 'pending',
  'Retry Scheduled': 'pending',
  Authorized: 'authorized',
  'Card Verified': 'succeeded',
  'Partially Captured': 'succeeded',
  Captured: 'succeeded',
  Paid: 'succeeded',
  'Partially Refunded': 'partially-refunded',
  Refunded: 'refunded',
  Voided: 'canceled',
  Canceled: 'canceled',
  Declined: 'failed',
  Expired: 'expired',
};

/** The statuses that the type of a webhook tells. */
const EVENT_STATUSES: Readonly<Record<string, PaymentStatus>> = {
  payment_pending: 'pending',
  payment_approved: 'authorized',
  payment_captured: 'succeeded',
  payment_paid: 'succeeded',
  payment_declined: 'failed',
  payment_voided: 'canceled',
  payment_canceled: 'canceled',
  payment_expired: 'expired',
};

/**
 * The statuses of a dispute (`DisputeStatus` of Checkout.com's SDKs). `accepted` and `expired`
 * gave the money back, so they are `lost`; `canceled` (the issuer withdrew it) and `resolved`
 * (nothing to do: the payment was refunded before) took nothing from the merchant, so they are
 * `won`.
 */
const DISPUTE_STATUSES: Readonly<Record<string, PaymentDisputeStatus>> = {
  evidence_required: 'needs-response',
  evidence_under_review: 'under-review',
  arbitration_under_review: 'under-review',
  arb_evidence_submitted: 'under-review',
  won: 'won',
  arbitration_won: 'won',
  canceled: 'won',
  resolved: 'won',
  lost: 'lost',
  arbitration_lost: 'lost',
  accepted: 'lost',
  expired: 'lost',
};

/**
 * Where a dispute stands after each of its webhooks. `dispute_received` is not here: it only
 * says that the scheme told Checkout.com, before it is known whether evidence is asked for
 * (`dispute_evidence_required`) or nothing is to do (`dispute_resolved`).
 */
const DISPUTE_EVENT_STATUSES: Readonly<Record<string, PaymentDisputeStatus>> = {
  dispute_evidence_required: 'needs-response',
  dispute_evidence_submitted: 'under-review',
  dispute_evidence_acknowledged_by_scheme: 'under-review',
  dispute_arbitration_sent_to_scheme: 'under-review',
  dispute_arbitration_evidence_submitted: 'under-review',
  dispute_won: 'won',
  dispute_arbitration_won: 'won',
  dispute_canceled: 'won',
  dispute_resolved: 'won',
  dispute_lost: 'lost',
  dispute_arbitration_lost: 'lost',
  dispute_accepted: 'lost',
  dispute_expired: 'lost',
};

/** The type of every webhook of a dispute starts with this. */
const DISPUTE_EVENT = 'dispute_';

/** The longest text of an evidence field (`..._text`) Checkout.com takes. */
const MAX_EVIDENCE = 500;

/** Checkout.com's error codes (`error_codes`) that say more than the status. */
const CODES: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  payment_not_found: PaymentNotFoundError,
  idempotency_key_reused: PaymentConflictError,
  // A customer with this e-mail address is kept already (422).
  customer_email_already_exists: PaymentConflictError,
};

/** A token of Frames or Flow (`tok_...`) or a stored source (`src_...`). */
const SOURCE = /^(tok|src)_[A-Za-z0-9]+$/;

/** A token of Frames or Flow, the only thing an instrument is saved from. */
const TOKEN = /^tok_[A-Za-z0-9]+$/;

/** The longest value of a customer's metadata Checkout.com keeps. */
const MAX_CUSTOMER_METADATA = 100;

/**
 * A secret key of the previous platform (ABC): `sk_test_` or `sk_` and a UUID, as Checkout.com's
 * SDK tells them apart (`PREVIOUS_SECRET_KEY_REGEX`).
 */
const PREVIOUS_KEY = /^sk_(test_)?\w{8}-\w{4}-\w{4}-\w{4}-\w{12}$/;

/**
 * The currencies Checkout.com takes as full amounts, without decimals; every other one has two,
 * but for `THREE_DECIMALS` (its "Calculating the amount" page, read 2026-12-18).
 */
const ZERO_DECIMALS = new Set([
  'BIF',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'PYG',
  'RWF',
  'UGX',
  'VUV',
  'VND',
  'XAF',
  'XOF',
  'XPF',
]);

/** The three-decimal currencies, whose amounts Checkout.com takes only with a last digit of 0. */
const THREE_DECIMALS = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);

/** The largest amount Checkout.com takes: nine digits. */
const MAX_AMOUNT = 999_999_999;

/** Whether Checkout.com refused a key it knows with another body. */
const isReused = (_e: unknown, mapped: BaseError): boolean =>
  mapped.params['reason'] === 'idempotency_key_reused';

/**
 * Checkout.com over its Unified Payments API through `HttpClient` of `@leyyo/http`, without the
 * SDK: JSON bodies, the secret key as a bearer token, `Cko-Idempotency-Key` on every call of a
 * payment that changes something. `create` is a payment with a token of Frames or Flow
 * (`tok_...`) or a stored source (`src_...`), `checkout` a Hosted Payments Page; capture, void and
 * refund are actions that Checkout.com answers with `202 Accepted`. A dispute is read, accepted
 * and contested with text evidence through the Disputes API, which takes no idempotency key.
 * Customers (`/customers`) and their instruments (`/instruments`, from a token) are kept in
 * Checkout.com's vault, without a key either; a saved instrument is paid with its `src_...` id.
 * Notifications are verified with `Cko-Signature`. Opening makes no call.
 */
export class PaymentCheckoutcom extends PaymentBase<HttpClient, PaymentCheckoutcomOptions> {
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
  ];
  /**
   * The Disputes API, the customers and the instruments take no `Cko-Idempotency-Key`
   * (Checkout.com lists the endpoints that do: payments, their actions and transfers), so an
   * answer to a dispute, a saved customer and a saved method are not here.
   */
  override readonly idempotentOperations: readonly PaymentOperation[] = [
    'create',
    'checkout',
    'capture',
    'cancel',
    'refund',
  ];

  /** Checkout.com keeps a key for 72 hours, unless the account has another time. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<PaymentOperation, number>>> = {
    create: 3 * DAY_MS,
  };

  /** The setup of a Checkout.com connection; `main` without a name. */
  static create(name?: string): PaymentCheckoutcomSetup {
    return new PaymentCheckoutcomSetup(
      name,
      (settings, n, _library, hooks) => new PaymentCheckoutcom(n, settings, hooks),
      PaymentCheckoutcomConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentCheckoutcomOptions, PaymentCheckoutcomOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('checkoutcom', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentCheckoutcomOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call. The host is the sandbox's for a `sk_sbox_` or `sk_test_`
   * key. A key of the previous platform goes without `Bearer`, through the client's request
   * signer, which writes `Authorization` as it is.
   * @throws {DeveloperError} `leyyo.payment.checkoutcom.missing-key`.
   */
  protected open(): Promise<HttpClient> {
    const { secretKey, prefix, baseUrl, callTimeoutMs, platform } = this.resolved();
    if (!secretKey.startsWith('sk_')) {
      throw new DeveloperError(
        'leyyo.payment.checkoutcom.missing-key',
        'A Checkout.com connection needs a secret key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Checkout.com takes the secret key (sk_sbox_... in the sandbox, sk_... in production) as a bearer token; a public key (pk_...) belongs to the browser.',
          fix: 'Give PAYMENT_CHECKOUTCOM_SECRET_KEY=sk_sbox_... from the Dashboard (Developers, Keys).',
        },
      );
    }
    const isSandbox = secretKey.startsWith('sk_sbox_') || secretKey.startsWith('sk_test_');
    const host = isSandbox ? 'api.sandbox.checkout.com' : 'api.checkout.com';
    const isPrevious =
      (platform ?? (PREVIOUS_KEY.test(secretKey) ? 'previous' : 'nas')) === 'previous';
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'checkoutcom',
        baseUrl: baseUrl ?? `https://${prefix === undefined ? '' : `${prefix}.`}${host}`,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        ...(isPrevious
          ? { signer: () => ({ Authorization: secretKey }) }
          : { tokenProvider: () => secretKey }),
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
    const source = wire.paymentMethod;
    if (source === undefined || !SOURCE.test(source)) {
      this.refuse('create', 'payment-method');
    }
    const body = {
      source: source.startsWith('tok_')
        ? { type: 'token', token: source }
        : { type: 'id', id: source },
      ...this._orderOf(wire, 'create'),
      // The customer kept at Checkout.com, the owner of a saved instrument.
      ...(wire.customerId === undefined ? {} : { customer: { id: wire.customerId } }),
      capture: wire.capture === 'automatic',
      success_url: wire.returnUrl,
      failure_url: wire.cancelUrl ?? wire.returnUrl,
      // 3-D Secure is the issuer's and Checkout.com's business; the redirect comes back in _links.
      '3ds': { enabled: true },
    };
    const payment = await this._post<CkoPayment>(native, 'payments', body, signal, wire);
    return this._paymentOf(payment);
  }

  protected override async createCheckout(
    native: HttpClient,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    if (wire.expiresAt !== undefined) {
      this.refuse('checkout', 'expires-at');
    }
    const country = wire.customer?.address?.country;
    if (country === undefined) {
      // The page needs the billing country.
      this.refuse('checkout', 'customer');
    }
    const body = {
      ...this._orderOf(wire, 'checkout'),
      billing: { address: { country } },
      products: wire.items.map((i) => ({
        name: i.name,
        quantity: i.quantity,
        price: this._amountOf(i.unitAmount, 'checkout', true),
      })),
      capture: wire.capture === 'automatic',
      locale: wire.locale,
      success_url: wire.returnUrl,
      failure_url: wire.cancelUrl ?? wire.returnUrl,
      cancel_url: wire.cancelUrl ?? wire.returnUrl,
    };
    const page = await this._post<CkoPage>(native, 'hosted-payments', body, signal, wire);
    const url = page._links?.redirect?.href;
    if (typeof page.id !== 'string' || typeof url !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    return { id: page.id, url };
  }

  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    return this._paymentOf(await this._read(native, paymentId, signal));
  }

  /** A capture is answered `202`; the payment is read after it. */
  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const path = `payments/${encodeURIComponent(wire.paymentId)}/captures`;
    const amount = wire.amount === undefined ? undefined : this._amountOf(wire.amount, 'capture');
    const captureKey = this.markOf(wire);
    await this.sendOnce<object>(
      wire,
      'capture',
      async () => {
        const actions = await this._actionsOf(native, wire.paymentId, 'Capture', signal);
        const answer = actions.find((a) => a.metadata?.['captureKey'] === captureKey);
        // The actions name no currency: the base checked it against the payment.
        const amount = this._moneyOf(answer?.amount, wire.amount?.currency);
        return { made: answer && { answer, amount }, isComplete: true };
      },
      () => this._post<CkoAction>(native, path, { amount, metadata: { captureKey } }, signal, wire),
      isReused,
    );
    return this.readBack('capture', async () =>
      this._paymentOf(await this._read(native, wire.paymentId, signal)),
    );
  }

  /** A void is answered `202`; the payment is read after it. */
  protected override async cancelPayment(
    native: HttpClient,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const path = `payments/${encodeURIComponent(wire.paymentId)}/voids`;
    await this._post<CkoAction>(native, path, {}, signal, wire);
    return this.readBack('cancel', async () =>
      this._paymentOf(await this._read(native, wire.paymentId, signal)),
    );
  }

  /**
   * A refund of `amount`, or of what is left to refund (read first, so the answer has its amount);
   * answered `202`, so it is `pending` until the `payment_refunded` notification.
   */
  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    let amount: PaymentAmount;
    // Checkout.com's minor units of the amount sent.
    let sent: number;
    if (wire.amount === undefined) {
      const payment = await this.readFirst('refund', () =>
        this._read(native, wire.paymentId, signal),
      );
      const left = payment.balances?.available_to_refund;
      const currency = payment.currency;
      const money = this._moneyOf(left, currency);
      if (typeof left !== 'number' || money === undefined || left <= 0) {
        const error = this.notSent(
          new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' }),
          'refund',
        );
        if (typeof left !== 'number' || money === undefined) {
          throw error;
        }
        if (payment.balances?.total_captured === 0) {
          throw this.notCaptured();
        }
        return this._refundMade(native, wire, currency, error, signal);
      }
      amount = money;
      sent = left;
    } else {
      amount = wire.amount;
      sent = this._amountOf(wire.amount, 'refund');
    }
    const path = `payments/${encodeURIComponent(wire.paymentId)}/refunds`;
    // A refund has no reason of its own; its metadata keeps it in Checkout.com's records, and the
    // key, so a repeat finds its own refund.
    const body = {
      amount: sent,
      reference: wire.reference,
      metadata: {
        ...(wire.reason === undefined ? {} : { reason: wire.reason }),
        refundKey: this.markOf(wire),
      },
    };
    return this.sendOnce(
      wire,
      'refund',
      async () =>
        this._byKey(
          await this._actionsOf(native, wire.paymentId, 'Refund', signal),
          wire,
          amount.currency,
        ),
      async () => {
        const action = await this._post<CkoAction>(native, path, body, signal, wire);
        if (typeof action.action_id !== 'string') {
          throw new PaymentProviderError({
            connection: this.name,
            driver: this.tech,
            op: 'refund',
          });
        }
        return {
          id: action.action_id,
          paymentId: wire.paymentId,
          status: 'pending',
          providerStatus: 'accepted',
          amount: { value: amount.value, currency: amount.currency },
        };
      },
      isReused,
    );
  }

  /**
   * The refund of the key (in its metadata), made by a call whose answer was lost.
   * @throws {PaymentOutcomeUnknownError} `nothing-left` when none has it, with the `refundId` of the
   * one refund that has the reference; `refusal` for a call without a key and such a refund.
   */
  private async _refundMade(
    native: HttpClient,
    wire: WireRefund,
    currency: string | undefined,
    refusal: BaseError,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const { reference, paymentId } = wire;
    if (wire.isKeyGiven !== true && reference === undefined) {
      throw refusal;
    }
    const refunds = await this.readFirst('refund', () =>
      this._actionsOf(native, paymentId, 'Refund', signal),
    );
    const made = this.madeOnce(wire, 'refund', this._byKey(refunds, wire, currency));
    if (made === undefined) {
      const named = refunds.filter((r) => reference !== undefined && r.reference === reference);
      throw this.nothingLeft(wire, refusal, named.length === 1 ? named[0]?.id : undefined);
    }
    return made;
  }

  /** The captures or the refunds of a payment that were not declined. */
  private async _actionsOf(
    native: HttpClient,
    paymentId: string,
    type: 'Capture' | 'Refund',
    signal: AbortSignal,
  ): Promise<readonly CkoPaymentAction[]> {
    const { body } = await native.get<readonly CkoPaymentAction[]>(
      `payments/${encodeURIComponent(paymentId)}/actions`,
      { signal, retry: false },
    );
    return (Array.isArray(body) ? (body as readonly CkoPaymentAction[]) : []).filter(
      (a) => a.type === type && a.approved !== false,
    );
  }

  /** The refund whose metadata has the key of the call. */
  private _byKey(
    refunds: readonly CkoPaymentAction[],
    wire: WireRefund,
    currency: string | undefined,
  ): PaymentKeyLookup<PaymentMade<PaymentRefund>> {
    const key = this.markOf(wire);
    const made = refunds.find((r) => r.metadata?.['refundKey'] === key);
    const amount = this._moneyOf(made?.amount, currency);
    if (made === undefined) {
      return { isComplete: true };
    }
    if (made.id === undefined || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    const answer: PaymentRefund = {
      id: made.id,
      paymentId: wire.paymentId,
      status: 'pending',
      providerStatus: 'accepted',
      amount,
    };
    return { made: { answer, amount }, isComplete: true };
  }

  protected override async readDispute(
    native: HttpClient,
    disputeId: string,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    return this._disputeOf(await this._readDispute(native, disputeId, signal), 'get-dispute');
  }

  /**
   * `accept` is `POST /disputes/{id}/accept`. `contest` attaches the text as
   * `additional_evidence_text` (`PUT /disputes/{id}/evidence`, which replaces what was attached
   * before), then submits it (`POST /disputes/{id}/evidence`), after which it cannot be changed.
   * The calls answer without a body, so the dispute is read after them. They take no idempotency
   * key: a call again of an answered dispute is refused by Checkout.com
   * (`dispute_already_accepted`, `dispute_already_under_review`).
   * @throws {PaymentInvalidError} `evidence` for a text longer than 500 characters.
   */
  protected override async answerPaymentDispute(
    native: HttpClient,
    wire: WireDisputeAnswer,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    const path = `disputes/${encodeURIComponent(wire.disputeId)}`;
    const options = { signal, retry: false } as const;
    if (wire.action === 'accept') {
      await native.post(`${path}/accept`, undefined, options);
    } else {
      const { evidence } = wire;
      if (evidence === undefined || evidence.length > MAX_EVIDENCE) {
        this.refuse('answer-dispute', 'evidence');
      }
      await native.put(`${path}/evidence`, { additional_evidence_text: evidence }, options);
      await native.post(`${path}/evidence`, undefined, options);
    }
    return this.readBack('answer-dispute', async () =>
      this._disputeOf(await this._readDispute(native, wire.disputeId, signal), 'answer-dispute'),
    );
  }

  /**
   * `POST /customers`: Checkout.com keeps the e-mail address (required) and the name; the
   * application's own id goes into the metadata (`reference`), since a customer has no field for
   * it. The phone is not sent (Checkout.com takes it as a country code and a number). No
   * idempotency key: a second customer with the same address is refused
   * (`customer_email_already_exists`, a conflict).
   * @throws {PaymentInvalidError} `customer` without an e-mail address or with an own id above
   * 100 characters.
   */
  protected override async saveProviderCustomer(
    native: HttpClient,
    wire: WireCustomerSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedCustomer> {
    const { id, email, name } = wire.customer;
    if (email === undefined || (id !== undefined && id.length > MAX_CUSTOMER_METADATA)) {
      this.refuse('save-customer', 'customer');
    }
    const body = {
      email,
      name,
      ...(id === undefined ? {} : { metadata: { reference: id } }),
    };
    const { body: answer } = await native.post<{ id?: string }>('customers', body, {
      signal,
      retry: false,
    });
    if (typeof answer.id !== 'string') {
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op: 'save-customer',
      });
    }
    return { id: answer.id, ...(id === undefined ? {} : { reference: id }) };
  }

  /** `DELETE /customers/{id}`: the customer and all of its instruments. */
  protected override async deleteProviderCustomer(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<void> {
    await native.delete(`customers/${encodeURIComponent(customerId)}`, { signal, retry: false });
  }

  /**
   * `POST /instruments` of the type `token`: an instrument of the customer from a token of Frames
   * or Flow. Checkout.com answers `201`, or `200` with the instrument it keeps already for the
   * same card and customer, so saving twice gives one instrument.
   * @throws {PaymentInvalidError} `payment-method` for what is no `tok_...` (a card number, a
   * saved `src_...`).
   */
  protected override async savePaymentMethod(
    native: HttpClient,
    wire: WireMethodSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedMethod> {
    if (!TOKEN.test(wire.paymentMethod)) {
      this.refuse('save-method', 'payment-method');
    }
    const body = {
      type: 'token',
      token: wire.paymentMethod,
      customer: { id: wire.customerId },
    };
    const { body: answer } = await native.post<CkoInstrument>('instruments', body, {
      signal,
      retry: false,
    });
    const method = this._methodOf(answer, wire.customerId);
    if (method === undefined) {
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op: 'save-method',
      });
    }
    return method;
  }

  /** The `instruments` of `GET /customers/{id}`: Checkout.com has no list of its own. */
  protected override async listPaymentMethods(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly PaymentSavedMethod[]> {
    const { body } = await native.get<{ instruments?: readonly CkoInstrument[] }>(
      `customers/${encodeURIComponent(customerId)}`,
      { signal, retry: false },
    );
    return (body.instruments ?? [])
      .map((i) => this._methodOf(i, customerId))
      .filter((i) => i !== undefined);
  }

  /** `DELETE /instruments/{id}`; the customer id is not needed. */
  protected override async deletePaymentMethod(
    native: HttpClient,
    wire: WireMethodDelete,
    signal: AbortSignal,
  ): Promise<void> {
    await native.delete(`instruments/${encodeURIComponent(wire.methodId)}`, {
      signal,
      retry: false,
    });
  }

  /**
   * Verifies `Cko-Signature`: the HMAC-SHA256 of the raw body with the webhook's signature key, as
   * hex. Checkout.com signs no timestamp, so there is no replay window to check.
   * @throws {DeveloperError} `leyyo.payment.checkoutcom.missing-webhook-secret`.
   */
  protected override verifyNotification(
    _native: HttpClient,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const { webhookSecret } = this.resolved();
    if (webhookSecret === undefined || webhookSecret === '') {
      throw new DeveloperError(
        'leyyo.payment.checkoutcom.missing-webhook-secret',
        'Verifying a Checkout.com notification needs the signature key of the webhook',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Checkout.com signs every webhook with the key of its webhook (Cko-Signature); without it nothing can be verified.',
          fix: 'Give PAYMENT_CHECKOUTCOM_WEBHOOK_SECRET with the signature key of the webhook in the Dashboard.',
        },
      );
    }
    const given = wire.headers['cko-signature'] ?? this.unverified('no-signature');
    const expected = webhookHmac.hmac('sha256', webhookSecret, wire.bytes, 'hex');
    if (!webhookHmac.isEqual(expected, given.toLowerCase())) {
      this.unverified('signature');
    }
    return Promise.resolve([this._eventOf(JSON.parse(wire.text) as CkoEvent)]);
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { error_codes: codes } = (e.sensitive['body'] ?? {}) as CkoError;
    return codes?.[0];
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
    const { error_codes: codes } = (e.sensitive['body'] ?? {}) as CkoError;
    const byCode = codes?.map((c) => CODES[c]).find((c) => c !== undefined);
    if (byCode !== undefined) {
      return byCode;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /** The fields of a payment and of a page that an order fills. */
  private _orderOf(wire: WireOrder, op: 'create' | 'checkout'): Readonly<Record<string, unknown>> {
    const { processingChannelId } = this.resolved();
    const { customer } = wire;
    return {
      amount: this._amountOf(wire.amount, op),
      currency: wire.amount.currency,
      reference: wire.reference,
      description: wire.description,
      processing_channel_id: processingChannelId,
      metadata: wire.metadata,
      ...(customer?.email === undefined && customer?.name === undefined
        ? {}
        : { customer: { email: customer.email, name: customer.name } }),
    };
  }

  /** `GET /payments/{id}`. */
  private async _read(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<CkoPayment> {
    const { body } = await native.get<CkoPayment>(`payments/${encodeURIComponent(paymentId)}`, {
      signal,
      retry: false,
    });
    return body;
  }

  /** `GET /disputes/{id}`. */
  private async _readDispute(
    native: HttpClient,
    disputeId: string,
    signal: AbortSignal,
  ): Promise<CkoDispute> {
    const { body } = await native.get<CkoDispute>(`disputes/${encodeURIComponent(disputeId)}`, {
      signal,
      retry: false,
    });
    return body;
  }

  /**
   * A dispute, mapped: its amount in ISO 4217 units, the scheme's reason code, and the day the
   * evidence is due while it is asked for. A status the driver does not know is `under-review`.
   * @throws {PaymentProviderError} for an answer without an id or a status.
   */
  private _disputeOf(dispute: CkoDispute, op: PaymentOperation): PaymentDispute {
    const { id, status } = dispute;
    if (typeof id !== 'string' || typeof status !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op });
    }
    const mapped = DISPUTE_STATUSES[status] ?? 'under-review';
    const amount = this._moneyOf(dispute.amount, dispute.currency);
    const paymentId = dispute.payment?.id;
    const due =
      mapped === 'needs-response' && typeof dispute.evidence_required_by === 'string'
        ? new Date(dispute.evidence_required_by)
        : undefined;
    return {
      id,
      ...(typeof paymentId === 'string' ? { paymentId } : {}),
      status: mapped,
      providerStatus: status,
      ...(amount === undefined ? {} : { amount }),
      ...(typeof dispute.reason_code === 'string' ? { reason: dispute.reason_code } : {}),
      ...(due === undefined || Number.isNaN(due.getTime()) ? {} : { respondBy: due }),
    };
  }

  /**
   * An instrument as a saved method: its type (`card`), its scheme, the last four digits and the
   * expiry, nothing else of the card; `undefined` without an id.
   */
  private _methodOf(
    instrument: CkoInstrument,
    customerId: string | undefined,
  ): PaymentSavedMethod | undefined {
    const { id, type, scheme, last4, expiry_month: month, expiry_year: year } = instrument;
    if (typeof id !== 'string') {
      return undefined;
    }
    const owner = instrument.customer?.id ?? customerId;
    const digits = typeof last4 === 'number' ? String(last4).padStart(4, '0') : last4;
    return {
      id,
      ...(owner === undefined ? {} : { customerId: owner }),
      kind: typeof type === 'string' ? type : 'card',
      ...(typeof scheme === 'string' ? { brand: scheme } : {}),
      ...(typeof digits === 'string' && /^[0-9]{4}$/.test(digits) ? { last4: digits } : {}),
      ...(typeof month === 'number' ? { expiryMonth: month } : {}),
      ...(typeof year === 'number' ? { expiryYear: year } : {}),
    };
  }

  /** A `POST` of JSON with the idempotency key of the call. */
  private async _post<T>(
    native: HttpClient,
    path: string,
    body: unknown,
    signal: AbortSignal,
    wire: { readonly idempotencyKey: string },
  ): Promise<T> {
    const answer = await native.post<T>(path, body, {
      headers: { 'Cko-Idempotency-Key': wire.idempotencyKey },
      signal,
      retry: false,
    });
    return answer.body;
  }

  /**
   * A payment, mapped: a `Pending` one with a redirect waits for the customer (3-D Secure).
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(payment: CkoPayment): Payment {
    const { id, status, amount, currency } = payment;
    if (
      typeof id !== 'string' ||
      typeof status !== 'string' ||
      typeof amount !== 'number' ||
      typeof currency !== 'string'
    ) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const redirect = payment._links?.redirect?.href;
    const mapped =
      status === 'Pending' && redirect !== undefined
        ? 'requires-action'
        : (STATUSES[status] ?? 'pending');
    const money = this._moneyOf(amount, currency);
    if (money === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const captured = this._moneyOf(payment.balances?.total_captured, currency);
    const refunded = this._moneyOf(payment.balances?.total_refunded, currency);
    return {
      id,
      status: mapped,
      providerStatus: status,
      amount: money,
      ...(captured === undefined || captured.value === 0 ? {} : { capturedAmount: captured }),
      ...(refunded === undefined || refunded.value === 0 ? {} : { refundedAmount: refunded }),
      ...(payment.reference === undefined ? {} : { reference: payment.reference }),
      ...(mapped === 'failed' && payment.response_code !== undefined
        ? { failure: payment.response_code }
        : {}),
      ...(mapped === 'requires-action' && redirect !== undefined
        ? { action: { kind: 'redirect' as const, url: redirect } }
        : {}),
    };
  }

  /**
   * An amount in Checkout.com's minor units: two digits but for its full-amount and three-decimal
   * currencies, so CLP (none in ISO 4217) is sent times 100 and CLF (four in ISO) in cents.
   * @throws {PaymentInvalidError} `amount` (or `items` for the price of an item) for an amount it
   * cannot take: a fraction it has no digits for, a last digit other than 0 of a three-decimal
   * currency, more than nine digits.
   */
  private _amountOf(amount: WireAmount, op: PaymentOperation, isItem = false): number {
    const value = paymentCurrencyTool.rescale(
      amount.value,
      amount.exponent,
      this._exponentOf(amount.currency),
    );
    if (
      value === undefined ||
      value > MAX_AMOUNT ||
      (THREE_DECIMALS.has(amount.currency) && value % 10 !== 0)
    ) {
      this.refuse(op, isItem ? 'items' : 'amount');
    }
    return value;
  }

  /** An amount of Checkout.com in ISO 4217 minor units; `undefined` when it cannot be read. */
  private _moneyOf(value: unknown, currency: unknown): PaymentAmount | undefined {
    if (typeof value !== 'number' || typeof currency !== 'string') {
      return undefined;
    }
    const iso = paymentCurrencyTool.findExponent(currency);
    const scaled =
      iso === undefined
        ? value
        : paymentCurrencyTool.rescale(value, this._exponentOf(currency), iso);
    return scaled === undefined ? undefined : { value: scaled, currency };
  }

  /** The digits Checkout.com takes for a currency. */
  private _exponentOf(currency: string): number {
    return ZERO_DECIMALS.has(currency) ? 0 : THREE_DECIMALS.has(currency) ? 3 : 2;
  }

  /**
   * An event of a dispute: the dispute (`data.id`), where it stands, its payment and the disputed
   * amount; never a status of the payment.
   */
  private _disputeEventOf(
    type: string,
    event: CkoEvent,
    amount: PaymentAmount | undefined,
  ): PaymentEvent {
    const { data } = event;
    const disputeStatus = DISPUTE_EVENT_STATUSES[type];
    return {
      ...(event.id === undefined ? {} : { id: event.id }),
      type,
      ...(data?.payment_id === undefined ? {} : { paymentId: data.payment_id }),
      ...(data?.id === undefined ? {} : { disputeId: data.id }),
      ...(disputeStatus === undefined ? {} : { disputeStatus }),
      ...(amount === undefined ? {} : { amount }),
      ...(data?.payment_reference === undefined ? {} : { reference: data.payment_reference }),
      ...(event.created_on === undefined ? {} : { occurredAt: new Date(event.created_on) }),
    };
  }

  /** An event of a webhook as a payment event; one of a dispute through `_disputeEventOf`. */
  private _eventOf(event: CkoEvent): PaymentEvent {
    const type = event.type ?? 'unknown';
    const { data } = event;
    const amount = this._moneyOf(data?.amount, data?.currency);
    if (type.startsWith(DISPUTE_EVENT)) {
      return this._disputeEventOf(type, event, amount);
    }
    const status = EVENT_STATUSES[type];
    const isRefund = type === 'payment_refunded' || type === 'payment_refund_pending';
    return {
      ...(event.id === undefined ? {} : { id: event.id }),
      type,
      ...(data?.id === undefined ? {} : { paymentId: data.id }),
      ...(isRefund && data?.action_id !== undefined ? { refundId: data.action_id } : {}),
      ...(status === undefined ? {} : { status }),
      ...(amount === undefined ? {} : { amount }),
      ...(data?.reference === undefined ? {} : { reference: data.reference }),
      ...(event.created_on === undefined ? {} : { occurredAt: new Date(event.created_on) }),
    };
  }
}
