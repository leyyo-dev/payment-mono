import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentDeclinedError,
  PaymentNotFoundError,
  PaymentOutcomeUnknownError,
  PaymentProviderError,
  PaymentRejectedError,
  PaymentSetup,
  PaymentTimeoutError,
  paymentCurrencyTool,
  type Payment,
  type PaymentAmount,
  type PaymentCheckout,
  type PaymentCustomer,
  type PaymentErrorClass,
  type PaymentEvent,
  type PaymentFeature,
  type PaymentHook,
  type PaymentRefund,
  type PaymentSettings,
  type PaymentStatus,
  type WireCancel,
  type WireCheckout,
  type WireNotification,
  type WireRefund,
  type WireSplit,
  type WireSplitRelease,
  type PaymentOperation,
  type PaymentTransport,
} from '@leyyo/payment';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  PAYMENT_IYZICO_BASE_URL,
  PaymentIyzicoConfig,
  type PaymentIyzicoOptions,
} from './config/iyzico.config.ts';
import { paymentIyzicoSigner } from './iyzico-signer.ts';

/** The setup of `PaymentIyzico`: `.configure(...)`, `.attach()`. */
export class PaymentIyzicoSetup extends PaymentSetup<PaymentIyzico, PaymentIyzicoOptions> {}

/** The client of a connection: an `HttpClient` that signs every request with `IYZWSv2`. */
export interface PaymentIyzicoNative {
  /** The client of the API. */
  readonly client: HttpClient;
}

/** What every answer of iyzico has: `success` or `failure`, and the error of a failure. */
interface IyzicoAnswer {
  readonly status?: string;
  readonly errorCode?: string;
  readonly errorGroup?: string;
  readonly signature?: string;
}

/** A payment of iyzico (`payment/detail`, the result of a checkout form). */
interface IyzicoPayment extends IyzicoAnswer {
  readonly paymentId?: string | number;
  readonly paymentStatus?: string;
  readonly fraudStatus?: number;
  readonly price?: number;
  readonly paidPrice?: number;
  readonly currency?: string;
  readonly basketId?: string | null;
  readonly conversationId?: string | null;
  readonly token?: string;
  readonly itemTransactions?: readonly IyzicoItemTransaction[];
}

/** An item of a payment: its transaction, refunded by its id, and what was paid for it. */
interface IyzicoItemTransaction {
  readonly paymentTransactionId?: string | number;
  readonly paidPrice?: number;
  /** The id of the basket item: the seller's key in a payment with `splits`. */
  readonly itemId?: string;
  /** `1` waits for the platform's approval, `2` was approved. */
  readonly transactionStatus?: number;
}

/** The answer of `checkoutform/initialize`. */
interface IyzicoCheckout extends IyzicoAnswer {
  readonly token?: string;
  readonly paymentPageUrl?: string;
  readonly tokenExpireTime?: number;
  readonly conversationId?: string | null;
}

/** The answer of a cancel or a refund. */
interface IyzicoMoney extends IyzicoAnswer {
  readonly paymentId?: string | number;
  readonly price?: number;
  readonly currency?: string;
  readonly conversationId?: string | null;
}

/** A webhook of iyzico, direct (`paymentId`) or of a hosted page (`token`). */
interface IyzicoWebhook {
  readonly iyziEventType?: string;
  readonly iyziEventTime?: number | string;
  readonly iyziReferenceCode?: string;
  readonly iyziPaymentId?: number | string;
  readonly paymentId?: number | string;
  readonly token?: string;
  readonly paymentConversationId?: string;
  readonly status?: string;
}

/** The currencies of iyzico's checkout form. */
const CURRENCIES = new Set(['TRY', 'USD', 'EUR', 'GBP', 'NOK', 'CHF']);

/** `transactionStatus` of an item the platform approved. */
const APPROVED = 2;

/** iyzico's payment ids are numbers; anything else is the token of a checkout form. */
const NUMERIC = /^\d+$/;

/** The error codes of authentication (invalid signature, API key not found, ...). */
const AUTH_CODES = new Set(['1000', '1001', '1002', '1003', '1004']);

/** The error codes of a payment that is not the merchant's (not found). */
const NOT_FOUND_CODES = new Set(['5086', '5087']);

/** iyzico's system errors. */
const SYSTEM_CODES = new Set(['1', '2']);

/** Bank error codes start at 10000: declines. */
const BANK_ERROR_CODE = 10_000;

/** The errors after which an item sent to iyzico may have been refunded. */
const UNKNOWN_OUTCOMES: readonly PaymentErrorClass[] = [
  PaymentOutcomeUnknownError,
  PaymentProviderError,
  PaymentTimeoutError,
];

/** How far a refund item by item came. */
interface RefundProgress {
  readonly refunded: string[];
  /** What was refunded, in minor units of `currency`. */
  total: number;
  readonly currency: string;
  /** The item sent and not answered yet. */
  sent: string | undefined;
}

/**
 * iyzico over its REST API through `HttpClient` of `@leyyo/http`, without the SDK: every request
 * signed in `Authorization: IYZWSv2 ...` with `x-iyzi-rnd` by the client's request signer, every
 * answer's `signature` checked with the secret key. `checkout` opens the Checkout Form, `get`
 * reads a payment by its id or the result of a form by its token, `cancel` and `refund` (by the
 * payment's id, iyzico's refund v2) change it, `verify` checks `X-IYZ-SIGNATURE-V3`. Opening
 * makes no call.
 */
export class PaymentIyzico extends PaymentBase<PaymentIyzicoNative, PaymentIyzicoOptions> {
  readonly features: readonly PaymentFeature[] = [
    'checkout',
    'get',
    'cancel',
    'refund',
    'partial-refund',
    'verify',
    'splits',
    'release-split',
    'hold-split',
  ];
  /** The refunds item by item that run, by the signal of their operation. */
  private readonly _refunds = new WeakMap<AbortSignal, RefundProgress>();

  /** iyzico takes no idempotency key: a call again is a new one. */
  override readonly idempotentOperations: readonly PaymentOperation[] = [];

  /** iyzico has no keys: a repeat is a new call. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<PaymentOperation, number>>> = {
    create: 0,
    refund: 0,
  };

  /** The setup of an iyzico connection; `main` without a name. */
  static create(name?: string): PaymentIyzicoSetup {
    return new PaymentIyzicoSetup(
      name,
      (settings, n, _library, hooks) => new PaymentIyzico(n, settings, hooks),
      PaymentIyzicoConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentIyzicoOptions, PaymentIyzicoOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('iyzico', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentIyzicoOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client and its signer; makes no call.
   * @throws {DeveloperError} `leyyo.payment.iyzico.missing-credentials`.
   */
  protected open(): Promise<PaymentIyzicoNative> {
    const { apiKey, secretKey, baseUrl, callTimeoutMs } = this.resolved();
    if (apiKey === '' || secretKey === '') {
      throw new DeveloperError(
        'leyyo.payment.iyzico.missing-credentials',
        'An iyzico connection needs the API key and the secret key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'iyzico signs every request (IYZWSv2) with the API key and the secret key.',
          fix: 'Give PAYMENT_IYZICO_API_KEY and PAYMENT_IYZICO_SECRET_KEY from the merchant panel (Settings, Merchant Settings; sandbox: sandbox-merchant.iyzipay.com).',
        },
      );
    }
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve({
      client: new HttpClient({
        ...this.insecureOption(),
        name: 'iyzico',
        baseUrl: (baseUrl ?? PAYMENT_IYZICO_BASE_URL).replace(/\/+$/, ''),
        // A third party: no correlation id, no baggage; only its own signature.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        signer: paymentIyzicoSigner.signer(() => ({ apiKey, secretKey })),
        // 0 leaves the time to the client's provider.
        ...(timeoutMs === 0 ? {} : { timeoutMs }),
      }),
    });
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  /** The Checkout Form (`checkoutform/initialize/auth/ecom`): its token and its page. */
  protected override async createCheckout(
    native: PaymentIyzicoNative,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    if (wire.metadata !== undefined) {
      this.refuse('checkout', 'metadata');
    }
    if (wire.cancelUrl !== undefined) {
      this.refuse('checkout', 'cancel-url');
    }
    if (wire.expiresAt !== undefined) {
      this.refuse('checkout', 'expires-at');
    }
    if (!CURRENCIES.has(wire.amount.currency)) {
      this.refuse('checkout', 'currency');
    }
    if (wire.splits !== undefined && wire.hasItems) {
      // A basket item belongs to one seller; the driver makes one of each share.
      this.refuse('checkout', 'items');
    }
    const locale = this._localeOf(wire.locale);
    const { buyer, address } = this._buyerOf(wire.customer);
    const { itemCategory, itemType } = this.resolved();
    const type = itemType ?? 'VIRTUAL';
    const price = this._priceOf(wire.amount.decimal);
    const body = {
      ...(locale === undefined ? {} : { locale }),
      conversationId: wire.reference,
      price,
      paidPrice: price,
      currency: wire.amount.currency,
      basketId: wire.reference,
      paymentGroup: 'PRODUCT',
      callbackUrl: wire.returnUrl,
      buyer,
      billingAddress: address,
      ...(type === 'PHYSICAL' ? { shippingAddress: address } : {}),
      basketItems: this._basketOf(wire).map((i) => ({
        ...i,
        category1: itemCategory ?? 'General',
        itemType: type,
      })),
    };
    const answer = await this._call<IyzicoCheckout>(
      native,
      'payment/iyzipos/checkoutform/initialize/auth/ecom',
      body,
      signal,
      'checkout',
    );
    const { token, paymentPageUrl, tokenExpireTime } = answer;
    if (typeof token !== 'string' || typeof paymentPageUrl !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'checkout' });
    }
    this._checkSignature(answer, [answer.conversationId, token], 'checkout');
    return {
      id: token,
      url: paymentPageUrl,
      ...(typeof tokenExpireTime === 'number'
        ? { expiresAt: new Date(Date.now() + tokenExpireTime * 1000) }
        : {}),
    };
  }

  /**
   * The basket: a line of iyzico has a price and no quantity, so its total. Of a payment with
   * `splits`, one item per seller under the seller's key, which `itemTransactions` answers as
   * `itemId`, with what the seller gets as `subMerchantPrice`.
   */
  private _basketOf(wire: WireCheckout): readonly Readonly<Record<string, unknown>>[] {
    const name = wire.items[0]?.name ?? wire.reference;
    return wire.splits === undefined
      ? wire.items.map((i, index) => ({
          id: i.id ?? String(index + 1),
          name: i.name,
          price: this._priceOf(i.total.decimal),
        }))
      : wire.splits.map((s: WireSplit) => ({
          id: s.seller,
          name,
          price: this._priceOf(s.total.decimal),
          subMerchantKey: s.seller,
          subMerchantPrice: this._priceOf(s.amount.decimal),
        }));
  }

  /** A payment by its id (`payment/detail`), or the result of a checkout form by its token. */
  protected override async readPayment(
    native: PaymentIyzicoNative,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    if (NUMERIC.test(paymentId)) {
      const payment = await this._detailOf(native, paymentId, signal);
      return this._paymentOf(payment, paymentId);
    }
    const payment = await this._call<IyzicoPayment>(
      native,
      'payment/iyzipos/checkoutform/auth/ecom/detail',
      { token: paymentId },
      signal,
      'get',
    );
    this._checkSignature(
      payment,
      [
        payment.paymentStatus,
        payment.paymentId,
        payment.currency,
        payment.basketId,
        payment.conversationId,
        payment.paidPrice,
        payment.price,
        payment.token,
      ],
      'get',
    );
    return this._paymentOf(payment, paymentId);
  }

  /** A cancel (`payment/cancel`) of the whole payment, on the day it was made. */
  protected override async cancelPayment(
    native: PaymentIyzicoNative,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const id = this._numberOf(wire.paymentId, 'cancel');
    const answer = await this._call<IyzicoMoney>(
      native,
      'payment/cancel',
      { conversationId: wire.idempotencyKey, paymentId: id },
      signal,
      'cancel',
    );
    const amount = this._moneyOf(answer.price, answer.currency);
    if (amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'cancel' });
    }
    return { id, status: 'canceled', providerStatus: answer.status ?? 'success', amount };
  }

  /**
   * A refund by the payment's id (`v2/payment/refund`), all of it or a part. iyzico refunds per
   * basket item: v2 picks the item, which it does not recommend for a basket of several, so a
   * payment of several items is refunded item by item (`payment/refund` by `paymentTransactionId`,
   * see `_refundItems`). Without an amount, the payment's `paidPrice` is refunded, read first.
   */
  protected override async refundPayment(
    native: PaymentIyzicoNative,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const id = this._numberOf(wire.paymentId, 'refund');
    const payment = await this.readFirst('refund', () => this._detailOf(native, id, signal));
    if (wire.splits !== undefined || (payment.itemTransactions?.length ?? 0) > 1) {
      return this._refundItems(native, wire, id, payment, signal);
    }
    let price: string;
    let currency: string;
    if (wire.amount === undefined) {
      if (typeof payment.paidPrice !== 'number' || typeof payment.currency !== 'string') {
        throw this.notSent(
          new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' }),
          'refund',
        );
      }
      price = String(payment.paidPrice);
      currency = payment.currency;
    } else {
      price = this._priceOf(wire.amount.decimal);
      currency = wire.amount.currency;
    }
    const answer = await this._call<IyzicoMoney>(
      native,
      'v2/payment/refund',
      { conversationId: wire.reference ?? wire.idempotencyKey, paymentId: id, price, currency },
      signal,
      'refund',
    );
    // iyzico's docs (response signature validation) sign the payment, the price, the currency and
    // the conversation; its SDK's sample (`IyziPayRefundV2Samples.js`) only the payment and the
    // conversation. Either is an HMAC of the secret key, so either is accepted.
    this._checkSignature(
      answer,
      [answer.paymentId, answer.price, answer.currency, answer.conversationId],
      'refund',
      [answer.paymentId, answer.conversationId],
    );
    const amount = this._moneyOf(answer.price, answer.currency ?? currency);
    if (amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    // iyzico answers a refund with no id of its own: the call's key stands for it.
    return {
      id: wire.reference ?? wire.idempotencyKey,
      paymentId: id,
      status: 'succeeded',
      providerStatus: answer.status ?? 'success',
      amount,
    };
  }

  /**
   * A refund of a payment of several items: the amount (all of what was paid without one) is spread
   * over the items in their order, each taking up to its `paidPrice` (with `splits`, over the items
   * of the sellers they name), and each share is a refund v1
   * of its `paymentTransactionId`. The plan is made before any call, so an amount above what the
   * items were paid is `PaymentRejectedError` (`reason: 'above-items'`) with nothing sent. iyzico
   * refunds each item on its own: when a call fails after others went through, the error is
   * `PaymentProviderError` (`reason: 'partly-refunded'`) with the refunded transactions and amount,
   * so the caller refunds the rest instead of repeating the whole; an item that may or may not
   * have been refunded is in `unknownTransactions`.
   * @throws {PaymentProviderError} for a payment whose items or currency cannot be read.
   */
  private async _refundItems(
    native: PaymentIyzicoNative,
    wire: WireRefund,
    id: string,
    payment: IyzicoPayment,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const currency = payment.currency;
    const paid = this._moneyOf(payment.paidPrice, currency);
    if (typeof currency !== 'string' || paid === undefined) {
      throw this.notSent(
        new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' }),
        'refund',
      );
    }
    let left = wire.amount?.value ?? paid.value;
    const plan: { readonly transaction: string; readonly value: number }[] = [];
    const items = payment.itemTransactions ?? [];
    const { splits } = wire;
    if (
      splits?.some((s) => s.fee !== undefined || !items.some((i) => i.itemId === s.seller)) === true
    ) {
      // iyzico refunds a seller's item and divides it by its own rule: no fee of the platform's.
      this.refuse('refund', 'splits');
    }
    for (const item of items) {
      const share = this._moneyOf(item.paidPrice, currency);
      if (item.paymentTransactionId === undefined || share === undefined) {
        throw this.notSent(
          new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' }),
          'refund',
        );
      }
      const asked =
        splits === undefined
          ? left
          : (splits.find((s) => s.seller === item.itemId)?.amount.value ?? 0);
      const value = Math.min(asked, share.value);
      if (value > 0) {
        plan.push({ transaction: String(item.paymentTransactionId), value });
        left -= value;
      }
    }
    if (left > 0) {
      throw new PaymentRejectedError({
        connection: this.name,
        driver: this.tech,
        op: 'refund',
        reason: 'above-items',
      });
    }
    const conversationId = wire.reference ?? wire.idempotencyKey;
    const progress: RefundProgress = { refunded: [], total: 0, currency, sent: undefined };
    this._refunds.set(signal, progress);
    for (const { transaction, value } of plan) {
      if (signal.aborted) {
        throw this.expiredErrorOf({ op: 'refund', signal });
      }
      const price = this._priceOf(paymentCurrencyTool.toDecimal(value, currency));
      progress.sent = transaction;
      try {
        const answer = await this._call<IyzicoMoney>(
          native,
          'payment/refund',
          { conversationId, paymentTransactionId: transaction, price, currency },
          signal,
          'refund',
        );
        // iyzico said it is refunded: it counts before anything else of the answer is checked.
        progress.sent = undefined;
        progress.refunded.push(transaction);
        progress.total += this._moneyOf(answer.price, answer.currency ?? currency)?.value ?? value;
        // iyzico's docs sign a refund the same way as one of v2.
        this._checkSignature(
          answer,
          [answer.paymentId, answer.price, answer.currency, answer.conversationId],
          'refund',
        );
      } catch (e) {
        throw this._partlyRefunded(progress, e);
      }
    }
    return {
      id: conversationId,
      paymentId: id,
      status: 'succeeded',
      providerStatus: 'success',
      amount: { value: progress.total, currency },
    };
  }

  /** A refund item by item that ran out of time tells what was refunded until then. */
  protected override expiredErrorOf(call: {
    readonly op: string;
    readonly signal: AbortSignal;
  }): BaseError {
    const expired = super.expiredErrorOf(call);
    const progress = this._refunds.get(call.signal);
    return progress === undefined ? expired : this._partlyRefunded(progress, expired);
  }

  /**
   * The error of a refund item by item that `cause` ended: `partly-refunded` with what was
   * refunded, and the item whose outcome is not known in `unknownTransactions`; `cause` itself when
   * nothing was refunded.
   */
  private _partlyRefunded(progress: RefundProgress, cause: unknown): BaseError {
    const mapped = this.mapError(cause, 'refund');
    const { refunded, total, currency, sent } = progress;
    if (refunded.length === 0) {
      return mapped;
    }
    const isUnknown = sent !== undefined && UNKNOWN_OUTCOMES.some((cls) => mapped instanceof cls);
    return this.halfDone(mapped, 'refund', {
      reason: 'partly-refunded',
      refundedTransactions: [...refunded],
      refundedAmount: paymentCurrencyTool.toDecimal(total, currency),
      ...(isUnknown ? { unknownTransactions: [sent] } : {}),
    });
  }

  /**
   * Approves the item of a seller (`payment/iyzipos/item/approve`): iyzico holds the money of every
   * item of a marketplace until then. An item approved before is not sent again.
   * @throws {PaymentInvalidError} `seller` for one the payment has no item of.
   */
  protected override releasePaymentSplit(
    native: PaymentIyzicoNative,
    wire: WireSplitRelease,
    signal: AbortSignal,
  ): Promise<void> {
    return this._approveItem(native, wire, signal, 'release-split');
  }

  /**
   * Takes the approval of a seller's item back (`payment/iyzipos/item/disapprove`). An item that is
   * not approved is not sent.
   * @throws {PaymentInvalidError} `seller` for one the payment has no item of.
   */
  protected override holdPaymentSplit(
    native: PaymentIyzicoNative,
    wire: WireSplitRelease,
    signal: AbortSignal,
  ): Promise<void> {
    return this._approveItem(native, wire, signal, 'hold-split');
  }

  /**
   * Verifies `X-IYZ-SIGNATURE-V3`: the hex HMAC-SHA256, keyed with the secret key, of the secret
   * key, `iyziEventType`, the payment's id (`iyziPaymentId` and `token` for a hosted page,
   * `paymentId` otherwise), `paymentConversationId` and `status`. Only these are signed, so only
   * they are read; iyzico keeps the time of the first delivery when it retries, so no tolerance is
   * applied.
   */
  protected override verifyNotification(
    _native: PaymentIyzicoNative,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const { secretKey } = this.resolved();
    const signature = wire.headers['x-iyz-signature-v3'] ?? this.unverified('no-signature');
    let hook: IyzicoWebhook;
    try {
      hook = JSON.parse(wire.text) as IyzicoWebhook;
    } catch {
      this.unverified('malformed-body');
    }
    const { iyziEventType: type, paymentConversationId, status, token } = hook;
    const paymentId = hook.iyziPaymentId ?? hook.paymentId;
    if (
      typeof type !== 'string' ||
      typeof status !== 'string' ||
      paymentId === undefined ||
      typeof paymentConversationId !== 'string'
    ) {
      this.unverified('missing-field');
    }
    const signed =
      typeof token === 'string'
        ? `${secretKey}${type}${String(paymentId)}${token}${paymentConversationId}${status}`
        : `${secretKey}${type}${String(hook.paymentId ?? '')}${paymentConversationId}${status}`;
    const expected = webhookHmac.hmac('sha256', secretKey, signed, 'hex');
    if (!webhookHmac.isEqual(expected, signature.toLowerCase())) {
      this.unverified('signature');
    }
    const at = Number(hook.iyziEventTime);
    return Promise.resolve([
      {
        ...(typeof hook.iyziReferenceCode === 'string' ? { id: hook.iyziReferenceCode } : {}),
        type,
        paymentId: String(paymentId),
        ...(typeof token === 'string' ? { checkoutId: token } : {}),
        reference: paymentConversationId,
        ...(status === 'SUCCESS' ? { status: 'succeeded' as const } : {}),
        ...(status === 'FAILURE' ? { status: 'failed' as const } : {}),
        ...(hook.iyziEventTime !== undefined && Number.isFinite(at)
          ? { occurredAt: new Date(at < 1e12 ? at * 1000 : at) }
          : {}),
      },
    ]);
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const answer = e.sensitive['body'] as IyzicoAnswer | undefined;
    return answer?.errorGroup ?? answer?.errorCode;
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
    const known = this._classOfCode(e.sensitive['body'] as IyzicoAnswer | undefined);
    if (known !== undefined) {
      return known;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /**
   * A signed `POST` with JSON; iyzico answers a failure as `status: failure` (often with 200),
   * which is thrown as the class of its code.
   * @throws {PaymentProviderError} for an answer that is no object.
   */
  private async _call<T extends IyzicoAnswer>(
    native: PaymentIyzicoNative,
    path: string,
    body: object,
    signal: AbortSignal,
    op: string,
  ): Promise<T> {
    const { body: answer } = await native.client.request<T | undefined>('POST', path, {
      body,
      signal,
      retry: false,
    });
    if (typeof answer !== 'object') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op });
    }
    if (answer.status !== 'success') {
      const given = this._classOfCode(answer) ?? PaymentRejectedError;
      // A system error of iyzico: a change may have been made.
      const cls =
        answer.errorCode !== undefined && SYSTEM_CODES.has(answer.errorCode)
          ? this.classOfFailure(op, given)
          : given;
      throw new cls({
        connection: this.name,
        driver: this.tech,
        op,
        ...(answer.errorGroup === undefined ? {} : { reason: answer.errorGroup }),
        $sensitive: { body: answer },
      });
    }
    return answer;
  }

  /** A payment's detail, its signature checked. */
  private async _detailOf(
    native: PaymentIyzicoNative,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<IyzicoPayment> {
    const payment = await this._call<IyzicoPayment>(
      native,
      'payment/detail',
      { paymentId },
      signal,
      'get',
    );
    this._checkSignature(
      payment,
      [
        payment.paymentId,
        payment.currency,
        payment.basketId,
        payment.conversationId,
        payment.paidPrice,
        payment.price,
      ],
      'get',
    );
    return payment;
  }

  /**
   * Checks the `signature` of an answer that has one, against `params` or, where iyzico's sources
   * disagree, `alternative`.
   * @throws {PaymentProviderError} `signature` when it does not match.
   */
  private _checkSignature(
    answer: IyzicoAnswer,
    params: readonly (string | number | null | undefined)[],
    op: string,
    alternative?: readonly (string | number | null | undefined)[],
  ): void {
    if (answer.signature === undefined) {
      return;
    }
    const { secretKey } = this.resolved();
    const actual = answer.signature.toLowerCase();
    const isValid = [params, ...(alternative === undefined ? [] : [alternative])].some((p) =>
      webhookHmac.isEqual(paymentIyzicoSigner.responseSignature(secretKey, p), actual),
    );
    if (!isValid) {
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op,
        reason: 'signature',
      });
    }
  }

  /** The class of an iyzico error by its code and group; `undefined` without one. */
  private _classOfCode(answer: IyzicoAnswer | undefined): PaymentErrorClass | undefined {
    const code = answer?.errorCode;
    if (code === undefined) {
      return undefined;
    }
    if (AUTH_CODES.has(code)) {
      return PaymentAuthenticationError;
    }
    if (NOT_FOUND_CODES.has(code)) {
      return PaymentNotFoundError;
    }
    if (SYSTEM_CODES.has(code)) {
      return PaymentProviderError;
    }
    const number = Number(code);
    if (
      answer?.errorGroup !== undefined ||
      (Number.isInteger(number) && number >= BANK_ERROR_CODE)
    ) {
      return PaymentDeclinedError;
    }
    return PaymentRejectedError;
  }

  /**
   * The buyer and the address iyzico requires: the name (split at its last space), the e-mail,
   * the phone, the national id, the IP address and the billing address.
   * @throws {PaymentInvalidError} `customer` when one of them is missing.
   */
  private _buyerOf(customer: PaymentCustomer | undefined): {
    buyer: Record<string, string>;
    address: Record<string, string>;
  } {
    const { id, name, email, phone, nationalId, ip, address } = customer ?? {};
    const at = name?.trim().lastIndexOf(' ') ?? -1;
    if (
      id === undefined ||
      name === undefined ||
      at <= 0 ||
      email === undefined ||
      phone === undefined ||
      nationalId === undefined ||
      ip === undefined ||
      address === undefined
    ) {
      this.refuse('checkout', 'customer');
    }
    const full = name.trim();
    const zip = address.postalCode === undefined ? {} : { zipCode: address.postalCode };
    return {
      buyer: {
        id,
        name: full.slice(0, at),
        surname: full.slice(at + 1),
        identityNumber: nationalId,
        email,
        gsmNumber: phone,
        registrationAddress: address.line,
        city: address.city,
        country: address.country,
        ip,
        ...zip,
      },
      address: {
        contactName: full,
        address: address.line,
        city: address.city,
        country: address.country,
        ...zip,
      },
    };
  }

  /**
   * The language of the form: `tr` or `en`.
   * @throws {PaymentInvalidError} `locale` for another language.
   */
  private _localeOf(locale: string | undefined): 'tr' | 'en' | undefined {
    if (locale === undefined) {
      return undefined;
    }
    const language = locale.slice(0, 2).toLowerCase();
    if ((language !== 'tr' && language !== 'en') || (locale.length > 2 && locale[2] !== '-')) {
      this.refuse('checkout', 'locale');
    }
    return language;
  }

  /** A price as iyzico writes it: the decimal text without trailing zeros, `10.0` for a whole. */
  private _priceOf(decimal: string): string {
    const [whole, fraction = ''] = decimal.split('.');
    const digits = fraction.replace(/0+$/, '');
    return `${whole ?? '0'}.${digits === '' ? '0' : digits}`;
  }

  /** Approves a seller's item, or takes its approval back; one that is so already is not sent. */
  private async _approveItem(
    native: PaymentIyzicoNative,
    wire: WireSplitRelease,
    signal: AbortSignal,
    op: 'release-split' | 'hold-split',
  ): Promise<void> {
    const id = this._numberOf(wire.paymentId, op);
    const payment = await this.readFirst(op, () => this._detailOf(native, id, signal));
    const item = payment.itemTransactions?.find((i) => i.itemId === wire.seller);
    if (item?.paymentTransactionId === undefined) {
      this.refuse(op, 'seller');
    }
    const isRelease = op === 'release-split';
    if ((item.transactionStatus === APPROVED) === isRelease) {
      return;
    }
    await this._call<IyzicoAnswer>(
      native,
      `payment/iyzipos/item/${isRelease ? 'approve' : 'disapprove'}`,
      {
        conversationId: wire.idempotencyKey,
        paymentTransactionId: String(item.paymentTransactionId),
      },
      signal,
      op,
    );
  }

  /**
   * A payment id that is iyzico's number.
   * @throws {PaymentInvalidError} `payment-id` otherwise.
   */
  private _numberOf(id: string, op: 'cancel' | 'refund' | 'release-split' | 'hold-split'): string {
    if (!NUMERIC.test(id)) {
      this.refuse(op, 'payment-id');
    }
    return id;
  }

  /** A price of iyzico (a JSON number) in minor units; `undefined` when it cannot be read. */
  private _moneyOf(price: unknown, currency: unknown): PaymentAmount | undefined {
    if (typeof price !== 'number' || typeof currency !== 'string') {
      return undefined;
    }
    const value = paymentCurrencyTool.toMinor(String(price), currency);
    return value === undefined ? undefined : { value, currency };
  }

  /**
   * A payment, mapped: `SUCCESS` is `succeeded` once the fraud check passed, the 3-D Secure steps
   * wait for the customer; a form not paid yet has no payment and is `pending`.
   * @throws {PaymentProviderError} for an answer without an amount.
   */
  private _paymentOf(payment: IyzicoPayment, asked: string): Payment {
    const amount = this._moneyOf(payment.price, payment.currency);
    if (amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'get' });
    }
    const status = this._statusOf(payment.paymentStatus, payment.fraudStatus);
    const paid = this._moneyOf(payment.paidPrice, payment.currency);
    const reference = payment.conversationId;
    return {
      id: payment.paymentId === undefined ? asked : String(payment.paymentId),
      status,
      providerStatus: `${payment.paymentStatus ?? ''}/${String(payment.fraudStatus ?? '')}`,
      amount,
      ...(status === 'succeeded' && paid !== undefined ? { capturedAmount: paid } : {}),
      ...(typeof reference === 'string' && reference !== '' ? { reference } : {}),
      ...(status === 'failed' && payment.errorCode !== undefined
        ? { failure: payment.errorGroup ?? payment.errorCode }
        : {}),
    };
  }

  /** The status of a payment by `paymentStatus` and `fraudStatus` (1 passed, 0 in review, -1 refused). */
  private _statusOf(status: string | undefined, fraud: number | undefined): PaymentStatus {
    switch (status ?? '') {
      case 'SUCCESS':
        return fraud === -1 ? 'failed' : fraud === 0 ? 'pending' : 'succeeded';
      case 'FAILURE':
        return 'failed';
      case 'INIT_THREEDS':
      case 'CALLBACK_THREEDS':
        return 'requires-action';
      default:
        return 'pending';
    }
  }
}
