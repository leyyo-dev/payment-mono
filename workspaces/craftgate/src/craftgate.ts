import { createHash, randomBytes } from 'node:crypto';
import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentBase,
  PaymentDeclinedError,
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
  type PaymentSettings,
  type PaymentStatus,
  type WireCancel,
  type WireCapture,
  type WireCheckout,
  type WireCreate,
  type WireNotification,
  type WireOrder,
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
  PAYMENT_CRAFTGATE_BASE_URL,
  PaymentCraftgateConfig,
  type PaymentCraftgateOptions,
} from './config/craftgate.config.ts';

const DAY_MS = 86_400_000;

/** The setup of `PaymentCraftgate`: `.configure(...)`, `.attach()`. */
export class PaymentCraftgateSetup extends PaymentSetup<
  PaymentCraftgate,
  PaymentCraftgateOptions
> {}

/** The client of a connection: the `HttpClient` and the address the signature covers. */
export interface PaymentCraftgateNative {
  /** The client of the API. */
  readonly client: HttpClient;
  /** The address of the API without a trailing `/`, a part of every signature. */
  readonly baseUrl: string;
}

/** A payment of Craftgate, with what the driver reads. */
interface CraftgatePayment {
  readonly id?: number | string;
  readonly price?: number;
  readonly paidPrice?: number;
  readonly currency?: string;
  readonly conversationId?: string | null;
  readonly paymentStatus?: string;
  readonly paymentPhase?: string;
  readonly paymentError?: { readonly errorCode?: string; readonly errorGroup?: string } | null;
  readonly paymentTransactions?: readonly CraftgateTransaction[] | null;
}

/** A line of a payment, with what the driver reads. */
interface CraftgateTransaction {
  readonly id?: number;
  readonly subMerchantMemberId?: number | null;
  /** `WAITING_FOR_APPROVAL`, `APPROVED` or `PAYOUT_STARTED`. */
  readonly transactionStatus?: string;
}

/** The answer of an approval: one entry per transaction, a failed one with HTTP 200. */
interface CraftgateApprovals {
  readonly items?: readonly {
    readonly approvalStatus?: string;
    readonly failedReasonCode?: string;
  }[];
}

/** The answer of `checkout-payments/init`. */
interface CraftgateCheckout {
  readonly token?: string;
  readonly pageUrl?: string;
  readonly tokenExpireDate?: string;
}

/** A refund of a payment or of one of its transactions. */
interface CraftgateRefund {
  readonly id?: number | string;
  readonly status?: string;
  readonly refundType?: string;
  readonly refundPrice?: number;
  readonly currency?: string;
  readonly paymentId?: number | string;
}

/** The body of Craftgate's errors. */
interface CraftgateErrorBody {
  readonly errors?: {
    readonly errorCode?: string;
    readonly errorGroup?: string;
  };
}

/** A webhook of Craftgate. */
interface CraftgateWebhook {
  readonly eventType?: string;
  readonly eventTime?: string;
  readonly eventTimestamp?: number | string;
  readonly status?: string;
  readonly payloadId?: string | number;
}

/** The currencies Craftgate takes (its `Currency`). */
const CURRENCIES = new Set([
  'TRY',
  'USD',
  'EUR',
  'GBP',
  'ARS',
  'BRL',
  'CNY',
  'AED',
  'IQD',
  'AZN',
  'KZT',
  'KWD',
  'SAR',
  'BHD',
  'RUB',
  'JPY',
  'EGP',
  'MXN',
  'RON',
]);

/** The statuses of a refund. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  SUCCESS: 'succeeded',
  FAILURE: 'failed',
  WAITING: 'pending',
};

/** The events whose `payloadId` is a payment's id. */
const PAYMENT_EVENTS = new Set(['API_AUTH', 'API_VERIFY_AND_AUTH', 'THREEDS_VERIFY']);

/** The events of an authorization, whose `FAILURE` is a failed payment. */
const AUTH_EVENTS = new Set([...PAYMENT_EVENTS, 'CHECKOUTFORM_AUTH']);

/** The events whose `payloadId` is a refund's id. */
const REFUND_EVENTS = new Set(['REFUND', 'REFUND_TX']);

/** The number of a sub-merchant member. */
const MEMBER = /^[1-9][0-9]{0,14}$/;
/** The statuses of a transaction the platform approved. */
const RELEASED: ReadonlySet<string> = new Set(['APPROVED', 'PAYOUT_STARTED']);

/** A payment id of Craftgate: a number; anything else is the token of a checkout. */
const NUMERIC = /^\d+$/;

/** The letters of the random key of a request. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** The error codes above it are payment errors (declines); below it validation errors. */
const PAYMENT_ERROR_CODE = 10_000;

/**
 * Craftgate over its REST API through `HttpClient` of `@leyyo/http`, without the SDK: every
 * request signed in its own headers (`x-api-key`, `x-rnd-key`, `x-auth-version: 1`,
 * `x-signature`, the base64 SHA-256 of the URL, the API key, the secret key, the random key and
 * the body), `x-idempotency-key` on every call that changes something. `checkout` opens the
 * checkout form, `create` charges a stored card (`cardUserKey:cardToken`), `capture` is a
 * post-auth, `cancel` and `refund` go through the refund API. Opening makes no call.
 */
export class PaymentCraftgate extends PaymentBase<PaymentCraftgateNative, PaymentCraftgateOptions> {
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
    'splits',
    'release-split',
    'hold-split',
  ];

  /** Craftgate does not say how long it keeps a key: a day is taken. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<PaymentOperation, number>>> = {
    create: DAY_MS,
    refund: DAY_MS,
  };

  /** The setup of a Craftgate connection; `main` without a name. */
  static create(name?: string): PaymentCraftgateSetup {
    return new PaymentCraftgateSetup(
      name,
      (settings, n, _library, hooks) => new PaymentCraftgate(n, settings, hooks),
      PaymentCraftgateConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentCraftgateOptions, PaymentCraftgateOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('craftgate', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentCraftgateOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call.
   * @throws {DeveloperError} `leyyo.payment.craftgate.missing-credentials`.
   */
  protected open(): Promise<PaymentCraftgateNative> {
    const { apiKey, secretKey, baseUrl, callTimeoutMs } = this.resolved();
    if (apiKey === '' || secretKey === '') {
      throw new DeveloperError(
        'leyyo.payment.craftgate.missing-credentials',
        'A Craftgate connection needs the API key and the secret key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Craftgate signs every request with the API key, the secret key and a random key.',
          fix: 'Give PAYMENT_CRAFTGATE_API_KEY and PAYMENT_CRAFTGATE_SECRET_KEY from the panel (sandbox: sandbox-panel.craftgate.io).',
        },
      );
    }
    const base = (baseUrl ?? PAYMENT_CRAFTGATE_BASE_URL).replace(/\/+$/, '');
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve({
      baseUrl: base,
      client: new HttpClient({
        ...this.insecureOption(),
        name: 'craftgate',
        baseUrl: base,
        // A third party: no correlation id, no baggage; the signature goes in its own headers.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        // 0 leaves the time to the client's provider.
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    });
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  /**
   * A non-3-D Secure payment with a stored card: `paymentMethod` is `<cardUserKey>:<cardToken>`
   * of Craftgate's card storage, never a card number.
   */
  protected override async createPayment(
    native: PaymentCraftgateNative,
    wire: WireCreate,
    signal: AbortSignal,
  ): Promise<Payment> {
    if (wire.metadata !== undefined) {
      this.refuse('create', 'metadata');
    }
    const [cardUserKey, cardToken] = this._storedCardOf(wire.paymentMethod);
    const body = {
      ...this._orderOf(wire, 'create'),
      walletPrice: 0,
      installment: 1,
      card: { cardUserKey, cardToken },
    };
    const payment = await this._call<CraftgatePayment>(
      native,
      'POST',
      'payment/v1/card-payments',
      signal,
      body,
      wire.idempotencyKey,
    );
    return this._paymentOf(payment, 'create');
  }

  /** The checkout form (`checkout-payments/init`): its token and page. */
  protected override async createCheckout(
    native: PaymentCraftgateNative,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    if (wire.metadata !== undefined) {
      this.refuse('checkout', 'metadata');
    }
    if (wire.locale !== undefined) {
      this.refuse('checkout', 'locale');
    }
    if (wire.expiresAt !== undefined) {
      this.refuse('checkout', 'expires-at');
    }
    const body = {
      ...this._orderOf(wire, 'checkout'),
      callbackUrl: wire.returnUrl,
      ...(wire.cancelUrl === undefined ? {} : { returnBackUrl: wire.cancelUrl }),
    };
    const checkout = await this._call<CraftgateCheckout>(
      native,
      'POST',
      'payment/v1/checkout-payments/init',
      signal,
      body,
      wire.idempotencyKey,
    );
    const { token, pageUrl, tokenExpireDate } = checkout;
    if (typeof token !== 'string' || typeof pageUrl !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    const expiresAt = tokenExpireDate === undefined ? undefined : new Date(tokenExpireDate);
    return {
      id: token,
      url: pageUrl,
      ...(expiresAt === undefined || Number.isNaN(expiresAt.getTime()) ? {} : { expiresAt }),
    };
  }

  /** A payment by its number, or the payment of a checkout by its token. */
  protected override async readPayment(
    native: PaymentCraftgateNative,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    const path = NUMERIC.test(paymentId)
      ? `payment/v1/card-payments/${paymentId}`
      : `payment/v1/checkout-payments/${encodeURIComponent(paymentId)}`;
    return this._paymentOf(await this._call<CraftgatePayment>(native, 'GET', path, signal), 'get');
  }

  /** The post-auth of a pre-authorized payment; a part of it with `paidPrice`. */
  protected override async capturePayment(
    native: PaymentCraftgateNative,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    if (wire.splits !== undefined) {
      // The post-auth takes a price only, nothing of the sellers.
      this.refuse('capture', 'splits');
    }
    const id = this._numberOf(wire.paymentId, 'capture');
    const body =
      wire.amount === undefined
        ? {}
        : { paidPrice: this._priceOf(wire.amount.decimal, wire.amount.currency, 'capture') };
    const payment = await this._call<CraftgatePayment>(
      native,
      'POST',
      `payment/v1/card-payments/${id}/post-auth`,
      signal,
      body,
      wire.idempotencyKey,
    );
    return this._paymentOf(payment, 'capture');
  }

  /**
   * The refund API on the whole payment: Craftgate cancels one that is not settled yet
   * (`refundType: CANCEL`, `canceled`) and refunds one that is (`REFUND`, `refunded`).
   */
  protected override async cancelPayment(
    native: PaymentCraftgateNative,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const id = this._numberOf(wire.paymentId, 'cancel');
    const refund = await this._call<CraftgateRefund>(
      native,
      'POST',
      'payment/v1/refunds',
      signal,
      { paymentId: Number(id) },
      wire.idempotencyKey,
    );
    const amount = this._moneyOf(refund.refundPrice, refund.currency);
    if (refund.status === 'FAILURE' || amount === undefined) {
      throw new PaymentRejectedError({ connection: this.name, driver: this.tech, op: 'cancel' });
    }
    const status: PaymentStatus =
      refund.status === 'WAITING'
        ? 'pending'
        : refund.refundType === 'CANCEL'
          ? 'canceled'
          : 'refunded';
    return {
      id,
      status,
      providerStatus: `${refund.status ?? ''}/${refund.refundType ?? ''}`,
      amount,
    };
  }

  /**
   * A refund of the whole payment (`refunds`), or of a part of a payment of one transaction
   * (`refund-transactions`, `refundPrice`); a part of a payment of several transactions is
   * refused by the provider's shape (`PaymentRejectedError`), unless the split names the seller
   * whose transaction it is.
   * @throws {PaymentInvalidError} `splits` for several sellers, a fee, or a seller without a
   * transaction.
   */
  protected override async refundPayment(
    native: PaymentCraftgateNative,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const id = this._numberOf(wire.paymentId, 'refund');
    const member = this._refundMemberOf(wire.splits);
    const conversation = wire.reference === undefined ? {} : { conversationId: wire.reference };
    let refund: CraftgateRefund;
    if (wire.amount === undefined) {
      refund = await this._call<CraftgateRefund>(
        native,
        'POST',
        'payment/v1/refunds',
        signal,
        { paymentId: Number(id), ...conversation },
        wire.idempotencyKey,
      );
    } else {
      const refundPrice = this._priceOf(wire.amount.decimal, wire.amount.currency, 'refund');
      const payment = await this._paymentFirst(native, id, 'refund', signal);
      const all = payment.paymentTransactions ?? [];
      const transactions =
        member === undefined ? all : all.filter((t) => t.subMerchantMemberId === member);
      const [transaction] = transactions;
      if (member !== undefined && transaction === undefined) {
        this.refuse('refund', 'splits');
      }
      if (transactions.length !== 1 || transaction?.id === undefined) {
        throw new PaymentRejectedError({
          connection: this.name,
          driver: this.tech,
          op: 'refund',
          reason: 'several-transactions',
        });
      }
      refund = await this._call<CraftgateRefund>(
        native,
        'POST',
        'payment/v1/refund-transactions',
        signal,
        { paymentTransactionId: transaction.id, refundPrice, ...conversation },
        wire.idempotencyKey,
      );
    }
    const amount =
      this._moneyOf(refund.refundPrice, refund.currency ?? wire.amount?.currency) ?? undefined;
    if (refund.id === undefined || refund.status === undefined || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id: String(refund.id),
      paymentId: id,
      status: REFUND_STATUSES[refund.status] ?? 'pending',
      providerStatus: refund.status,
      amount,
    };
  }

  /**
   * Approves the transaction of a seller (`settlement/v1/payment-transactions/approve`), so its
   * next settlement pays it. One approved before, or whose payout started, is not sent again.
   * @throws {PaymentInvalidError} `seller` for one the payment has no transaction of;
   * {PaymentRejectedError} with Craftgate's code when it answers a failure.
   */
  protected override releasePaymentSplit(
    native: PaymentCraftgateNative,
    wire: WireSplitRelease,
    signal: AbortSignal,
  ): Promise<void> {
    return this._approveTransaction(native, wire, signal, 'release-split');
  }

  /**
   * Takes the approval of a seller's transaction back
   * (`settlement/v1/payment-transactions/disapprove`). One that waits for its approval is not sent;
   * one whose payout started is, and Craftgate answers whether it can.
   * @throws {PaymentInvalidError} `seller` for one the payment has no transaction of;
   * {PaymentRejectedError} with Craftgate's code when it answers a failure.
   */
  protected override holdPaymentSplit(
    native: PaymentCraftgateNative,
    wire: WireSplitRelease,
    signal: AbortSignal,
  ): Promise<void> {
    return this._approveTransaction(native, wire, signal, 'hold-split');
  }

  /** The payment a change of its transactions reads first. */
  private _paymentFirst(
    native: PaymentCraftgateNative,
    id: string,
    op: 'refund' | 'release-split' | 'hold-split',
    signal: AbortSignal,
  ): Promise<CraftgatePayment> {
    return this.readFirst(op, () =>
      this._call<CraftgatePayment>(native, 'GET', `payment/v1/card-payments/${id}`, signal),
    );
  }

  /** Approves a seller's transaction, or takes its approval back; one that is so already is not sent. */
  private async _approveTransaction(
    native: PaymentCraftgateNative,
    wire: WireSplitRelease,
    signal: AbortSignal,
    op: 'release-split' | 'hold-split',
  ): Promise<void> {
    const id = this._numberOf(wire.paymentId, op);
    const member = MEMBER.test(wire.seller) ? Number(wire.seller) : this.refuse(op, 'seller');
    const payment = await this._paymentFirst(native, id, op, signal);
    const transaction = payment.paymentTransactions?.find((t) => t.subMerchantMemberId === member);
    if (transaction?.id === undefined) {
      this.refuse(op, 'seller');
    }
    const isRelease = op === 'release-split';
    if (RELEASED.has(transaction.transactionStatus ?? '') === isRelease) {
      return;
    }
    const { items } = await this._call<CraftgateApprovals>(
      native,
      'POST',
      `settlement/v1/payment-transactions/${isRelease ? 'approve' : 'disapprove'}`,
      signal,
      { paymentTransactionIds: [transaction.id] },
      wire.idempotencyKey,
    );
    const approval = items?.[0];
    if (approval?.approvalStatus !== 'SUCCESS') {
      throw new PaymentRejectedError({
        connection: this.name,
        driver: this.tech,
        op,
        ...(approval?.failedReasonCode === undefined ? {} : { reason: approval.failedReasonCode }),
      });
    }
  }

  /**
   * The member whose transaction a refund with splits is of: one, since Craftgate answers a refund
   * per transaction, and without a fee, since it divides the refund by its own rule.
   */
  private _refundMemberOf(splits: readonly WireSplit[] | undefined): number | undefined {
    if (splits === undefined) {
      return undefined;
    }
    const [split] = splits;
    if (
      split === undefined ||
      splits.length > 1 ||
      split.fee !== undefined ||
      !MEMBER.test(split.seller)
    ) {
      this.refuse('refund', 'splits');
    }
    return Number(split.seller);
  }

  /**
   * Verifies `x-cg-signature-v1`: the base64 HMAC-SHA256, keyed with the webhook key, of
   * `eventType`, `eventTimestamp`, `status` and `payloadId` of the body, as Craftgate's SDK
   * computes it. Only these fields are signed, so only they are read; the time is that of the
   * event, not of the delivery, so no tolerance is applied (Craftgate retries a failed one).
   * @throws {DeveloperError} `leyyo.payment.craftgate.missing-webhook-key`.
   */
  protected override verifyNotification(
    _native: PaymentCraftgateNative,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const { webhookKey } = this.resolved();
    if (webhookKey === undefined || webhookKey === '') {
      throw new DeveloperError(
        'leyyo.payment.craftgate.missing-webhook-key',
        'Verifying a Craftgate webhook needs the merchant webhook key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Craftgate signs every webhook with the merchant webhook key of the panel; without it nothing can be verified.',
          fix: 'Give PAYMENT_CRAFTGATE_WEBHOOK_KEY from the panel of the merchant.',
        },
      );
    }
    const signature = wire.headers['x-cg-signature-v1'] ?? this.unverified('no-signature');
    let hook: CraftgateWebhook;
    try {
      hook = JSON.parse(wire.text) as CraftgateWebhook;
    } catch {
      this.unverified('malformed-body');
    }
    const { eventType, eventTimestamp, status, payloadId } = hook;
    if (
      typeof eventType !== 'string' ||
      eventTimestamp === undefined ||
      typeof status !== 'string' ||
      payloadId === undefined
    ) {
      this.unverified('missing-field');
    }
    const expected = webhookHmac.hmac(
      'sha256',
      webhookKey,
      `${eventType}${String(eventTimestamp)}${status}${String(payloadId)}`,
      'base64',
    );
    if (!webhookHmac.isEqual(expected, signature)) {
      this.unverified('signature');
    }
    return Promise.resolve([this._eventOf(eventType, eventTimestamp, status, String(payloadId))]);
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { errors } = (e.sensitive['body'] ?? {}) as CraftgateErrorBody;
    return errors?.errorGroup ?? errors?.errorCode;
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
    const { errors } = (e.sensitive['body'] ?? {}) as CraftgateErrorBody;
    const code = Number(errors?.errorCode);
    // A payment error has a group and a code above 10000: the bank or the fraud check declined.
    if (errors?.errorGroup !== undefined || (Number.isInteger(code) && code > PAYMENT_ERROR_CODE)) {
      return PaymentDeclinedError;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /**
   * A signed request; answers the `data` of Craftgate's envelope.
   * @throws {PaymentProviderError} for an answer without `data`.
   */
  private async _call<T>(
    native: PaymentCraftgateNative,
    method: 'GET' | 'POST',
    path: string,
    signal: AbortSignal,
    body?: object,
    idempotencyKey?: string,
  ): Promise<T> {
    const { apiKey, secretKey } = this.resolved();
    const text = body === undefined ? undefined : JSON.stringify(body);
    const randomKey = this._randomKey();
    const signature = createHash('sha256')
      .update(
        `${native.baseUrl}/${decodeURIComponent(path)}${apiKey}${secretKey}${randomKey}${text ?? ''}`,
      )
      .digest('base64');
    const { body: answer } = await native.client.request<{ readonly data?: T } | undefined>(
      method,
      path,
      {
        headers: {
          'x-api-key': apiKey,
          'x-rnd-key': randomKey,
          'x-auth-version': '1',
          'x-signature': signature,
          ...(text === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(idempotencyKey === undefined ? {} : { 'x-idempotency-key': idempotencyKey }),
        },
        ...(text === undefined ? {} : { body: text }),
        signal,
        retry: false,
      },
    );
    const data = typeof answer === 'object' ? answer.data : undefined;
    if (data === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: path });
    }
    return data;
  }

  /** A random key of 16 letters and digits, new for every request. */
  private _randomKey(): string {
    return [...randomBytes(16)].map((b) => ALPHABET[b % ALPHABET.length]).join('');
  }

  /**
   * What a payment and a checkout share: the prices, the currency, the phase, the items.
   * @throws {PaymentInvalidError} `currency` for one Craftgate does not take.
   */
  private _orderOf(wire: WireOrder, op: 'create' | 'checkout'): Record<string, unknown> {
    const price = this._priceOf(wire.amount.decimal, wire.amount.currency, op);
    return {
      price,
      paidPrice: price,
      currency: wire.amount.currency,
      paymentGroup: 'PRODUCT',
      paymentPhase: wire.capture === 'manual' ? 'PRE_AUTH' : 'AUTH',
      conversationId: wire.reference,
      ...(wire.customer?.ip === undefined ? {} : { clientIp: wire.customer.ip }),
      items: this._itemsOf(wire, op),
    };
  }

  /**
   * The items: a price and no quantity, so a line is its total. Of a payment with `splits`, one
   * item per seller with what the seller gets as `subMerchantMemberPrice`.
   * @throws {PaymentInvalidError} `items` given beside `splits` (an item belongs to one seller),
   * `splits` for a seller that is no member number.
   */
  private _itemsOf(
    wire: WireOrder,
    op: 'create' | 'checkout',
  ): readonly Readonly<Record<string, unknown>>[] {
    const { splits } = wire;
    if (splits === undefined) {
      return wire.items.map((i) => ({
        name: i.name,
        price: Number(i.total.decimal),
        ...(i.id === undefined ? {} : { externalId: i.id }),
      }));
    }
    if (wire.hasItems) {
      this.refuse(op, 'items');
    }
    if (splits.some((s) => !MEMBER.test(s.seller))) {
      this.refuse(op, 'splits');
    }
    const name = wire.items[0]?.name ?? wire.reference;
    return splits.map((s) => ({
      name,
      price: Number(s.total.decimal),
      ...(s.reference === undefined ? {} : { externalId: s.reference }),
      subMerchantMemberId: Number(s.seller),
      subMerchantMemberPrice: Number(s.amount.decimal),
    }));
  }

  /**
   * A price as Craftgate's JSON number, from the decimal text (never computed in floating point).
   * @throws {PaymentInvalidError} `currency` for one Craftgate does not take.
   */
  private _priceOf(
    decimal: string,
    currency: string,
    op: 'create' | 'checkout' | 'capture' | 'refund',
  ): number {
    if (!CURRENCIES.has(currency)) {
      this.refuse(op, 'currency');
    }
    return Number(decimal);
  }

  /**
   * The parts of a stored card, `<cardUserKey>:<cardToken>`.
   * @throws {PaymentInvalidError} `payment-method` without one, or in another form.
   */
  private _storedCardOf(method: string | undefined): [string, string] {
    const at = method?.indexOf(':') ?? -1;
    if (method === undefined || at <= 0 || at === method.length - 1) {
      this.refuse('create', 'payment-method');
    }
    return [method.slice(0, at), method.slice(at + 1)];
  }

  /**
   * A payment id that is Craftgate's number.
   * @throws {PaymentInvalidError} `payment-id` otherwise.
   */
  private _numberOf(
    id: string,
    op: 'capture' | 'cancel' | 'refund' | 'release-split' | 'hold-split',
  ): string {
    if (!NUMERIC.test(id)) {
      this.refuse(op, 'payment-id');
    }
    return id;
  }

  /** A price of Craftgate (a JSON number) in minor units; `undefined` when it cannot be read. */
  private _moneyOf(price: unknown, currency: unknown): PaymentAmount | undefined {
    if (typeof price !== 'number' || typeof currency !== 'string') {
      return undefined;
    }
    const value = paymentCurrencyTool.toMinor(String(price), currency);
    return value === undefined ? undefined : { value, currency };
  }

  /**
   * A payment, mapped: `SUCCESS` of a `PRE_AUTH` is `authorized`, of an `AUTH` or `POST_AUTH`
   * `succeeded`; the 3-D Secure steps wait for the customer.
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(payment: CraftgatePayment, op: string): Payment {
    const { id, paymentStatus, paymentPhase } = payment;
    const amount = this._moneyOf(payment.price, payment.currency);
    if (id === undefined || typeof paymentStatus !== 'string' || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op });
    }
    const status = this._statusOf(paymentStatus, paymentPhase);
    const paid = this._moneyOf(payment.paidPrice, payment.currency);
    const failure = payment.paymentError?.errorGroup ?? payment.paymentError?.errorCode;
    const reference = payment.conversationId;
    return {
      id: String(id),
      status,
      providerStatus: `${paymentStatus}/${paymentPhase ?? ''}`,
      amount,
      ...(status === 'succeeded' && paid !== undefined ? { capturedAmount: paid } : {}),
      ...(typeof reference === 'string' && reference !== '' ? { reference } : {}),
      ...(status === 'failed' && failure !== undefined ? { failure } : {}),
    };
  }

  /** The status of a payment by its status and phase. */
  private _statusOf(status: string, phase: string | undefined): PaymentStatus {
    switch (status) {
      case 'SUCCESS':
        return phase === 'PRE_AUTH' ? 'authorized' : 'succeeded';
      case 'FAILURE':
        return 'failed';
      case 'INIT_THREEDS':
      case 'CALLBACK_THREEDS':
        return 'requires-action';
      default:
        return 'pending';
    }
  }

  /** A webhook as a payment event: what its signed fields tell. */
  private _eventOf(
    type: string,
    timestamp: number | string,
    status: string,
    payloadId: string,
  ): PaymentEvent {
    const at = Number(timestamp);
    // An epoch in seconds or in milliseconds.
    const occurredAt = Number.isFinite(at) ? new Date(at < 1e12 ? at * 1000 : at) : undefined;
    return {
      id: `${type}:${payloadId}:${String(timestamp)}`,
      type,
      ...(type === 'CHECKOUTFORM_AUTH' ? { checkoutId: payloadId } : {}),
      ...(PAYMENT_EVENTS.has(type) ? { paymentId: payloadId } : {}),
      ...(REFUND_EVENTS.has(type) ? { refundId: payloadId } : {}),
      ...(AUTH_EVENTS.has(type) && status === 'FAILURE' ? { status: 'failed' as const } : {}),
      ...(occurredAt === undefined ? {} : { occurredAt }),
    };
  }
}
