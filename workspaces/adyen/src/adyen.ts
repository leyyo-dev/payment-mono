import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentProviderError,
  PaymentSetup,
  PaymentTimeoutError,
  paymentCurrencyTool,
  type Payment,
  type PaymentAmount,
  type PaymentCheckout,
  type PaymentDisputeStatus,
  type PaymentErrorClass,
  type PaymentEvent,
  type PaymentFeature,
  type PaymentHook,
  type PaymentOperation,
  type PaymentRefund,
  type PaymentSettings,
  type PaymentStatus,
  type WireAmount,
  type WireCancel,
  type WireCapture,
  type WireCheckout,
  type WireCreate,
  type WireNotification,
  type WireOrder,
  type WireRefund,
  type PaymentTransport,
} from '@leyyo/payment';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  PAYMENT_ADYEN_API_VERSION,
  PAYMENT_ADYEN_TEST_URL,
  PaymentAdyenConfig,
  type PaymentAdyenOptions,
} from './config/adyen.config.ts';

/** The setup of `PaymentAdyen`: `.configure(...)`, `.attach()`. */
export class PaymentAdyenSetup extends PaymentSetup<PaymentAdyen, PaymentAdyenOptions> {}

/** An amount of Adyen. */
interface AdyenAmount {
  readonly value?: number;
  readonly currency?: string;
}

/** The answer of `POST /payments`. */
interface AdyenPayment {
  readonly pspReference?: string;
  readonly resultCode?: string;
  readonly merchantReference?: string;
  readonly amount?: AdyenAmount;
  readonly refusalReasonCode?: string;
  readonly action?: { readonly type?: string; readonly url?: string; readonly method?: string };
}

/** The answer of a capture, a refund, a cancel or a reversal (`received`). */
interface AdyenModification {
  readonly pspReference?: string;
  readonly paymentPspReference?: string;
  readonly status?: string;
  readonly amount?: AdyenAmount;
}

/** An item of a standard notification. */
interface AdyenItem {
  readonly pspReference?: string;
  readonly originalReference?: string;
  readonly merchantAccountCode?: string;
  readonly merchantReference?: string;
  readonly amount?: AdyenAmount;
  readonly eventCode?: string;
  readonly eventDate?: string;
  readonly success?: string;
  readonly additionalData?: {
    readonly hmacSignature?: string;
    readonly 'modification.action'?: string;
  };
}

/** The body of a standard notification. */
interface AdyenNotification {
  readonly live?: string;
  readonly notificationItems?: readonly { readonly NotificationRequestItem?: AdyenItem }[];
}

/** The body of Adyen's errors. */
interface AdyenError {
  readonly errorType?: string;
  readonly errorCode?: string;
}

/**
 * The digits Adyen takes for a currency where it differs from ISO 4217: CLP and ISK with two,
 * CVE and IDR with none.
 */
const EXPONENTS: Readonly<Record<string, number>> = { CLP: 2, ISK: 2, CVE: 0, IDR: 0 };

/** The `resultCode`s of `/payments`; `Authorised` depends on the capture. */
const RESULTS: Readonly<Record<string, PaymentStatus>> = {
  RedirectShopper: 'requires-action',
  IdentifyShopper: 'requires-action',
  ChallengeShopper: 'requires-action',
  PresentToShopper: 'requires-action',
  Pending: 'pending',
  Received: 'pending',
  Refused: 'failed',
  Error: 'failed',
  Cancelled: 'canceled',
};

/** The events of a successful notification that tell the status. */
const EVENTS: Readonly<Record<string, PaymentStatus>> = {
  AUTHORISATION: 'authorized',
  CAPTURE: 'succeeded',
  CANCELLATION: 'canceled',
  OFFER_CLOSED: 'expired',
};

/**
 * The events of a dispute, with where it stands after each: a request for information is an
 * inquiry; a notification of chargeback and the chargeback itself (the money taken back) wait
 * for a defense until Adyen's deadline; a reversed chargeback and a won pre-arbitration are won; a
 * second chargeback and a lost pre-arbitration are lost. `DISPUTE_DEFENSE_PERIOD_ENDED` and
 * `INFORMATION_SUPPLIED` name the dispute without a status.
 */
const DISPUTES: Readonly<Record<string, PaymentDisputeStatus | undefined>> = {
  REQUEST_FOR_INFORMATION: 'inquiry',
  NOTIFICATION_OF_CHARGEBACK: 'needs-response',
  CHARGEBACK: 'needs-response',
  CHARGEBACK_REVERSED: 'won',
  SECOND_CHARGEBACK: 'lost',
  PREARBITRATION_WON: 'won',
  PREARBITRATION_LOST: 'lost',
  INFORMATION_SUPPLIED: 'under-review',
  DISPUTE_DEFENSE_PERIOD_ENDED: undefined,
};

/** The event that ends a reversal: Adyen canceled the payment or refunded it. */
const REVERSAL = 'CANCEL_OR_REFUND';

/**
 * The keys of a card that must never reach the platform unencrypted.
 * @see PCI DSS 4.0.1
 */
const RAW_CARD = ['number', 'cvc', 'expiryMonth', 'expiryYear'];

/** Adyen's limits of `metadata`: 20 keys of 20 characters, values of 80. */
const MAX_METADATA = 20;
const MAX_METADATA_KEY = 20;
const MAX_METADATA_VALUE = 80;
/** A session stays open at most 24 hours. */
const MAX_SESSION_MS = 24 * 60 * 60 * 1000;

/**
 * Adyen over its Checkout API (v72) through `HttpClient` of `@leyyo/http`, without the SDK: JSON
 * bodies, the API key in `X-API-Key`, `Idempotency-Key` on every call. `checkout` is a session of
 * Hosted Checkout (`mode: hosted`), `create` a payment with the `paymentMethod` that Adyen's
 * Drop-in or Components made (encrypted card fields, a wallet's token), captures, cancels and
 * refunds are modifications Adyen answers `received` and finishes later; a cancel and a refund of
 * the whole payment (a reversal) are answered without an amount. The Checkout API reads no
 * payment, so there is no `get`; the outcome comes with the notification, verified by its HMAC
 * signature. Opening makes no call.
 */
export class PaymentAdyen extends PaymentBase<HttpClient, PaymentAdyenOptions> {
  readonly features: readonly PaymentFeature[] = [
    'create',
    'checkout',
    'capture',
    'partial-capture',
    'cancel',
    'refund',
    'partial-refund',
    'verify',
  ];

  /** The setup of an Adyen connection; `main` without a name. */
  static create(name?: string): PaymentAdyenSetup {
    return new PaymentAdyenSetup(
      name,
      (settings, n, _library, hooks) => new PaymentAdyen(n, settings, hooks),
      PaymentAdyenConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentAdyenOptions, PaymentAdyenOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('adyen', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentAdyenOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call. Test environment without `livePrefix`.
   * @throws {DeveloperError} `leyyo.payment.adyen.missing-key`.
   */
  protected open(): Promise<HttpClient> {
    const { apiKey, merchantAccount, livePrefix, baseUrl, callTimeoutMs } = this.resolved();
    if (apiKey === '' || merchantAccount === '') {
      throw new DeveloperError(
        'leyyo.payment.adyen.missing-key',
        'An Adyen connection needs an API key and a merchant account',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Adyen takes the API key of a web service user in X-API-Key; every payment names its merchant account.',
          fix: 'Give PAYMENT_ADYEN_API_KEY and PAYMENT_ADYEN_MERCHANT_ACCOUNT from the Customer Area.',
        },
      );
    }
    const live =
      livePrefix === undefined
        ? PAYMENT_ADYEN_TEST_URL
        : `https://${livePrefix}-checkout-live.adyenpayments.com/checkout`;
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'adyen',
        baseUrl: baseUrl ?? live,
        // A third party: no correlation id, no baggage; only its own credentials.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        headers: { 'X-API-Key': apiKey },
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
    const method = this._methodOf(wire.paymentMethod);
    if (wire.returnUrl === undefined) {
      // 3-D Secure and redirect methods come back to it.
      this.refuse('create', 'return-url');
    }
    if (wire.cancelUrl !== undefined) {
      this.refuse('create', 'cancel-url');
    }
    const body = {
      ...this._orderOf(wire, 'create'),
      paymentMethod: method,
      returnUrl: wire.returnUrl,
      channel: 'Web',
      ...(wire.capture === 'manual' ? { additionalData: { manualCapture: 'true' } } : {}),
    };
    const answer = await this._post<AdyenPayment>(native, 'payments', body, signal, wire);
    return this._paymentOf(answer, wire);
  }

  protected override async createCheckout(
    native: HttpClient,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    if (wire.capture === 'manual') {
      this.refuse('checkout', 'capture');
    }
    if (wire.cancelUrl !== undefined) {
      this.refuse('checkout', 'cancel-url');
    }
    const ahead = wire.expiresAt === undefined ? 0 : wire.expiresAt.getTime() - Date.now();
    if (ahead > MAX_SESSION_MS) {
      this.refuse('checkout', 'expires-at');
    }
    const body = {
      ...this._orderOf(wire, 'checkout'),
      mode: 'hosted',
      returnUrl: wire.returnUrl,
      expiresAt: wire.expiresAt?.toISOString(),
    };
    const session = await this._post<{ id?: string; url?: string; expiresAt?: string }>(
      native,
      'sessions',
      body,
      signal,
      wire,
    );
    if (typeof session.id !== 'string' || typeof session.url !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    return {
      id: session.id,
      url: session.url,
      ...(session.expiresAt === undefined ? {} : { expiresAt: new Date(session.expiresAt) }),
    };
  }

  /**
   * A capture: Adyen needs its amount and answers `received`; the `CAPTURE` notification tells
   * the end.
   */
  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const amount = wire.amount ?? this.refuse('capture', 'amount');
    const path = `payments/${encodeURIComponent(wire.paymentId)}/captures`;
    const body = {
      merchantAccount: this.resolved().merchantAccount,
      amount: this._amountOf(amount, 'capture'),
    };
    const answer = await this._post<AdyenModification>(native, path, body, signal, wire);
    return {
      id: answer.paymentPspReference ?? wire.paymentId,
      status: 'pending',
      providerStatus: answer.status ?? 'received',
      amount: { value: amount.value, currency: amount.currency },
    };
  }

  /**
   * A cancel of a payment that is not captured yet (`POST /payments/{pspReference}/cancels`):
   * Adyen answers `received` and nothing of the payment, so the answer has no amount; the
   * `CANCELLATION` notification tells the end. A payment that may be captured already is given
   * back with a `refund` without an amount (a reversal).
   */
  protected override async cancelPayment(
    native: HttpClient,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const path = `payments/${encodeURIComponent(wire.paymentId)}/cancels`;
    const body = { merchantAccount: this.resolved().merchantAccount };
    const answer = await this._post<AdyenModification>(native, path, body, signal, wire);
    return {
      id: answer.paymentPspReference ?? wire.paymentId,
      status: 'pending',
      providerStatus: answer.status ?? 'received',
    };
  }

  /**
   * A refund, answered `received`. With an amount it is `POST /payments/{pspReference}/refunds`,
   * whose `REFUND` notification tells the end. Without one it is a reversal of the whole payment
   * (`POST /payments/{pspReference}/reversals`): Adyen refunds a captured payment and cancels one
   * that is not captured yet, answers no amount, and tells the end with `CANCEL_OR_REFUND`. The
   * text of the reason is not sent (Adyen's `merchantRefundReason` is a fixed list).
   */
  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const { amount } = wire;
    const path = `payments/${encodeURIComponent(wire.paymentId)}/${amount === undefined ? 'reversals' : 'refunds'}`;
    const body = {
      merchantAccount: this.resolved().merchantAccount,
      ...(amount === undefined ? {} : { amount: this._amountOf(amount, 'refund') }),
      reference: wire.reference,
    };
    const answer = await this._post<AdyenModification>(native, path, body, signal, wire);
    if (typeof answer.pspReference !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id: answer.pspReference,
      paymentId: answer.paymentPspReference ?? wire.paymentId,
      status: 'pending',
      providerStatus: answer.status ?? 'received',
      ...(amount === undefined
        ? {}
        : { amount: { value: amount.value, currency: amount.currency } }),
    };
  }

  /**
   * Verifies a standard notification: every item's `additionalData.hmacSignature`, the base64
   * HMAC-SHA256 (key: the hex HMAC key) of `pspReference:originalReference:merchantAccountCode:
   * merchantReference:value:currency:eventCode:success`; the basic authentication of the webhook
   * when the options have its user; a live notification only on a live connection.
   * @throws {DeveloperError} `leyyo.payment.adyen.missing-hmac-key`.
   */
  protected override verifyNotification(
    _native: HttpClient,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const { hmacKey, webhookUser, webhookPassword, livePrefix } = this.resolved();
    if (hmacKey === undefined || !/^([0-9a-fA-F]{2})+$/.test(hmacKey)) {
      throw new DeveloperError(
        'leyyo.payment.adyen.missing-hmac-key',
        'Verifying an Adyen notification needs the HMAC key of the webhook, as hex',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Adyen signs every notification item with the HMAC key of its webhook; without it nothing can be verified.',
          fix: 'Give PAYMENT_ADYEN_HMAC_KEY (Customer Area, Developers, Webhooks, the webhook, HMAC key).',
        },
      );
    }
    if (webhookUser !== undefined) {
      const basic = Buffer.from(`${webhookUser}:${webhookPassword ?? ''}`, 'utf8').toString(
        'base64',
      );
      if (!webhookHmac.isEqual(`Basic ${basic}`, wire.headers['authorization'])) {
        this.unverified('basic-authentication');
      }
    }
    const body = JSON.parse(wire.text) as AdyenNotification;
    if ((body.live === 'true') !== (livePrefix !== undefined)) {
      this.unverified('environment');
    }
    const items = (body.notificationItems ?? []).map((i) => i.NotificationRequestItem ?? {});
    if (items.length === 0) {
      this.unverified('no-items');
    }
    const key = Buffer.from(hmacKey, 'hex');
    for (const item of items) {
      const expected = webhookHmac.hmac('sha256', key, this._signedOf(item), 'base64');
      if (!webhookHmac.isEqual(expected, item.additionalData?.hmacSignature)) {
        this.unverified('signature');
      }
    }
    return Promise.resolve(items.map((i) => this._eventOf(i)));
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { errorCode } = (e.sensitive['body'] ?? {}) as AdyenError;
    return errorCode;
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
    const { errorType } = (e.sensitive['body'] ?? {}) as AdyenError;
    if (errorType === 'security') {
      return PaymentAuthenticationError;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /**
   * The `paymentMethod` of `/payments`: the JSON of `state.data.paymentMethod` of Drop-in or
   * Components (encrypted card fields, a wallet's token), never a card in clear.
   * @throws {PaymentInvalidError} `payment-method` without it, for another text, for a raw card.
   */
  private _methodOf(given: string | undefined): Readonly<Record<string, unknown>> {
    let method: unknown;
    try {
      method = given === undefined ? undefined : JSON.parse(given);
    } catch {
      method = undefined;
    }
    const isValid =
      typeof method === 'object' &&
      method !== null &&
      typeof (method as { type?: unknown }).type === 'string' &&
      RAW_CARD.every((k) => !(k in method));
    if (!isValid) {
      this.refuse('create', 'payment-method');
    }
    return method as Readonly<Record<string, unknown>>;
  }

  /** The fields of a payment and of a session that an order fills. */
  private _orderOf(wire: WireOrder, op: PaymentOperation): Readonly<Record<string, unknown>> {
    const { metadata, customer } = wire;
    if (
      metadata !== undefined &&
      (Object.keys(metadata).length > MAX_METADATA ||
        Object.entries(metadata).some(
          ([k, v]) => k.length > MAX_METADATA_KEY || v.length > MAX_METADATA_VALUE,
        ))
    ) {
      this.refuse(op, 'metadata');
    }
    return {
      merchantAccount: this.resolved().merchantAccount,
      amount: this._amountOf(wire.amount, op),
      reference: wire.reference,
      shopperEmail: customer?.email,
      shopperIP: customer?.ip,
      countryCode: customer?.address?.country,
      shopperLocale: wire.locale,
      metadata,
      ...(wire.hasItems
        ? {
            lineItems: wire.items.map((i) => ({
              id: i.id,
              description: i.name,
              quantity: i.quantity,
              amountIncludingTax: this._amountOf(i.unitAmount, op).value,
            })),
          }
        : {}),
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
    const answer = await native.post<T>(`${PAYMENT_ADYEN_API_VERSION}/${path}`, body, {
      headers: { 'Idempotency-Key': wire.idempotencyKey },
      signal,
      retry: false,
    });
    return answer.body;
  }

  /**
   * An amount in Adyen's minor units.
   * @throws {PaymentInvalidError} `amount` for an amount Adyen cannot take in its digits.
   */
  private _amountOf(amount: WireAmount | PaymentAmount, op: PaymentOperation): AdyenAmount {
    const iso = paymentCurrencyTool.findExponent(amount.currency) ?? 2;
    const value = paymentCurrencyTool.rescale(amount.value, iso, EXPONENTS[amount.currency] ?? iso);
    if (value === undefined) {
      this.refuse(op, 'amount');
    }
    return { value, currency: amount.currency };
  }

  /** An amount of Adyen in ISO 4217 minor units; `undefined` when it cannot be read. */
  private _moneyOf(amount: AdyenAmount | undefined): PaymentAmount | undefined {
    const { value, currency } = amount ?? {};
    if (typeof value !== 'number' || typeof currency !== 'string') {
      return undefined;
    }
    const iso = paymentCurrencyTool.findExponent(currency) ?? 2;
    const scaled = paymentCurrencyTool.rescale(value, EXPONENTS[currency] ?? iso, iso);
    return scaled === undefined ? undefined : { value: scaled, currency };
  }

  /**
   * The answer of `/payments`, mapped: `Authorised` is `authorized` for a manual capture and
   * `succeeded` otherwise (Adyen captures it by itself).
   * @throws {PaymentProviderError} for an answer without a `pspReference` or a `resultCode`.
   */
  private _paymentOf(answer: AdyenPayment, wire: WireCreate): Payment {
    const { pspReference: id, resultCode } = answer;
    if (typeof id !== 'string' || typeof resultCode !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'create' });
    }
    const status: PaymentStatus =
      resultCode === 'Authorised'
        ? wire.capture === 'manual'
          ? 'authorized'
          : 'succeeded'
        : (RESULTS[resultCode] ?? 'pending');
    const { action } = answer;
    const isGet =
      action?.type === 'redirect' && action.method === 'GET' && action.url !== undefined;
    return {
      id,
      status,
      providerStatus: resultCode,
      amount: this._moneyOf(answer.amount) ?? {
        value: wire.amount.value,
        currency: wire.amount.currency,
      },
      reference: answer.merchantReference ?? wire.reference,
      ...(status === 'failed' && answer.refusalReasonCode !== undefined
        ? { failure: answer.refusalReasonCode }
        : {}),
      ...(status !== 'requires-action' || action === undefined
        ? {}
        : isGet
          ? { action: { kind: 'redirect' as const, url: action.url } }
          : { action: { kind: 'client' as const, token: JSON.stringify(action) } }),
    };
  }

  /** The text an item's HMAC signs. */
  private _signedOf(item: AdyenItem): string {
    return [
      item.pspReference,
      item.originalReference,
      item.merchantAccountCode,
      item.merchantReference,
      item.amount?.value,
      item.amount?.currency,
      item.eventCode,
      item.success,
    ]
      .map((v) => (v === undefined ? '' : String(v)))
      .join(':');
  }

  /**
   * An item of a notification as a payment event. The end of a reversal (`CANCEL_OR_REFUND`)
   * carries the id `refund` answered as `refundId`, and is `canceled` when Adyen says it
   * canceled the payment (`additionalData['modification.action']` is `cancel`).
   */
  private _eventOf(item: AdyenItem): PaymentEvent {
    const type = item.eventCode ?? 'unknown';
    if (type in DISPUTES) {
      return this._disputeEventOf(type, item);
    }
    const isSuccess = item.success === 'true';
    const isModification = item.originalReference !== undefined && item.originalReference !== '';
    const isReversal = type === REVERSAL;
    const isCanceled = isReversal && item.additionalData?.['modification.action'] === 'cancel';
    const status = isSuccess
      ? isCanceled
        ? 'canceled'
        : EVENTS[type]
      : type === 'AUTHORISATION' || type === 'CAPTURE'
        ? 'failed'
        : undefined;
    const amount = this._moneyOf(item.amount);
    const paymentId = isModification ? item.originalReference : item.pspReference;
    return {
      id: `${type}:${item.pspReference ?? ''}`,
      type,
      ...(paymentId === undefined ? {} : { paymentId }),
      ...((type === 'REFUND' || isReversal) && item.pspReference !== undefined
        ? { refundId: item.pspReference }
        : {}),
      ...(status === undefined ? {} : { status }),
      ...(amount === undefined ? {} : { amount }),
      ...(item.merchantReference === undefined ? {} : { reference: item.merchantReference }),
      ...(item.eventDate === undefined ? {} : { occurredAt: new Date(item.eventDate) }),
    };
  }

  /**
   * An item of a dispute as a payment event: the dispute is named by the `pspReference` of the
   * item (the dispute's own reference in Adyen's Disputes API), the payment by
   * `originalReference`; never the payment's status.
   */
  private _disputeEventOf(type: string, item: AdyenItem): PaymentEvent {
    const amount = this._moneyOf(item.amount);
    const disputeStatus = DISPUTES[type];
    const paymentId = item.originalReference;
    return {
      id: `${type}:${item.pspReference ?? ''}`,
      type,
      ...(paymentId === undefined || paymentId === '' ? {} : { paymentId }),
      ...(item.pspReference === undefined ? {} : { disputeId: item.pspReference }),
      ...(disputeStatus === undefined ? {} : { disputeStatus }),
      ...(amount === undefined ? {} : { amount }),
      ...(item.merchantReference === undefined ? {} : { reference: item.merchantReference }),
      ...(item.eventDate === undefined ? {} : { occurredAt: new Date(item.eventDate) }),
    };
  }
}
