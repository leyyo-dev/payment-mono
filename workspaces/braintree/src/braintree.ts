import { createHash } from 'node:crypto';
import { BaseError, DeveloperError, type HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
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
  type WireCreate,
  type WireCustomerSave,
  type WireDisputeAnswer,
  type WireMethodDelete,
  type WireMethodSave,
  type WireNotification,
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

const DAY_MS = 86_400_000;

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

/** The fields of a dispute the driver asks for. */
const DISPUTE = `fragment D on Dispute {
  id
  status
  type
  amountDisputed { value currencyCode }
  responseDeadline
  replyByDate
  processorResponse { reason reasonCode }
  transaction { id }
}`;

const READ_DISPUTE = `query ReadDispute($id: ID!) {
  node(id: $id) { ... on Dispute { ...D evidence { ... on DisputeTextEvidence { content } } } }
}
${DISPUTE}`;

const ACCEPT_DISPUTE = `mutation AcceptDispute($input: AcceptDisputeInput!) {
  acceptDispute(input: $input) { dispute { ...D } }
}
${DISPUTE}`;

const ADD_EVIDENCE = `mutation AddEvidence($input: CreateDisputeTextEvidenceInput!) {
  createDisputeTextEvidence(input: $input) { evidence { id } }
}`;

const FINALIZE_DISPUTE = `mutation FinalizeDispute($input: FinalizeDisputeInput!) {
  finalizeDispute(input: $input) { dispute { ...D } }
}
${DISPUTE}`;

const CREATE_CUSTOMER = `mutation CreateCustomer($input: CreateCustomerInput!) {
  createCustomer(input: $input) { customer { id } }
}`;

const DELETE_CUSTOMER = `mutation DeleteCustomer($input: DeleteCustomerInput!) {
  deleteCustomer(input: $input) { clientMutationId }
}`;

/** The fields of a payment method the driver asks for: never more of a card than a receipt shows. */
const METHOD = `fragment M on PaymentMethod {
  id
  customer { id }
  details {
    __typename
    ... on CreditCardDetails { brandCode last4 expirationMonth expirationYear }
    ... on UsBankAccountDetails { last4 }
    ... on SEPADirectDebitAccountDetails { last4 }
  }
}`;

const VAULT = `mutation Vault($input: VaultPaymentMethodInput!) {
  vaultPaymentMethod(input: $input) { paymentMethod { ...M } verification { status } }
}
${METHOD}`;

const METHODS = `query Methods($id: ID!, $after: String) {
  node(id: $id) { ... on Customer { id paymentMethods(first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    edges { node { ...M } }
  } } }
}
${METHOD}`;

const DELETE_METHOD = `mutation DeleteMethod($input: DeletePaymentMethodFromVaultInput!) {
  deletePaymentMethodFromVault(input: $input) { clientMutationId }
}`;

/** A `Dispute`, with what the driver reads. */
interface BraintreeDispute {
  readonly id?: string;
  readonly status?: string | null;
  readonly type?: string | null;
  readonly amountDisputed?: BraintreeMoney | null;
  readonly responseDeadline?: string | null;
  readonly replyByDate?: string | null;
  readonly processorResponse?: {
    readonly reason?: string | null;
    readonly reasonCode?: string | null;
  } | null;
  readonly transaction?: { readonly id?: string } | null;
  readonly evidence?: readonly { readonly content?: string | null }[] | null;
}

/** A `PaymentMethod`, with what the driver reads. */
interface BraintreeMethod {
  readonly id?: string;
  readonly customer?: { readonly id?: string } | null;
  readonly details?: {
    readonly __typename?: string;
    readonly brandCode?: string | null;
    readonly last4?: string | null;
    readonly expirationMonth?: string | null;
    readonly expirationYear?: string | null;
  } | null;
}

/** The answer of `METHODS`. */
interface BraintreeMethodsAnswer {
  readonly node?: {
    readonly id?: string;
    readonly paymentMethods?: {
      readonly pageInfo?: { readonly hasNextPage?: boolean; readonly endCursor?: string | null };
      readonly edges?: readonly ({ readonly node?: BraintreeMethod | null } | null)[] | null;
    } | null;
  } | null;
}

/** The answer of `VAULT`: with a failed verification, `errors` and this data come together. */
interface BraintreeVaultAnswer {
  readonly vaultPaymentMethod?: {
    readonly paymentMethod?: BraintreeMethod | null;
    readonly verification?: { readonly status?: string | null } | null;
  } | null;
}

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

/**
 * The statuses (`DisputeStatus` of the API; a notification writes them in lowercase) of a dispute.
 * An `OPEN` retrieval is an `inquiry`: the bank only asks, no money was taken back.
 */
const DISPUTE_STATUSES: Readonly<Record<string, PaymentDisputeStatus>> = {
  OPEN: 'needs-response',
  DISPUTED: 'under-review',
  UNDER_REVIEW: 'under-review',
  WON: 'won',
  LOST: 'lost',
  ACCEPTED: 'lost',
  AUTO_ACCEPTED: 'lost',
  EXPIRED: 'lost',
};

/** The kinds of a notification about a dispute, with the status of the dispute each one tells. */
const DISPUTE_KINDS: Readonly<Record<string, string>> = {
  dispute_opened: 'OPEN',
  dispute_disputed: 'DISPUTED',
  dispute_under_review: 'UNDER_REVIEW',
  dispute_won: 'WON',
  dispute_lost: 'LOST',
  dispute_accepted: 'ACCEPTED',
  dispute_auto_accepted: 'AUTO_ACCEPTED',
  dispute_expired: 'EXPIRED',
};

/** The kinds of a saved payment method, by the type of its `details`. */
const METHOD_KINDS: Readonly<Record<string, string>> = {
  CreditCardDetails: 'card',
  PayPalAccountDetails: 'paypal',
  VenmoAccountDetails: 'venmo',
  UsBankAccountDetails: 'us-bank-account',
  SEPADirectDebitAccountDetails: 'sepa-debit',
  SamsungPayCardDetails: 'samsung-pay',
};

/** The most pages (of 50) of a customer's payment methods the driver reads. */
const MAX_METHOD_PAGES = 20;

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

/** A `bt_payload`: base64 and line breaks only, as Braintree's SDKs check. */
const PAYLOAD = /^[A-Za-z0-9+=/\n]+$/;

/** A tag or a text of XML: a closing mark, the name, the rest of the tag, a self-closing mark. */
const XML_TOKEN = /<(\/?)([A-Za-z0-9_-]+)([^>]*?)(\/?)>|([^<]+)/g;

/** The entities of XML text. */
const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/**
 * The kinds of a notification about a transaction, with the status each one tells when its
 * transaction has none (a disbursed transaction was settled).
 */
const TRANSACTION_KINDS: Readonly<Record<string, PaymentStatus | undefined>> = {
  transaction_settled: 'succeeded',
  transaction_settlement_declined: 'failed',
  transaction_disbursed: 'succeeded',
};

/** An entry of `merchantAccounts` as the environment writes it: `EUR:velo_eur`. */
const ACCOUNT_ENTRY = /^([^:]+):(.+)$/;

/** The longest `orderId` of a transaction. */
const MAX_ORDER_ID = 255;

/**
 * Braintree over its GraphQL API through `HttpClient` of `@leyyo/http`, without the SDK: Basic
 * authentication of the API key pair, `Braintree-Version`, one `POST /graphql` per call, and
 * `apiRequestKey` (Braintree's idempotency key) in every mutation. `create` charges or authorizes
 * a payment method (a nonce of the Drop-in UI or the Hosted Fields, or a vaulted payment method's
 * id); there is no hosted page, the Drop-in UI runs in the browser. `ping` asks `ping`.
 *
 * Disputes are read and answered (`acceptDispute`; `createDisputeTextEvidence` and
 * `finalizeDispute` for a contest), customers and their payment methods kept in the vault
 * (`createCustomer`, `vaultPaymentMethod`). Every id is a global id of the GraphQL API; a
 * notification's legacy ids are turned into them (`<type>_<legacy id>` in base64, as the API
 * writes them), so `PaymentEvent.disputeId` goes into `getDispute` as it is. Only the mutations of
 * a transaction take `apiRequestKey`: an answer to a dispute, a customer and a vaulted method are
 * not idempotent at Braintree.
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
    'verify',
    'get-dispute',
    'answer-dispute',
    'saved-customers',
    'saved-methods',
  ];

  /**
   * The merchant accounts by currency, read once when the connection opens: the default pair
   * (`currency`, `merchantAccountId` or the gateway's default account) and `merchantAccounts`.
   */
  private _accounts: ReadonlyMap<string, string | undefined> | undefined;

  /** Braintree keeps an `apiRequestKey` for 30 days. */
  override readonly keyLifetimesMs: Readonly<Partial<Record<PaymentOperation, number>>> = {
    create: 30 * DAY_MS,
    capture: 30 * DAY_MS,
    refund: 30 * DAY_MS,
  };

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
   * Creates the client and asks Braintree for the currency of every merchant account of the
   * connection (`merchantAccountId` or the default one, and each of `merchantAccounts`), so a
   * wrong currency is refused before anything is charged: Braintree charges in the account's
   * currency whatever the request says.
   * @throws {DeveloperError} `leyyo.payment.braintree.missing-keys`,
   * `leyyo.payment.braintree.unknown-currency`, `leyyo.payment.braintree.merchant-accounts`,
   * `leyyo.payment.braintree.unknown-merchant-account`,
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
    const accounts = this._accountsOf();
    for (const [accountCurrency, merchantAccountId] of accounts) {
      await this._checkCurrency(native, accountCurrency, merchantAccountId);
    }
    this._accounts = accounts;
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
   * transaction is `PaymentDeclinedError`. A vaulted payment method's id is charged like a nonce
   * and needs nothing else: it belongs to its customer already, so `customerId` is not sent
   * (`transaction.customerId` is documented for a single-use payment method only).
   * @throws {PaymentInvalidError} `payment-method` without one (Braintree has no hosted page),
   * `currency` that has no merchant account (neither `currency` nor one of `merchantAccounts`),
   * `reference` above 255 characters.
   */
  protected override async createPayment(
    native: HttpClient,
    wire: WireCreate,
    signal: AbortSignal,
  ): Promise<Payment> {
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
    const amount = this._amountFor(wire.amount, 'create');
    const merchantAccountId = this._accountsOf().get(wire.amount.currency);
    const input = {
      apiRequestKey: wire.idempotencyKey,
      paymentMethodId: wire.paymentMethod,
      transaction: {
        amount,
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

  /** `node` of a `Dispute`, by its global id. */
  protected override async readDispute(
    native: HttpClient,
    disputeId: string,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    return this._disputeOf(await this._dispute(native, disputeId, signal, 'get-dispute'));
  }

  /**
   * `acceptDispute`, or for a contest `createDisputeTextEvidence` (category left to Braintree)
   * and `finalizeDispute`, which sends the answer to the bank. These mutations take no
   * `apiRequestKey`, so a contest reads the dispute first: evidence with the same text that is
   * already there is not added again, and a dispute that was finalized with it is answered as it
   * stands. A dispute that is no longer `OPEN` is refused by Braintree (`PaymentRejectedError`).
   */
  protected override async answerPaymentDispute(
    native: HttpClient,
    wire: WireDisputeAnswer,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    const op = 'answer-dispute';
    const input = { disputeId: wire.disputeId };
    if (wire.action === 'accept') {
      const data = await this._call<{
        acceptDispute?: { dispute?: BraintreeDispute | null } | null;
      }>(native, ACCEPT_DISPUTE, { input }, signal, op);
      return this._answeredDispute(native, data.acceptDispute?.dispute, wire, signal);
    }
    const current = await this.readFirst(op, () =>
      this._dispute(native, wire.disputeId, signal, op),
    );
    const isAdded = (current.evidence ?? []).some((e) => e.content === wire.evidence);
    if (isAdded && current.status !== 'OPEN') {
      // The same answer was given before: nothing to send again.
      return this.readFirst(op, () => Promise.resolve(this._disputeOf(current)));
    }
    if (!isAdded) {
      await this._call(
        native,
        ADD_EVIDENCE,
        { input: { ...input, content: wire.evidence } },
        signal,
        op,
      );
    }
    const data = await this._call<{
      finalizeDispute?: { dispute?: BraintreeDispute | null } | null;
    }>(native, FINALIZE_DISPUTE, { input }, signal, op);
    return this._answeredDispute(native, data.finalizeDispute?.dispute, wire, signal);
  }

  /**
   * `createCustomer` with the name (its last word as the last name), the e-mail and the phone.
   * A customer of the GraphQL API has no field for the application's own id (custom fields must
   * be made in the Control Panel first), so no `reference` is kept: the application keeps the
   * answered id. Not idempotent at Braintree: a second call makes a second customer.
   */
  protected override async saveProviderCustomer(
    native: HttpClient,
    wire: WireCustomerSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedCustomer> {
    const { name, email, phone } = wire.customer;
    const split = name?.trim().lastIndexOf(' ') ?? -1;
    const customer = {
      ...(name === undefined
        ? {}
        : split < 0
          ? { firstName: name.trim() }
          : { firstName: name.trim().slice(0, split), lastName: name.trim().slice(split + 1) }),
      ...(email === undefined ? {} : { email }),
      ...(phone === undefined ? {} : { phoneNumber: phone }),
    };
    const data = await this._call<{
      createCustomer?: { customer?: { id?: string } | null } | null;
    }>(native, CREATE_CUSTOMER, { input: { customer } }, signal, 'save-customer');
    const id = data.createCustomer?.customer?.id;
    if (id === undefined) {
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op: 'save-customer',
      });
    }
    return { id };
  }

  /**
   * `deleteCustomer`, after `deletePaymentMethodFromVault` of each of its payment methods:
   * Braintree does not delete a customer that still has one.
   */
  protected override async deleteProviderCustomer(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const op = 'delete-customer';
    const methods = await this.readFirst(op, () => this._methods(native, customerId, signal, op));
    for (const method of methods) {
      if (method.id !== undefined) {
        await this._call(
          native,
          DELETE_METHOD,
          { input: { paymentMethodId: method.id } },
          signal,
          op,
        );
      }
    }
    await this._call(native, DELETE_CUSTOMER, { input: { customerId } }, signal, op);
  }

  /**
   * `vaultPaymentMethod` of a nonce for a customer: the nonce is used up and a multi-use payment
   * method answered, whose id `create` charges. Braintree verifies a card first (on
   * `merchantAccountId` when it is set); a verification that fails is `PaymentDeclinedError` and
   * nothing is vaulted. Not idempotent at Braintree, but a nonce is vaulted once only.
   */
  protected override async savePaymentMethod(
    native: HttpClient,
    wire: WireMethodSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedMethod> {
    const { merchantAccountId } = this.resolved();
    const input = {
      paymentMethodId: wire.paymentMethod,
      ...(wire.customerId === undefined ? {} : { customerId: wire.customerId }),
      ...(merchantAccountId === undefined ? {} : { verification: { merchantAccountId } }),
    };
    const data = await this._call<BraintreeVaultAnswer>(
      native,
      VAULT,
      { input },
      signal,
      'save-method',
      (partial) => DECLINED.has(partial.vaultPaymentMethod?.verification?.status ?? ''),
    );
    const method = data.vaultPaymentMethod?.paymentMethod;
    const saved = method === undefined || method === null ? undefined : this._methodOf(method);
    if (saved === undefined) {
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op: 'save-method',
      });
    }
    return saved;
  }

  /** The `paymentMethods` of a `Customer`, page by page. */
  protected override async listPaymentMethods(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly PaymentSavedMethod[]> {
    const methods = await this._methods(native, customerId, signal, 'list-methods');
    return methods
      .map((m) => this._methodOf(m, customerId))
      .filter((m): m is PaymentSavedMethod => m !== undefined);
  }

  /** `deletePaymentMethodFromVault`; the customer's id is not needed. */
  protected override async deletePaymentMethod(
    native: HttpClient,
    wire: WireMethodDelete,
    signal: AbortSignal,
  ): Promise<void> {
    await this._call(
      native,
      DELETE_METHOD,
      { input: { paymentMethodId: wire.methodId } },
      signal,
      'delete-method',
    );
  }

  /**
   * With one merchant account every payment of the connection is in its currency (`currency`),
   * so the base checks a capture's or a refund's amount against it without reading the
   * transaction; with `merchantAccounts` the transaction is read for its currency.
   */
  protected override paymentCurrencyOf(
    native: HttpClient,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    return this._accountsOf().size > 1
      ? super.paymentCurrencyOf(native, paymentId, signal)
      : Promise.resolve(this.resolved().currency);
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
   * The merchant accounts of the connection by currency: the default pair first (its id is
   * `undefined` for the gateway's default account), then `merchantAccounts`, given as an object or
   * as the text of the environment (`USD:velo_usd,GBP:velo_gbp`).
   * @throws {DeveloperError} `leyyo.payment.braintree.merchant-accounts` for an entry that is no
   * `currency:id`, a currency that is no ISO 4217 code, an empty id, a currency given twice or the
   * default currency with another account than `merchantAccountId`.
   */
  private _accountsOf(): ReadonlyMap<string, string | undefined> {
    if (this._accounts !== undefined) {
      return this._accounts;
    }
    const { currency, merchantAccountId, merchantAccounts } = this.resolved();
    const accounts = new Map<string, string | undefined>([[currency, merchantAccountId]]);
    const entries: (readonly [string, string])[] =
      typeof merchantAccounts === 'string'
        ? merchantAccounts
            .split(',')
            .map((e) => e.trim())
            .filter((e) => e !== '')
            .map((e) => {
              const match = ACCOUNT_ENTRY.exec(e);
              return [match?.[1]?.trim() ?? '', match?.[2]?.trim() ?? ''] as const;
            })
        : Object.entries(merchantAccounts ?? {});
    for (const [entryCurrency, id] of entries) {
      const isDefault = entryCurrency === currency;
      const isAllowed = isDefault ? id === merchantAccountId : !accounts.has(entryCurrency);
      if (!paymentCurrencyTool.isKnown(entryCurrency) || id === '' || !isAllowed) {
        throw new DeveloperError(
          'leyyo.payment.braintree.merchant-accounts',
          'The merchant accounts of a Braintree connection are one account id per ISO 4217 currency',
          {
            connection: this.name,
            driver: this.tech,
            currency: entryCurrency,
            hint: 'Each entry is a currency and the id of its merchant account; a currency is given once, and the default currency keeps the account of merchantAccountId.',
            fix: 'Give PAYMENT_BRAINTREE_MERCHANT_ACCOUNTS as USD:velo_usd,GBP:velo_gbp (in code { USD: "velo_usd", GBP: "velo_gbp" }), without the currency of PAYMENT_BRAINTREE_CURRENCY.',
          },
        );
      }
      accounts.set(entryCurrency, id);
    }
    return accounts;
  }

  /**
   * The currency of a merchant account against the `currency` it is configured for:
   * `merchantAccountId`, or the merchant's default account when it is missing.
   * @throws {DeveloperError} `leyyo.payment.braintree.unknown-merchant-account`,
   * `leyyo.payment.braintree.currency-mismatch`.
   */
  private async _checkCurrency(
    native: HttpClient,
    currency: string,
    merchantAccountId: string | undefined,
  ): Promise<void> {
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
          fix: `Give PAYMENT_BRAINTREE_CURRENCY=${actual}, or PAYMENT_BRAINTREE_MERCHANT_ACCOUNT_ID (for another currency, the entry of PAYMENT_BRAINTREE_MERCHANT_ACCOUNTS) of an account in ${currency}.`,
        },
      );
    }
  }

  /**
   * One GraphQL call; its errors, which come with a `200`, thrown as the class of their
   * `errorClass` (a processor's decline code as `PaymentDeclinedError`, and an error whose
   * partial data `isDeclined` says so: a failed verification).
   */
  private async _call<T>(
    native: HttpClient,
    query: string,
    variables: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    op: PaymentOperation,
    isDeclined?: (data: T) => boolean,
  ): Promise<T> {
    const { body } = await native.post<BraintreeAnswer<T> | undefined>(
      'graphql',
      { query, variables },
      { signal, retry: false },
    );
    const [error] = body?.errors ?? [];
    if (error !== undefined) {
      const { errorClass, legacyCode } = error.extensions ?? {};
      const partial = body?.data;
      const given =
        (typeof legacyCode === 'string' && DECLINE_CODE.test(legacyCode)) ||
        (partial !== undefined && partial !== null && isDeclined?.(partial) === true)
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
   * Verifies a webhook of Braintree: a form body (`application/x-www-form-urlencoded`) of
   * `bt_signature` and `bt_payload`. The signature
   * is `<public key>|<hex HMAC-SHA1>` (several pairs joined with `&`), keyed with the SHA-1 digest
   * of the private key, over the payload as it came or with a line break added, as Braintree's
   * SDKs check it; only the pair of the connection's public key counts. The payload is base64 XML:
   * a notification of a transaction (`transaction_settled`, `transaction_settlement_declined`,
   * `transaction_disbursed`) gives its payment, status, amount and order id; one of a dispute
   * (`dispute_opened`, `dispute_disputed`, `dispute_under_review`, `dispute_won`, `dispute_lost`,
   * `dispute_accepted`, `dispute_auto_accepted`, `dispute_expired`) gives the dispute's global id
   * and status, its transaction's global id and the disputed amount, never a status of the
   * payment; any other kind (`check`, subscriptions) gives its kind and time only. Braintree signs no time that
   * is checked against `webhookToleranceMs`.
   */
  protected override verifyNotification(
    _native: HttpClient,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const { publicKey, privateKey } = this.resolved();
    if (!(wire.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) {
      this.unverified('content-type');
    }
    const form = new URLSearchParams(wire.text);
    const signature = form.get('bt_signature') ?? this.unverified('no-signature');
    const payload = form.get('bt_payload') ?? this.unverified('no-payload');
    if (!PAYLOAD.test(payload)) {
      this.unverified('payload');
    }
    const given = signature
      .split('&')
      .map((p) => p.split('|'))
      .find(([key, value]) => key === publicKey && value !== undefined)?.[1];
    if (given === undefined) {
      this.unverified('no-matching-key');
    }
    const key = createHash('sha1').update(privateKey, 'utf8').digest();
    const isValid = [payload, `${payload}\n`].some((data) =>
      webhookHmac.isEqual(webhookHmac.hmac('sha1', key, data, 'hex'), given.toLowerCase()),
    );
    if (!isValid) {
      this.unverified('signature');
    }
    const xml = Buffer.from(payload, 'base64').toString('utf8');
    const notification = this._childrenOf(xml, 'notification');
    const kind = notification?.['kind'];
    if (kind === undefined) {
      this.unverified('payload');
    }
    const time = notification?.['timestamp'];
    const occurredAt = time === undefined ? undefined : new Date(time);
    const at =
      occurredAt !== undefined && !Number.isNaN(occurredAt.getTime()) ? { occurredAt } : {};
    const subject = /<subject>([\s\S]*)<\/subject>/.exec(xml)?.[1] ?? '';
    if (Object.hasOwn(DISPUTE_KINDS, kind)) {
      return Promise.resolve([{ type: kind, ...this._disputeEventOf(kind, subject), ...at }]);
    }
    if (!(kind in TRANSACTION_KINDS)) {
      return Promise.resolve([{ type: kind, ...at }]);
    }
    const transaction = this._childrenOf(subject, 'transaction') ?? {};
    const legacyId = transaction['id'];
    const status = transaction['status'];
    const currency = transaction['currency-iso-code'] ?? this.resolved().currency;
    const amount =
      transaction['amount'] === undefined
        ? undefined
        : paymentCurrencyTool.toMinor(transaction['amount'], currency);
    const reference = transaction['order-id'];
    return Promise.resolve([
      {
        type: kind,
        ...(legacyId === undefined ? {} : { paymentId: this._globalId('transaction', legacyId) }),
        status:
          (status === undefined ? undefined : STATUSES[status.toUpperCase()]) ??
          TRANSACTION_KINDS[kind],
        ...(amount === undefined ? {} : { amount: { value: amount, currency } }),
        ...(reference === undefined ? {} : { reference }),
        ...at,
      },
    ]);
  }

  /**
   * What a notification of a dispute tells: the dispute and its transaction by their global ids,
   * where the dispute stands (its `status`, else what the kind says; an open `retrieval` is an
   * inquiry) and the disputed amount (`amount-disputed`, else `amount`).
   */
  private _disputeEventOf(kind: string, subject: string): Partial<PaymentEvent> {
    const dispute = this._childrenOf(subject, 'dispute') ?? {};
    const legacyId = dispute['id'];
    // The first `transaction` below the dispute: `_childrenOf` skips the dispute's own children.
    const transactionId = this._childrenOf(
      /<dispute>([\s\S]*)<\/dispute>/.exec(subject)?.[1] ?? '',
      'transaction',
    )?.['id'];
    const status = (dispute['status'] ?? '').toUpperCase();
    const known = Object.hasOwn(DISPUTE_STATUSES, status) ? status : (DISPUTE_KINDS[kind] ?? '');
    const disputeStatus =
      known === 'OPEN' && dispute['kind'] === 'retrieval' ? 'inquiry' : DISPUTE_STATUSES[known];
    const currency = dispute['currency-iso-code'] ?? this.resolved().currency;
    const decimal = dispute['amount-disputed'] ?? dispute['amount'];
    const amount =
      decimal === undefined ? undefined : paymentCurrencyTool.toMinor(decimal, currency);
    return {
      ...(legacyId === undefined || legacyId === ''
        ? {}
        : { disputeId: this._globalId('dispute', legacyId) }),
      ...(disputeStatus === undefined ? {} : { disputeStatus }),
      ...(transactionId === undefined || transactionId === ''
        ? {}
        : { paymentId: this._globalId('transaction', transactionId) }),
      ...(amount === undefined ? {} : { amount: { value: amount, currency } }),
    };
  }

  /**
   * The global id of the GraphQL API for a legacy id (of a notification, of the Control Panel):
   * the base64 of `<type>_<legacy id>`, without padding.
   */
  private _globalId(type: 'transaction' | 'dispute', legacyId: string): string {
    return Buffer.from(`${type}_${legacyId}`, 'utf8').toString('base64').replace(/=+$/, '');
  }

  /** The dispute an answer gave back, read when it gave none. */
  private _answeredDispute(
    native: HttpClient,
    dispute: BraintreeDispute | null | undefined,
    wire: WireDisputeAnswer,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    const op = 'answer-dispute';
    return this.readBack(op, async () =>
      this._disputeOf(dispute ?? (await this._dispute(native, wire.disputeId, signal, op))),
    );
  }

  /**
   * A dispute of Braintree, read with its evidence.
   * @throws {PaymentNotFoundError} for an id that is no dispute.
   */
  private async _dispute(
    native: HttpClient,
    disputeId: string,
    signal: AbortSignal,
    op: PaymentOperation,
  ): Promise<BraintreeDispute> {
    const data = await this._call<{ node?: BraintreeDispute | null }>(
      native,
      READ_DISPUTE,
      { id: disputeId },
      signal,
      op,
    );
    // A node of another type answers an empty object.
    if (data.node?.id === undefined) {
      throw new PaymentNotFoundError({ connection: this.name, driver: this.tech, op });
    }
    return data.node;
  }

  /**
   * A dispute, mapped: an `OPEN` retrieval is an `inquiry`; `reason` is Braintree's reason
   * (`FRAUD`), else the scheme's code; `respondBy` is `responseDeadline`, else `replyByDate`.
   * @throws {PaymentProviderError} for an answer without an id or a status.
   */
  private _disputeOf(dispute: BraintreeDispute): PaymentDispute {
    const { id, status } = dispute;
    if (id === undefined || typeof status !== 'string') {
      throw new PaymentProviderError({
        connection: this.name,
        driver: this.tech,
        op: 'get-dispute',
      });
    }
    const mapped =
      status === 'OPEN' && dispute.type === 'RETRIEVAL'
        ? 'inquiry'
        : (DISPUTE_STATUSES[status] ?? 'under-review');
    const amount = this._moneyOf(dispute.amountDisputed ?? undefined);
    const reason = dispute.processorResponse?.reason ?? dispute.processorResponse?.reasonCode;
    const deadline = dispute.responseDeadline ?? dispute.replyByDate;
    const respondBy = typeof deadline === 'string' ? new Date(deadline) : undefined;
    const paymentId = dispute.transaction?.id;
    return {
      id,
      ...(paymentId === undefined ? {} : { paymentId }),
      status: mapped,
      providerStatus: status,
      ...(amount === undefined ? {} : { amount }),
      ...(typeof reason === 'string' ? { reason } : {}),
      ...((mapped === 'needs-response' || mapped === 'inquiry') &&
      respondBy !== undefined &&
      !Number.isNaN(respondBy.getTime())
        ? { respondBy }
        : {}),
    };
  }

  /**
   * The payment methods of a customer in the vault, page by page.
   * @throws {PaymentNotFoundError} for an id that is no customer.
   */
  private async _methods(
    native: HttpClient,
    customerId: string,
    signal: AbortSignal,
    op: PaymentOperation,
  ): Promise<readonly BraintreeMethod[]> {
    const methods: BraintreeMethod[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_METHOD_PAGES; page++) {
      const data = await this._call<BraintreeMethodsAnswer>(
        native,
        METHODS,
        { id: customerId, ...(after === undefined ? {} : { after }) },
        signal,
        op,
      );
      // A node of another type answers an empty object.
      if (data.node?.id === undefined) {
        throw new PaymentNotFoundError({ connection: this.name, driver: this.tech, op });
      }
      const connection = data.node.paymentMethods;
      for (const edge of connection?.edges ?? []) {
        if (edge?.node !== undefined && edge.node !== null) {
          methods.push(edge.node);
        }
      }
      after = connection?.pageInfo?.endCursor ?? undefined;
      if (connection?.pageInfo?.hasNextPage !== true || after === undefined) {
        break;
      }
    }
    return methods;
  }

  /**
   * A payment method of the vault, mapped: its kind by the type of its details, and of a card
   * only the brand (`brandCode` in lowercase with dashes: `visa`, `american-express`), the last
   * four digits and the expiry. `undefined` without an id.
   */
  private _methodOf(method: BraintreeMethod, owner?: string): PaymentSavedMethod | undefined {
    if (method.id === undefined) {
      return undefined;
    }
    const details = method.details ?? {};
    const type = details.__typename ?? '';
    const customerId = method.customer?.id ?? owner;
    const month = Number(details.expirationMonth ?? '');
    const year = Number(details.expirationYear ?? '');
    return {
      id: method.id,
      ...(customerId === undefined ? {} : { customerId }),
      kind: METHOD_KINDS[type] ?? type,
      ...(typeof details.brandCode === 'string'
        ? { brand: details.brandCode.toLowerCase().replaceAll('_', '-') }
        : {}),
      ...(typeof details.last4 === 'string' && /^[0-9]{2,4}$/.test(details.last4)
        ? { last4: details.last4 }
        : {}),
      ...(Number.isInteger(month) && month >= 1 && month <= 12 ? { expiryMonth: month } : {}),
      ...(Number.isInteger(year) && year >= 1000 ? { expiryYear: year } : {}),
    };
  }

  /**
   * The text of the direct children of the first element `name` of an XML document, by their
   * names; nested elements below them are skipped. `undefined` when there is no such element.
   * Braintree's notifications are plain XML without namespaces, CDATA or comments, so a scan of
   * the tags is enough and no parser is needed.
   */
  private _childrenOf(xml: string, name: string): Readonly<Record<string, string>> | undefined {
    const children: Record<string, string> = {};
    let depth = -1;
    let current: string | undefined;
    for (const match of xml.matchAll(XML_TOKEN)) {
      const [, closing, tag, , selfClosing, text] = match;
      if (depth < 0) {
        if (tag === name && closing === '' && selfClosing === '') {
          depth = 0;
        }
        continue;
      }
      if (text !== undefined) {
        if (depth === 1 && current !== undefined) {
          children[current] = (children[current] ?? '') + this._unescape(text);
        }
        continue;
      }
      if (closing === '/') {
        depth--;
        if (depth < 0) {
          return children;
        }
        continue;
      }
      if (selfClosing === '/') {
        continue;
      }
      depth++;
      if (depth === 1 && tag !== undefined) {
        current = tag;
        children[tag] = '';
      }
    }
    return depth < 0 ? undefined : children;
  }

  /** XML text with its entities replaced. */
  private _unescape(text: string): string {
    return text.replace(
      /&(amp|lt|gt|quot|apos);/g,
      (_m, entity: string) => XML_ENTITIES[entity] ?? '',
    );
  }

  /**
   * An amount as Braintree takes it: decimal text, in the currency of one of the connection's
   * merchant accounts.
   * @throws {PaymentInvalidError} `currency` for a currency without a merchant account.
   */
  private _amountFor(amount: WireAmount, op: PaymentOperation): string {
    if (!this._accountsOf().has(amount.currency)) {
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
