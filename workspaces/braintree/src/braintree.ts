import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import {
  PAYMENT_CALL_TIMEOUT_MS,
  PaymentAuthenticationError,
  PaymentBase,
  PaymentDeclinedError,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentRejectedError,
  PaymentSetup,
  PaymentTimeoutError,
  PaymentUnavailableError,
  paymentCurrencyTool,
  type Payment,
  type PaymentAmount,
  type PaymentErrorClass,
  type PaymentFeature,
  type PaymentHook,
  type PaymentOperation,
  type PaymentRefund,
  type PaymentRefundStatus,
  type PaymentSettings,
  type PaymentStatus,
  type WireAmount,
  type WireCancel,
  type WireCapture,
  type WireCreate,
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
  PAYMENT_BRAINTREE_BASE_URL,
  PAYMENT_BRAINTREE_VERSION,
  PaymentBraintreeConfig,
  type PaymentBraintreeOptions,
} from './config/braintree.config.ts';

/** The setup of `PaymentBraintree`: `.configure(...)`, `.attach()`. */
export class PaymentBraintreeSetup extends PaymentSetup<
  PaymentBraintree,
  PaymentBraintreeOptions
> {}

/** A `MonetaryAmount` of the GraphQL API. */
interface BraintreeMoney {
  readonly value?: string;
  readonly currencyCode?: string;
}

/** A `Refund`, with what the driver reads. */
interface BraintreeRefund {
  readonly id?: string;
  readonly status?: string;
  readonly amount?: BraintreeMoney;
}

/** A `Transaction`, with what the driver reads. */
interface BraintreeTransaction {
  readonly id?: string;
  readonly status?: string;
  readonly orderId?: string | null;
  readonly amount?: BraintreeMoney;
  readonly refunds?: readonly BraintreeRefund[] | null;
}

/** An error of the GraphQL API. */
interface BraintreeError {
  readonly message?: string;
  readonly extensions?: { readonly errorClass?: string; readonly legacyCode?: string | null };
}

/** The answer of the GraphQL API: always 200, the errors in the body. */
interface BraintreeAnswer<T> {
  readonly data?: T | null;
  readonly errors?: readonly BraintreeError[];
}

/** The fields of a transaction the driver asks for. */
const TRANSACTION = `fragment T on Transaction {
  id
  status
  orderId
  amount { value currencyCode }
  refunds { id status amount { value currencyCode } }
}`;

const CHARGE = `mutation Charge($input: ChargePaymentMethodInput!) {
  chargePaymentMethod(input: $input) { transaction { ...T } }
}
${TRANSACTION}`;

const AUTHORIZE = `mutation Authorize($input: AuthorizePaymentMethodInput!) {
  authorizePaymentMethod(input: $input) { transaction { ...T } }
}
${TRANSACTION}`;

const CAPTURE = `mutation Capture($input: CaptureTransactionInput!) {
  captureTransaction(input: $input) { transaction { ...T } }
}
${TRANSACTION}`;

const VOID = `mutation Void($input: VoidTransactionInput!) {
  voidTransaction(input: $input) { transaction { ...T } }
}
${TRANSACTION}`;

const REFUND = `mutation Refund($input: RefundTransactionInput!) {
  refundTransaction(input: $input) { refund { id status amount { value currencyCode } } }
}`;

const READ = `query Read($id: ID!) {
  node(id: $id) { ... on Transaction { ...T } }
}
${TRANSACTION}`;

const PING = 'query Ping { ping }';

const ACCOUNT = `query Account($input: MerchantAccountSearchInput) {
  viewer { merchant { merchantAccounts(input: $input, first: 100) {
    edges { node { id currencyCode isDefault } }
  } } }
}`;

/** A `MerchantAccount`, with what the driver reads. */
interface BraintreeMerchantAccount {
  readonly id?: string;
  readonly currencyCode?: string | null;
  readonly isDefault?: boolean | null;
}

/** The answer of `ACCOUNT`. */
interface BraintreeAccountAnswer {
  readonly viewer?: {
    readonly merchant?: {
      readonly merchantAccounts?: {
        readonly edges?: readonly { readonly node?: BraintreeMerchantAccount | null }[] | null;
      } | null;
    } | null;
  } | null;
}

/** The statuses (`PaymentStatus` of the API) of a transaction. */
const STATUSES: Readonly<Record<string, PaymentStatus>> = {
  AUTHORIZING: 'pending',
  AUTHORIZED: 'authorized',
  AUTHORIZATION_EXPIRED: 'expired',
  SUBMITTED_FOR_SETTLEMENT: 'succeeded',
  SETTLING: 'succeeded',
  SETTLEMENT_PENDING: 'succeeded',
  SETTLED: 'succeeded',
  SETTLEMENT_CONFIRMED: 'succeeded',
  SETTLEMENT_DECLINED: 'failed',
  FAILED: 'failed',
  GATEWAY_REJECTED: 'failed',
  PROCESSOR_DECLINED: 'failed',
  VOIDED: 'canceled',
};

/** The statuses of a refund, which is a transaction of its own. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  SETTLED: 'succeeded',
  SETTLEMENT_CONFIRMED: 'succeeded',
  VOIDED: 'canceled',
  FAILED: 'failed',
  GATEWAY_REJECTED: 'failed',
  PROCESSOR_DECLINED: 'failed',
  SETTLEMENT_DECLINED: 'failed',
};

/** The statuses of a refund that gave no money back. */
const UNREFUNDED = new Set([
  'VOIDED',
  'FAILED',
  'GATEWAY_REJECTED',
  'PROCESSOR_DECLINED',
  'SETTLEMENT_DECLINED',
]);

/** The statuses of a transaction that was declined. */
const DECLINED = new Set([
  'FAILED',
  'GATEWAY_REJECTED',
  'PROCESSOR_DECLINED',
  'SETTLEMENT_DECLINED',
]);

/** The classes of `extensions.errorClass`. */
const ERROR_CLASSES: Readonly<Partial<Record<string, PaymentErrorClass>>> = {
  AUTHENTICATION: PaymentAuthenticationError,
  AUTHORIZATION: PaymentAuthenticationError,
  NOT_FOUND: PaymentNotFoundError,
  RESOURCE_LIMIT: PaymentQuotaError,
  SERVICE_AVAILABILITY: PaymentUnavailableError,
  VALIDATION: PaymentRejectedError,
  INTERNAL: PaymentProviderError,
  NOT_IMPLEMENTED: PaymentProviderError,
  UNSUPPORTED_CLIENT: PaymentProviderError,
};

/** The legacy codes of processor declines: 2000 to 3000. */
const DECLINE_CODE = /^(2\d{3}|3000)$/;

/** The longest `orderId` of a transaction. */
const MAX_ORDER_ID = 255;

/**
 * Braintree over its GraphQL API through `HttpClient` of `@leyyo/http`, without the SDK: Basic
 * authentication of the API key pair, `Braintree-Version`, one `POST /graphql` per call, and
 * `apiRequestKey` (Braintree's idempotency key) in every mutation. `create` charges or authorizes
 * a payment method (a nonce of the Drop-in UI or the Hosted Fields, or a vaulted payment method's
 * id); there is no hosted page, the Drop-in UI runs in the browser. `ping` asks `ping`.
 */
export class PaymentBraintree extends PaymentBase<HttpClient, PaymentBraintreeOptions> {
  readonly features: readonly PaymentFeature[] = [
    'create',
    'get',
    'capture',
    'partial-capture',
    'cancel',
    'refund',
    'partial-refund',
  ];

  /** The setup of a Braintree connection; `main` without a name. */
  static create(name?: string): PaymentBraintreeSetup {
    return new PaymentBraintreeSetup(
      name,
      (settings, n, _library, hooks) => new PaymentBraintree(n, settings, hooks),
      PaymentBraintreeConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentBraintreeOptions, PaymentBraintreeOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('braintree', name, settings, undefined, hooks);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentBraintreeOptions): readonly PaymentTransport[] {
    return options.baseUrl === undefined ? [] : [{ address: options.baseUrl }];
  }

  /**
   * Creates the client and asks Braintree for the currency of the merchant account
   * (`merchantAccountId`, or the default one), so a wrong `currency` is refused before anything
   * is charged: Braintree charges in the account's currency whatever the request says.
   * @throws {DeveloperError} `leyyo.payment.braintree.missing-keys`,
   * `leyyo.payment.braintree.unknown-currency`, `leyyo.payment.braintree.unknown-merchant-account`,
   * `leyyo.payment.braintree.currency-mismatch`.
   */
  protected async open(): Promise<HttpClient> {
    const { publicKey, privateKey, currency, apiVersion, baseUrl, callTimeoutMs } = this.resolved();
    if (publicKey === '' || privateKey === '') {
      throw new DeveloperError(
        'leyyo.payment.braintree.missing-keys',
        'A Braintree connection needs the public and the private key of an API key pair',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The GraphQL API takes Basic authentication of the public key and the private key.',
          fix: 'Give PAYMENT_BRAINTREE_PUBLIC_KEY and PAYMENT_BRAINTREE_PRIVATE_KEY from the API page of the Control Panel.',
        },
      );
    }
    if (!paymentCurrencyTool.isKnown(currency)) {
      throw new DeveloperError(
        'leyyo.payment.braintree.unknown-currency',
        'The currency of a Braintree connection is the ISO 4217 code of its merchant account',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Braintree charges in the currency of the merchant account; the driver refuses a request in another one.',
          fix: 'Give PAYMENT_BRAINTREE_CURRENCY, e.g. EUR, the currency of the merchant account.',
        },
      );
    }
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    const native = new HttpClient({
      ...this.insecureOption(),
      name: 'braintree',
      baseUrl: baseUrl ?? PAYMENT_BRAINTREE_BASE_URL,
      // A third party: no correlation id, no baggage; only its own credentials.
      shouldSendCorrelationId: false,
      shouldPropagate: false,
      basicAuth: { user: publicKey, password: privateKey },
      headers: { 'Braintree-Version': apiVersion ?? PAYMENT_BRAINTREE_VERSION },
      // 0 leaves the time to the client's provider.
      ...(timeoutMs === 0 ? {} : { timeoutMs }),
    });
    await this._checkCurrency(native);
    return native;
  }

  protected disconnect(): Promise<void> {
    // The client holds no connection of its own.
    return Promise.resolve();
  }

  protected override async pingServer(native: HttpClient, signal: AbortSignal): Promise<void> {
    await this._call<{ ping?: string }>(native, PING, {}, signal, 'get');
  }

  /**
   * `chargePaymentMethod`, or `authorizePaymentMethod` for a manual capture; a declined
   * transaction is `PaymentDeclinedError`.
   * @throws {PaymentInvalidError} `payment-method` without one (Braintree has no hosted page),
   * `currency` other than the merchant account's, `reference` above 255 characters.
   */
  protected override async createPayment(
    native: HttpClient,
    wire: WireCreate,
    signal: AbortSignal,
  ): Promise<Payment> {
    const { merchantAccountId } = this.resolved();
    if (wire.metadata !== undefined) {
      // Custom fields must be made in the Control Panel first; unknown ones fail the call.
      this.refuse('create', 'metadata');
    }
    if (wire.reference.length > MAX_ORDER_ID) {
      this.refuse('create', 'reference');
    }
    if (wire.paymentMethod === undefined) {
      this.refuse('create', 'payment-method');
    }
    const input = {
      apiRequestKey: wire.idempotencyKey,
      paymentMethodId: wire.paymentMethod,
      transaction: {
        amount: this._amountFor(wire.amount, 'create'),
        orderId: wire.reference,
        ...(merchantAccountId === undefined ? {} : { merchantAccountId }),
      },
    };
    const isManual = wire.capture === 'manual';
    const data = await this._call<
      Readonly<Record<string, { transaction?: BraintreeTransaction } | null>>
    >(native, isManual ? AUTHORIZE : CHARGE, { input }, signal, 'create');
    const transaction =
      data[isManual ? 'authorizePaymentMethod' : 'chargePaymentMethod']?.transaction;
    const payment = this._paymentOf(transaction);
    if (DECLINED.has(transaction?.status ?? '')) {
      throw new PaymentDeclinedError({
        connection: this.name,
        driver: this.tech,
        op: 'create',
        reason: transaction?.status,
      });
    }
    return payment;
  }

  protected override async readPayment(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    const data = await this._call<{ node?: BraintreeTransaction | null }>(
      native,
      READ,
      { id: paymentId },
      signal,
      'get',
    );
    if (data.node === undefined || data.node === null) {
      throw new PaymentNotFoundError({ connection: this.name, driver: this.tech, op: 'get' });
    }
    return this._paymentOf(data.node);
  }

  protected override async capturePayment(
    native: HttpClient,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const input = {
      apiRequestKey: wire.idempotencyKey,
      transactionId: wire.paymentId,
      ...(wire.amount === undefined
        ? {}
        : { transaction: { amount: this._amountFor(wire.amount, 'capture') } }),
    };
    const data = await this._call<{
      captureTransaction?: { transaction?: BraintreeTransaction } | null;
    }>(native, CAPTURE, { input }, signal, 'capture');
    return this._paymentOf(data.captureTransaction?.transaction);
  }

  /** `voidTransaction`: an authorized or submitted transaction, never a settled one (a refund). */
  protected override async cancelPayment(
    native: HttpClient,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const input = { apiRequestKey: wire.idempotencyKey, transactionId: wire.paymentId };
    const data = await this._call<{
      voidTransaction?: { transaction?: BraintreeTransaction } | null;
    }>(native, VOID, { input }, signal, 'cancel');
    return this._paymentOf(data.voidTransaction?.transaction);
  }

  /** `refundTransaction` of a settled (or settling) transaction. */
  protected override async refundPayment(
    native: HttpClient,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const refund = {
      ...(wire.amount === undefined ? {} : { amount: this._amountFor(wire.amount, 'refund') }),
      ...(wire.reference === undefined ? {} : { orderId: wire.reference }),
      ...(wire.reason === undefined ? {} : { description: wire.reason }),
    };
    const input = {
      apiRequestKey: wire.idempotencyKey,
      transactionId: wire.paymentId,
      ...(Object.keys(refund).length === 0 ? {} : { refund }),
    };
    const data = await this._call<{ refundTransaction?: { refund?: BraintreeRefund } | null }>(
      native,
      REFUND,
      { input },
      signal,
      'refund',
    );
    const answer = data.refundTransaction?.refund;
    const amount = this._moneyOf(answer?.amount);
    if (answer?.id === undefined || answer.status === undefined || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id: answer.id,
      paymentId: wire.paymentId,
      status: REFUND_STATUSES[answer.status] ?? 'pending',
      providerStatus: answer.status,
      amount,
    };
  }

  /**
   * Every payment of the connection is in the merchant account's currency (`currency`), so the
   * base checks a capture's or a refund's amount against it without reading the transaction.
   */
  protected override paymentCurrencyOf(): Promise<string | undefined> {
    return Promise.resolve(this.resolved().currency);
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

  /**
   * The currency of the merchant account against `currency`: `merchantAccountId`, or the
   * merchant's default account when it is missing.
   * @throws {DeveloperError} `leyyo.payment.braintree.unknown-merchant-account`,
   * `leyyo.payment.braintree.currency-mismatch`.
   */
  private async _checkCurrency(native: HttpClient): Promise<void> {
    const { currency, merchantAccountId } = this.resolved();
    const input =
      merchantAccountId === undefined
        ? undefined
        : { merchantAccountId: { is: merchantAccountId } };
    const data = await this._call<BraintreeAccountAnswer>(
      native,
      ACCOUNT,
      input === undefined ? {} : { input },
      new AbortController().signal,
      'get',
    );
    const accounts = (data.viewer?.merchant?.merchantAccounts?.edges ?? [])
      .map((e) => e.node)
      .filter((a): a is BraintreeMerchantAccount => a !== undefined && a !== null);
    const account =
      merchantAccountId === undefined
        ? accounts.find((a) => a.isDefault === true)
        : accounts.find((a) => a.id === merchantAccountId);
    const actual = account?.currencyCode ?? undefined;
    if (actual === undefined) {
      throw new DeveloperError(
        'leyyo.payment.braintree.unknown-merchant-account',
        'Braintree gave no merchant account (or no currency of it) for this connection',
        {
          connection: this.name,
          driver: this.tech,
          merchantAccountId,
          hint: 'The driver checks the currency of the merchant account before it charges; it asks viewer.merchant.merchantAccounts.',
          fix: 'Give PAYMENT_BRAINTREE_MERCHANT_ACCOUNT_ID of an account of these API keys, or set a default merchant account in the Control Panel.',
        },
      );
    }
    if (actual !== currency) {
      throw new DeveloperError(
        'leyyo.payment.braintree.currency-mismatch',
        `The merchant account charges in ${actual}, not in the configured ${currency}`,
        {
          connection: this.name,
          driver: this.tech,
          merchantAccountId: account?.id,
          currency,
          accountCurrency: actual,
          hint: 'Braintree charges in the currency of the merchant account whatever the request says; the same digits in another currency would be charged.',
          fix: `Give PAYMENT_BRAINTREE_CURRENCY=${actual}, or PAYMENT_BRAINTREE_MERCHANT_ACCOUNT_ID of an account in ${currency}.`,
        },
      );
    }
  }

  /**
   * One GraphQL call; its errors, which come with a `200`, thrown as the class of their
   * `errorClass` (a processor's decline code as `PaymentDeclinedError`).
   */
  private async _call<T>(
    native: HttpClient,
    query: string,
    variables: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    op: PaymentOperation,
  ): Promise<T> {
    const { body } = await native.post<BraintreeAnswer<T> | undefined>(
      'graphql',
      { query, variables },
      { signal, retry: false },
    );
    const [error] = body?.errors ?? [];
    if (error !== undefined) {
      const { errorClass, legacyCode } = error.extensions ?? {};
      const given =
        typeof legacyCode === 'string' && DECLINE_CODE.test(legacyCode)
          ? PaymentDeclinedError
          : (ERROR_CLASSES[errorClass ?? ''] ?? PaymentProviderError);
      // Braintree failed on its side: a change may have been made.
      const cls =
        errorClass === 'SERVICE_AVAILABILITY' || errorClass === 'INTERNAL'
          ? this.classOfFailure(op, given)
          : given;
      throw new cls({
        connection: this.name,
        driver: this.tech,
        op,
        ...(errorClass === undefined ? {} : { errorClass }),
        ...(typeof legacyCode === 'string' ? { reason: legacyCode } : {}),
      });
    }
    if (body?.data === undefined || body.data === null) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op });
    }
    return body.data;
  }

  /**
   * An amount as Braintree takes it: decimal text, in the merchant account's currency.
   * @throws {PaymentInvalidError} `currency` for another currency.
   */
  private _amountFor(amount: WireAmount, op: PaymentOperation): string {
    if (amount.currency !== this.resolved().currency) {
      this.refuse(op, 'currency');
    }
    return amount.decimal;
  }

  /** An amount of Braintree in minor units; `undefined` when it cannot be read. */
  private _moneyOf(money: BraintreeMoney | undefined): PaymentAmount | undefined {
    const currency = money?.currencyCode;
    if (currency === undefined || money?.value === undefined) {
      return undefined;
    }
    const value = paymentCurrencyTool.toMinor(money.value, currency);
    return value === undefined ? undefined : { value, currency };
  }

  /**
   * A transaction, mapped: a settled one with refunds is `refunded` or `partially-refunded`.
   * @throws {PaymentProviderError} for an answer without an id, a status or an amount.
   */
  private _paymentOf(transaction: BraintreeTransaction | undefined): Payment {
    const amount = this._moneyOf(transaction?.amount);
    const id = transaction?.id;
    const status = transaction?.status;
    if (id === undefined || status === undefined || amount === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'read' });
    }
    const refunded = (transaction?.refunds ?? [])
      .filter((r) => !UNREFUNDED.has(r.status ?? ''))
      .reduce((sum, r) => sum + (this._moneyOf(r.amount)?.value ?? 0), 0);
    let mapped = STATUSES[status] ?? 'pending';
    if (mapped === 'succeeded' && refunded > 0) {
      mapped = refunded >= amount.value ? 'refunded' : 'partially-refunded';
    }
    const reference = transaction?.orderId;
    return {
      id,
      status: mapped,
      providerStatus: status,
      amount,
      ...(mapped === 'succeeded' || refunded > 0 ? { capturedAmount: amount } : {}),
      ...(refunded === 0 ? {} : { refundedAmount: { value: refunded, currency: amount.currency } }),
      ...(typeof reference === 'string' ? { reference } : {}),
      ...(mapped === 'failed' ? { failure: status } : {}),
    };
  }
}
