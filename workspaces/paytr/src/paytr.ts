import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentNotFoundError,
  PaymentOutcomeUnknownError,
  PaymentProviderError,
  PaymentQuotaError,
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
  type PaymentRefund,
  type PaymentSettings,
  type WireCheckout,
  type WireNotification,
  type WireRefund,
  type PaymentOperation,
  type PaymentTransport,
} from '@leyyo/payment';
import {
  HttpClient,
  HttpClientBodyError,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
} from '@leyyo/http';
import {
  PAYMENT_PAYTR_BASE_URL,
  PaymentPaytrConfig,
  type PaymentPaytrOptions,
} from './config/paytr.config.ts';

/** The setup of `PaymentPaytr`: `.configure(...)`, `.attach()`. */
export class PaymentPaytrSetup extends PaymentSetup<PaymentPaytr, PaymentPaytrOptions> {}

/** The answer of `get-token`. */
interface PaytrTokenAnswer {
  readonly status?: string;
  readonly token?: string;
  readonly reason?: string;
}

/** A refund in the answer of `durum-sorgu`. */
interface PaytrReturn {
  readonly return_amount?: string | number;
}

/** The answer of `durum-sorgu` (status query). */
interface PaytrStatusAnswer {
  readonly status?: string;
  readonly payment_amount?: string;
  readonly payment_total?: string;
  readonly currency?: string;
  readonly returns?: readonly PaytrReturn[] | string | null;
  readonly err_no?: string;
  readonly err_msg?: string;
}

/** The answer of `iade` (refund). */
interface PaytrRefundAnswer {
  readonly status?: string;
  readonly merchant_oid?: string;
  readonly return_amount?: string | number;
  readonly reference_no?: string;
  readonly err_no?: string;
}

/** PayTR's currency codes by ISO 4217 code; it takes no other currency. */
const CURRENCIES: Readonly<Record<string, string>> = {
  TRY: 'TL',
  EUR: 'EUR',
  USD: 'USD',
  GBP: 'GBP',
  RUB: 'RUB',
};

/** A `merchant_oid` and a `reference_no`: letters and digits, at most 64. */
const ALPHANUMERIC = /^[A-Za-z0-9]{1,64}$/;

/** The `err_no` of the status query (`durum-sorgu`) that say what failed. */
const STATUS_ERRORS: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  '003': PaymentAuthenticationError, // a missing or wrong paytr_token
  '004': PaymentNotFoundError, // no successful payment of the merchant_oid
};

/** The `err_no` of the refund API (`iade`). */
const REFUND_ERRORS: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  '000': PaymentQuotaError, // the refund service is locked for a while
  '001': PaymentAuthenticationError, // an invalid request or an inactive store
  '004': PaymentAuthenticationError, // a missing or wrong paytr_token
  '005': PaymentNotFoundError, // no successful payment of the merchant_oid
  '009': PaymentRejectedError, // more than the payment or what is left of it
  '010': PaymentRejectedError, // the store's net balance is not enough
};

/** Decodes the bytes of an answer without a known content type. */
const DECODER = new TextDecoder();

/** The lengths PayTR takes of the customer's fields. */
const MAX_EMAIL = 100;
const MAX_NAME = 60;
const MAX_ADDRESS = 400;
const MAX_PHONE = 20;
const MAX_IP = 39;

/**
 * PayTR over its iFrame API through `HttpClient` of `@leyyo/http`: `checkout` asks
 * `get-token` for an iFrame token (every field hashed into `paytr_token` with the store's key and
 * salt), `get` asks the status query, `refund` the refund API; notifications are the callback
 * form, verified by its `hash`. The payment's id is the order's `merchant_oid` (the reference).
 * PayTR has no capture, cancel or server-side payment, and no idempotency key: a `merchant_oid` is
 * unique per order. Opening makes no call.
 */
export class PaymentPaytr extends PaymentBase<HttpClient, PaymentPaytrOptions> {
  /** PayTR takes the plain text `OK` and nothing else; without it the order stays in progress. */
  override readonly notificationAnswer = {
    contentType: 'text/plain; charset=utf-8',
    body: 'OK',
  };
  readonly features: readonly PaymentFeature[] = [
    'checkout',
    'get',
    'refund',
    'partial-refund',
    'verify',
  ];
  /** PayTR takes no idempotency key; a refund's key is only its `reference_no` when none is given. */
  override readonly idempotentOperations: readonly PaymentOperation[] = [];

  /** PayTR has no keys: a repeat is a new call. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<PaymentOperation, number>>> = {
    refund: 0,
  };

  /** The setup of a PayTR connection; `main` without a name. */
  static create(name?: string): PaymentPaytrSetup {
    return new PaymentPaytrSetup(
      name,
      (settings, n, _library, hooks) => new PaymentPaytr(n, settings, hooks),
      PaymentPaytrConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentPaytrOptions, PaymentPaytrOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('paytr', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentPaytrOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client; makes no call (PayTR has no free one).
   * @throws {DeveloperError} `leyyo.payment.paytr.missing-credentials`,
   * `leyyo.payment.paytr.invalid-installment`.
   */
  protected open(): Promise<HttpClient> {
    const { merchantId, merchantKey, merchantSalt, maxInstallment, baseUrl, callTimeoutMs } =
      this.resolved();
    if (merchantId === '' || merchantKey === '' || merchantSalt === '') {
      throw new DeveloperError(
        'leyyo.payment.paytr.missing-credentials',
        'A PayTR connection needs the merchant id, key and salt',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'PayTR hashes every request and every notification with the key and the salt of the store.',
          fix: 'Give PAYMENT_PAYTR_MERCHANT_ID, PAYMENT_PAYTR_MERCHANT_KEY and PAYMENT_PAYTR_MERCHANT_SALT from the store panel (Bilgi).',
        },
      );
    }
    if (
      maxInstallment !== undefined &&
      maxInstallment !== 0 &&
      !(Number.isInteger(maxInstallment) && maxInstallment >= 2 && maxInstallment <= 12)
    ) {
      throw new DeveloperError(
        'leyyo.payment.paytr.invalid-installment',
        'The most installments of PayTR are 0 or 2 to 12',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'max_installment is 0 (the most PayTR allows) or a number of installments from 2 to 12.',
          fix: 'Give PAYMENT_PAYTR_MAX_INSTALLMENT=0, or a value from 2 to 12.',
        },
      );
    }
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    return Promise.resolve(
      new HttpClient({
        ...this.insecureOption(),
        name: 'paytr',
        baseUrl: baseUrl ?? PAYMENT_PAYTR_BASE_URL,
        // A third party: no correlation id, no baggage; the credentials go as hashes in the body.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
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
   * `get-token` of the iFrame API; the customer's e-mail, IP address, name, address and phone
   * are required by PayTR.
   */
  protected override async createCheckout(
    native: HttpClient,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    const { merchantId, testMode, noInstallment, maxInstallment } = this.resolved();
    if (wire.metadata !== undefined) {
      this.refuse('checkout', 'metadata');
    }
    const oid = this._oidOf(wire.reference);
    const currency = this._currencyOf(wire.amount.currency);
    const customer = this._customerOf(wire);
    const lang = this._langOf(wire.locale);
    const basket = Buffer.from(
      JSON.stringify(wire.items.map((i) => [i.name, i.unitAmount.decimal, i.quantity])),
      'utf8',
    ).toString('base64');
    const fields = {
      merchant_id: merchantId,
      user_ip: customer.ip,
      merchant_oid: oid,
      email: customer.email,
      payment_amount: String(wire.amount.value),
      user_basket: basket,
      no_installment: noInstallment === true ? '1' : '0',
      max_installment: String(maxInstallment ?? 0),
      currency,
      test_mode: testMode === true ? '1' : '0',
    };
    const paytrToken = this._token(
      fields.merchant_id,
      fields.user_ip,
      fields.merchant_oid,
      fields.email,
      fields.payment_amount,
      fields.user_basket,
      fields.no_installment,
      fields.max_installment,
      fields.currency,
      fields.test_mode,
    );
    const timeout =
      wire.expiresAt === undefined
        ? undefined
        : String(Math.max(1, Math.ceil((wire.expiresAt.getTime() - Date.now()) / 60_000)));
    const answer = await this._post<PaytrTokenAnswer>(
      native,
      'odeme/api/get-token',
      {
        ...fields,
        paytr_token: paytrToken,
        user_name: customer.name,
        user_address: customer.address,
        user_phone: customer.phone,
        merchant_ok_url: wire.returnUrl,
        // PayTR needs a page for a failed payment too; the return page without a cancel page.
        merchant_fail_url: wire.cancelUrl ?? wire.returnUrl,
        timeout_limit: timeout,
        lang,
      },
      signal,
      'checkout',
    );
    if (answer.status !== 'success' || typeof answer.token !== 'string' || answer.token === '') {
      throw new PaymentRejectedError({
        connection: this.name,
        driver: this.tech,
        op: 'checkout',
        reason: answer.reason,
      });
    }
    const base = (this.resolved().baseUrl ?? PAYMENT_PAYTR_BASE_URL).replace(/\/+$/, '');
    return {
      id: answer.token,
      url: `${base}/odeme/guvenli/${encodeURIComponent(answer.token)}`,
      paymentId: oid,
      ...(wire.expiresAt === undefined ? {} : { expiresAt: wire.expiresAt }),
    };
  }

  /**
   * The status query (`durum-sorgu`): PayTR answers only a payment that succeeded, so one that is
   * pending or failed reads as `PaymentNotFoundError`.
   */
  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    const answer = await this._status(native, paymentId, signal);
    const currency = this._isoOf(answer.currency);
    const amount = this._moneyOf(answer.payment_amount, currency);
    const total = this._moneyOf(answer.payment_total, currency) ?? amount;
    if (amount === undefined || total === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'get' });
    }
    const refunded = this._refundedOf(answer.returns, currency);
    const status =
      refunded === 0 ? 'succeeded' : refunded >= amount.value ? 'refunded' : 'partially-refunded';
    return {
      id: paymentId,
      status,
      providerStatus: answer.status ?? 'success',
      amount,
      capturedAmount: total,
      ...(refunded === 0 ? {} : { refundedAmount: { value: refunded, currency } }),
      reference: paymentId,
    };
  }

  /**
   * The refund API (`iade`); without an amount the status query gives what is left. The refund's
   * id is its `reference_no`: the reference of the request, else the idempotency key's letters
   * and digits.
   */
  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const { merchantId } = this.resolved();
    const oid = this._oidOf(wire.paymentId, 'refund', 'payment-id');
    const referenceNo = wire.reference ?? wire.idempotencyKey.replace(/[^A-Za-z0-9]/g, '');
    if (!ALPHANUMERIC.test(referenceNo)) {
      this.refuse('refund', 'reference');
    }
    let amount: PaymentAmount;
    if (wire.amount === undefined) {
      const read = await this.readFirst('refund', () => this.readPayment(native, oid, signal));
      // A read always has the amount; without one nothing is left to give back.
      const left = (read.amount?.value ?? 0) - (read.refundedAmount?.value ?? 0);
      if (read.amount === undefined || left <= 0) {
        // The reference is the refund's id at PayTR, as the key without one; the status query is
        // not documented to name it, so the refund made cannot be looked up.
        throw this.nothingLeft(
          { isKeyGiven: wire.isKeyGiven === true || wire.reference !== undefined },
          new PaymentRejectedError({ connection: this.name, driver: this.tech, op: 'refund' }),
        );
      }
      amount = { value: left, currency: read.amount.currency };
    } else {
      this._currencyOf(wire.amount.currency, 'refund');
      amount = { value: wire.amount.value, currency: wire.amount.currency };
    }
    const decimal = paymentCurrencyTool.toDecimal(amount.value, amount.currency);
    const answer = await this._post<PaytrRefundAnswer>(
      native,
      'odeme/iade',
      {
        merchant_id: merchantId,
        merchant_oid: oid,
        return_amount: decimal,
        paytr_token: this._token(merchantId, oid, decimal),
        reference_no: referenceNo,
      },
      signal,
      'refund',
    );
    if (answer.status !== 'success') {
      const cls =
        (answer.err_no === undefined ? undefined : REFUND_ERRORS[answer.err_no]) ??
        PaymentRejectedError;
      throw new cls({
        connection: this.name,
        driver: this.tech,
        op: 'refund',
        reason: answer.err_no,
      });
    }
    return {
      id: answer.reference_no ?? referenceNo,
      paymentId: oid,
      status: 'succeeded',
      providerStatus: answer.status,
      amount,
    };
  }

  /**
   * Verifies the callback form: `hash` is the base64 HMAC-SHA256 of `merchant_oid`,
   * `merchant_salt`, `status` and `total_amount`, keyed with `merchant_key`. The callback carries
   * no timestamp and no id: the same one may come again, so act on it once per `merchant_oid`. Its
   * answer to PayTR is the plain text `OK`, whatever was done.
   */
  protected override verifyNotification(
    _native: HttpClient,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const { merchantKey, merchantSalt } = this.resolved();
    if (!(wire.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) {
      this.unverified('content-type');
    }
    const form = new URLSearchParams(wire.text);
    const oid = form.get('merchant_oid');
    const status = form.get('status');
    const total = form.get('total_amount');
    const hash = form.get('hash');
    if (oid === null || status === null || total === null || hash === null) {
      this.unverified('missing-field');
    }
    const expected = webhookHmac.hmac(
      'sha256',
      merchantKey,
      `${oid}${merchantSalt}${status}${total}`,
      'base64',
    );
    if (!webhookHmac.isEqual(expected, hash)) {
      this.unverified('signature');
    }
    const currency = this._isoOf(form.get('currency') ?? undefined);
    const value = /^\d+$/.test(total) ? Number(total) : undefined;
    return Promise.resolve([
      {
        type: `paytr.${status}`,
        paymentId: oid,
        reference: oid,
        ...(status === 'success'
          ? { status: 'succeeded' as const }
          : status === 'failed'
            ? { status: 'failed' as const }
            : {}),
        ...(value === undefined || !Number.isSafeInteger(value)
          ? {}
          : { amount: { value, currency } }),
      },
    ]);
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
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /** The status query of a `merchant_oid`, its errors mapped. */
  private async _status(
    native: HttpClient,
    oid: string,
    signal: AbortSignal,
  ): Promise<PaytrStatusAnswer> {
    const { merchantId } = this.resolved();
    const answer = await this._post<PaytrStatusAnswer>(
      native,
      'odeme/durum-sorgu',
      { merchant_id: merchantId, merchant_oid: oid, paytr_token: this._token(merchantId, oid) },
      signal,
      'get',
    );
    if (answer.status !== 'success') {
      const cls =
        (answer.err_no === undefined ? undefined : STATUS_ERRORS[answer.err_no]) ??
        PaymentProviderError;
      throw new cls({ connection: this.name, driver: this.tech, op: 'get', reason: answer.err_no });
    }
    return answer;
  }

  /**
   * A `POST` of a form; PayTR answers JSON with a `status`, read whatever its content type says:
   * PayTR is not known to send `application/json`, and its own samples parse the body as text.
   * @throws {PaymentOutcomeUnknownError} for a refund whose answer cannot be read, since it may
   * have been made; {PaymentProviderError} for another operation.
   */
  private async _post<T extends object>(
    native: HttpClient,
    path: string,
    fields: Readonly<Record<string, string | undefined>>,
    signal: AbortSignal,
    op: PaymentOperation,
  ): Promise<T> {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) {
        form.append(key, value);
      }
    }
    let body: unknown;
    try {
      ({ body } = await native.post(path, form.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        signal,
        retry: false,
      }));
    } catch (e) {
      // A body sent as JSON that is no JSON: the answer came, but cannot be read.
      throw e instanceof HttpClientBodyError ? this._unreadable(op, e) : e;
    }
    return this._answerOf(body, op) as T;
  }

  /**
   * The JSON object of an answer: as `HttpClient` gave it for `application/json`, parsed from the
   * text of a `text/*` body or the bytes of a body without a known type.
   * @throws {PaymentOutcomeUnknownError}, {PaymentProviderError} for an answer that is no object.
   */
  private _answerOf(body: unknown, op: PaymentOperation): object {
    let answer = body instanceof Uint8Array ? DECODER.decode(body) : body;
    if (typeof answer === 'string') {
      try {
        answer = JSON.parse(answer) as unknown;
      } catch (e) {
        throw this._unreadable(op, e);
      }
    }
    if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
      throw this._unreadable(op);
    }
    return answer;
  }

  /** An answer that cannot be read: a refund or a checkout may have been made. */
  private _unreadable(op: PaymentOperation, cause?: unknown): BaseError {
    const cls = op === 'get' ? PaymentProviderError : PaymentOutcomeUnknownError;
    const params = { connection: this.name, driver: this.tech, op, reason: 'unreadable-answer' };
    return cause === undefined ? new cls(params) : cls.from(cause, params);
  }

  /** `paytr_token`: the base64 HMAC-SHA256 of the parts and the salt, keyed with the key. */
  private _token(...parts: readonly string[]): string {
    const { merchantKey, merchantSalt } = this.resolved();
    return webhookHmac.hmac('sha256', merchantKey, `${parts.join('')}${merchantSalt}`, 'base64');
  }

  /**
   * A `merchant_oid`: letters and digits only.
   * @throws {PaymentInvalidError} `reference` (or `field`) otherwise.
   */
  private _oidOf(
    reference: string,
    op: 'checkout' | 'refund' = 'checkout',
    field = 'reference',
  ): string {
    if (!ALPHANUMERIC.test(reference)) {
      this.refuse(op, field);
    }
    return reference;
  }

  /**
   * PayTR's code of a currency.
   * @throws {PaymentInvalidError} `currency` for one PayTR does not take.
   */
  private _currencyOf(currency: string, op: 'checkout' | 'refund' = 'checkout'): string {
    return CURRENCIES[currency] ?? this.refuse(op, 'currency');
  }

  /** The ISO 4217 code of PayTR's currency; `TL` (and none) is `TRY`. */
  private _isoOf(currency: string | undefined): string {
    return currency === undefined || currency === 'TL' || currency === '' ? 'TRY' : currency;
  }

  /**
   * The customer's fields PayTR requires, within its lengths.
   * @throws {PaymentInvalidError} `customer` when one is missing or too long.
   */
  private _customerOf(wire: WireCheckout): {
    email: string;
    ip: string;
    name: string;
    address: string;
    phone: string;
  } {
    const { email, ip, name, phone, address } = wire.customer ?? {};
    const line = address === undefined ? undefined : `${address.line}, ${address.city}`;
    if (
      email === undefined ||
      // PayTR takes no Turkish (no non-ASCII) letters in the e-mail.
      !/^[\x20-\x7e]+$/.test(email) ||
      email.length > MAX_EMAIL ||
      ip === undefined ||
      ip.length > MAX_IP ||
      name === undefined ||
      name.length > MAX_NAME ||
      phone === undefined ||
      phone.length > MAX_PHONE ||
      line === undefined ||
      line.length > MAX_ADDRESS
    ) {
      this.refuse('checkout', 'customer');
    }
    return { email, ip, name, address: line, phone };
  }

  /**
   * `lang` of the iFrame: `tr` or `en`.
   * @throws {PaymentInvalidError} `locale` for another language.
   */
  private _langOf(locale: string | undefined): string | undefined {
    if (locale === undefined) {
      return undefined;
    }
    const lang = locale.split('-')[0];
    return lang === 'tr' || lang === 'en' ? lang : this.refuse('checkout', 'locale');
  }

  /** An amount of the status query (`10,8`, `10.80`) in minor units. */
  private _moneyOf(text: string | undefined, currency: string): PaymentAmount | undefined {
    if (text === undefined) {
      return undefined;
    }
    const value = paymentCurrencyTool.toMinor(text.replace(',', '.'), currency);
    return value === undefined ? undefined : { value, currency };
  }

  /** The minor units refunded so far, from `returns` of the status query. */
  private _refundedOf(returns: PaytrStatusAnswer['returns'], currency: string): number {
    if (!Array.isArray(returns)) {
      return 0;
    }
    return (returns as readonly PaytrReturn[]).reduce(
      (sum, r) => sum + (this._moneyOf(String(r.return_amount ?? '0'), currency)?.value ?? 0),
      0,
    );
  }
}
