import { createHash, createPrivateKey, type KeyObject } from 'node:crypto';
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
  type PaymentRefund,
  type PaymentRefundStatus,
  type PaymentSettings,
  type PaymentStatus,
  type WireCancel,
  type WireCapture,
  type WireCreate,
  type WireDisputeAnswer,
  type WireNotification,
  type WireRefund,
  type PaymentTransport,
} from '@leyyo/payment';
import {
  HttpClient,
  HttpClientCanceledError,
  HttpClientNetworkError,
  HttpClientTimeoutError,
  type HttpMethod,
} from '@leyyo/http';
import {
  PAYMENT_AMAZONPAY_HOSTS,
  PaymentAmazonpayConfig,
  type PaymentAmazonpayOptions,
} from './config/amazonpay.config.ts';
import { paymentAmazonpaySigner } from './amazonpay-signer.ts';
import { AmazonpaySns, type AmazonpaySnsMessage } from './amazonpay-sns.ts';

/** The setup of `PaymentAmazonpay`: `.configure(...)`, `.attach()`. */
export class PaymentAmazonpaySetup extends PaymentSetup<
  PaymentAmazonpay,
  PaymentAmazonpayOptions
> {}

/** The client of a connection and what its paths start with. */
export interface PaymentAmazonpayNative {
  /** The client of the API; it signs every request. */
  readonly client: HttpClient;
  /** The start of every path: `v2` for a key id with an environment prefix, else `sandbox/v2` or `live/v2`. */
  readonly prefix: string;
  /** The private key, parsed once. */
  readonly privateKey: KeyObject;
  /** The verifier of the SNS messages of the notifications, with its cache of certificates. */
  readonly sns: AmazonpaySns;
}

/** An amount of Amazon Pay: decimal text and a currency. */
interface AmazonPrice {
  readonly amount?: string;
  readonly currencyCode?: string;
}

/** The state of an object of Amazon Pay. */
interface AmazonStatus {
  readonly state?: string;
  readonly reasonCode?: string | null;
}

/** A Checkout Session, with what the driver reads. */
interface AmazonSession {
  readonly checkoutSessionId?: string;
  readonly webCheckoutDetails?: { readonly amazonPayRedirectUrl?: string | null } | null;
  readonly paymentDetails?: { readonly chargeAmount?: AmazonPrice | null } | null;
  readonly merchantMetadata?: { readonly merchantReferenceId?: string | null } | null;
  readonly statusDetails?: AmazonStatus | null;
  readonly chargeId?: string | null;
}

/** A Charge. */
interface AmazonCharge {
  readonly chargeId?: string;
  readonly chargeAmount?: AmazonPrice | null;
  readonly captureAmount?: AmazonPrice | null;
  readonly refundedAmount?: AmazonPrice | null;
  readonly statusDetails?: AmazonStatus | null;
}

/** A Refund. */
interface AmazonRefund {
  readonly refundId?: string;
  readonly chargeId?: string;
  readonly refundAmount?: AmazonPrice | null;
  readonly statusDetails?: AmazonStatus | null;
}

/** A Dispute (`GET /v2/disputes/{id}`), with what the driver reads. */
interface AmazonDispute {
  readonly disputeId?: string;
  readonly chargeId?: string | null;
  readonly disputeAmount?: AmazonPrice | null;
  readonly filingReason?: string | null;
  readonly merchantResponseDeadline?: string | null;
  readonly statusDetails?: {
    readonly state?: string;
    readonly reasonCode?: string | null;
    readonly resolution?: string | null;
  } | null;
}

/** The message of an instant payment notification, inside the SNS message. */
interface AmazonNotification {
  readonly ObjectType?: string;
  readonly ObjectId?: string;
  readonly NotificationType?: string;
  readonly NotificationId?: string;
}

/** The body of Amazon Pay's errors. */
interface AmazonErrorBody {
  readonly reasonCode?: string;
}

/** A Checkout Session id: a UUID. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A Charge id (`S01-5105180-3221187-C056351`). */
const CHARGE_ID = /^[A-Z0-9]{3}-\d{7}-\d{7}-C\d{6}$/;

/** An idempotency key Amazon Pay takes as it is: 1 to 32 letters and digits. */
const PLAIN_KEY = /^[A-Za-z0-9]{1,32}$/;

/** How a decided dispute (`Resolved`, `Closed`) ended, by its `resolution`. */
const DISPUTE_RESOLUTIONS: Readonly<Record<string, PaymentDisputeStatus>> = {
  BuyerWon: 'lost',
  MerchantWon: 'won',
};

/** The reason code of a dispute that waits for the buyer, not for the merchant. */
const WAITS_FOR_BUYER = 'BuyerAdditionalEvidencesRequired';

/** A timestamp of Amazon Pay in the basic form of ISO 8601 (`20190716T162300Z`). */
const BASIC_TIME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

/** The statuses of a refund. */
const REFUND_STATUSES: Readonly<Record<string, PaymentRefundStatus>> = {
  RefundInitiated: 'pending',
  Refunded: 'succeeded',
  Declined: 'failed',
};

/** The reason codes of errors and their classes, before the HTTP status. */
const ERROR_CLASSES: Readonly<Record<string, PaymentErrorClass>> = {
  InvalidRequestSignature: PaymentAuthenticationError,
  InvalidAuthentication: PaymentAuthenticationError,
  InvalidAuthorizationToken: PaymentAuthenticationError,
  UnauthorizedAccess: PaymentAuthenticationError,
  InvalidAccountStatus: PaymentAuthenticationError,
  ResourceNotFound: PaymentNotFoundError,
  TooManyRequests: PaymentQuotaError,
  DuplicateIdempotencyKey: PaymentConflictError,
  HardDeclined: PaymentDeclinedError,
  SoftDeclined: PaymentDeclinedError,
  ProcessingFailure: PaymentDeclinedError,
  TransactionAmountExceeded: PaymentRejectedError,
  InvalidChargeStatus: PaymentRejectedError,
  InvalidCheckoutSessionStatus: PaymentRejectedError,
  CurrencyMismatch: PaymentRejectedError,
  InternalServerError: PaymentProviderError,
  ServiceUnavailable: PaymentUnavailableError,
};

/**
 * Amazon Pay API v2 through `HttpClient` of `@leyyo/http`, without the SDK: every request signed
 * with `AMZN-PAY-RSASSA-PSS-V2` by the client's request signer. The buyer starts at the Amazon Pay
 * button, which makes the Checkout Session in the browser; `create` takes its id, sets the amount
 * and the result page (`PATCH`) and answers the redirect to Amazon Pay; `capture` completes the
 * session after the buyer came back, or captures an authorized charge; `cancel` and `refund` work
 * on the session's charge. The session's id stays the payment's id. A dispute is read, accepted
 * and contested with a text through the Dispute API. Opening makes no call.
 */
export class PaymentAmazonpay extends PaymentBase<PaymentAmazonpayNative, PaymentAmazonpayOptions> {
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
  ];

  /** The setup of an Amazon Pay connection; `main` without a name. */
  static create(name?: string): PaymentAmazonpaySetup {
    return new PaymentAmazonpaySetup(
      name,
      (settings, n, _library, hooks) => new PaymentAmazonpay(n, settings, hooks),
      PaymentAmazonpayConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentAmazonpayOptions, PaymentAmazonpayOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('amazonpay', name, settings, undefined, hooks);
  }

  /**
   * The signature of the button's payload (`createCheckoutSessionConfig.signature`), with the
   * connection's private key: the application renders the button with it.
   * @throws {PaymentUnavailableError} when the connection is not open.
   */
  signPayload(payload: string): string {
    const { privateKey } = this.getOpenNative('sign-payload');
    return paymentAmazonpaySigner.signPayload(privateKey, payload);
  }

  /**
   * The address the driver calls, for the transport policy of `@leyyo/core` (common-1660): an
   * address given in the options; the default one is the provider's `https` address.
   */
  protected override transportOf(options: PaymentAmazonpayOptions): readonly PaymentTransport[] {
    return [options.baseUrl, options.snsBaseUrl]
      .filter((address) => address !== undefined)
      .map((address) => ({ address }));
  }

  /**
   * Creates the client and its signer; makes no call.
   * @throws {DeveloperError} `leyyo.payment.amazonpay.missing-credentials`,
   * `leyyo.payment.amazonpay.wrong-region`, `leyyo.payment.amazonpay.wrong-key`,
   * `leyyo.payment.amazonpay.wrong-environment`.
   */
  protected open(): Promise<PaymentAmazonpayNative> {
    const { publicKeyId, privateKey, region, isSandbox, baseUrl, snsBaseUrl, callTimeoutMs } =
      this.resolved();
    if (publicKeyId === '' || privateKey === '') {
      throw new DeveloperError(
        'leyyo.payment.amazonpay.missing-credentials',
        'An Amazon Pay connection needs the public key id and the private key',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'Amazon Pay signs every request with the private key of a key pair; its public key id names the pair.',
          fix: 'Create a key pair in Integration Central of Seller Central and give PAYMENT_AMAZONPAY_PUBLIC_KEY_ID and PAYMENT_AMAZONPAY_PRIVATE_KEY (PEM).',
        },
      );
    }
    const regionHost = PAYMENT_AMAZONPAY_HOSTS[region] as string | undefined;
    if (regionHost === undefined) {
      throw new DeveloperError(
        'leyyo.payment.amazonpay.wrong-region',
        'The region of an Amazon Pay connection is na, eu or jp',
        {
          connection: this.name,
          driver: this.tech,
          region,
          hint: "Requests sent to another region than the account's are declined.",
          fix: 'Give PAYMENT_AMAZONPAY_REGION=na (US), eu (EU and UK) or jp.',
        },
      );
    }
    const key = this._keyOf(privateKey);
    const prefix = this._prefixOf(publicKeyId, isSandbox);
    const base = (baseUrl ?? `https://${regionHost}`).replace(/\/+$/, '');
    const host = new URL(base).host;
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    // SNS is fetched without a signature. Only the last client is kept: the host comes from a
    // notification that is not verified yet, and a certificate is fetched once.
    let snsClient: HttpClient | undefined;
    const fetchText = async (url: URL): Promise<string | undefined> => {
      if (snsClient?.baseUrl !== url.origin) {
        snsClient = new HttpClient({
          ...this.insecureOption(),
          name: 'amazonpay-sns',
          baseUrl: url.origin,
          shouldSendCorrelationId: false,
          shouldPropagate: false,
          ...(timeoutMs === 0 ? {} : { timeoutMs }),
        });
      }
      try {
        const { body } = await snsClient.get(url.pathname, {
          query: Object.fromEntries(url.searchParams),
          retry: false,
        });
        return typeof body === 'string' ? body : Buffer.from(body as Uint8Array).toString('utf8');
      } catch (e) {
        this._snsFailure(e);
        return;
      }
    };
    return Promise.resolve({
      prefix,
      privateKey: key,
      sns: new AmazonpaySns(
        fetchText,
        snsBaseUrl,
        () =>
          new PaymentProviderError({
            connection: this.name,
            driver: this.tech,
            op: 'verify',
            reason: 'certificate-fetch',
          }),
      ),
      client: new HttpClient({
        ...this.insecureOption(),
        name: 'amazonpay',
        baseUrl: base,
        // A third party: no correlation id, no baggage; only its own signature.
        shouldSendCorrelationId: false,
        shouldPropagate: false,
        signer: paymentAmazonpaySigner.signer(() => ({
          publicKeyId,
          privateKey: key,
          region,
          host,
        })),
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
   * Sets the amount, the result page and the order on the Checkout Session the button made
   * (`paymentMethod`, its id) and answers the redirect to Amazon Pay (`requires-action`).
   * @throws {PaymentInvalidError} `payment-method` without a session id, `return-url` without the
   * result page.
   */
  protected override async createPayment(
    native: PaymentAmazonpayNative,
    wire: WireCreate,
    signal: AbortSignal,
  ): Promise<Payment> {
    const id = wire.paymentMethod;
    if (id === undefined || !SESSION_ID.test(id)) {
      this.refuse('create', 'payment-method');
    }
    if (wire.returnUrl === undefined) {
      this.refuse('create', 'return-url');
    }
    const custom = wire.metadata === undefined ? undefined : JSON.stringify(wire.metadata);
    if (custom !== undefined && custom.length > 4096) {
      this.refuse('create', 'metadata');
    }
    const body = {
      webCheckoutDetails: {
        checkoutResultReturnUrl: wire.returnUrl,
        ...(wire.cancelUrl === undefined ? {} : { checkoutCancelUrl: wire.cancelUrl }),
      },
      paymentDetails: {
        paymentIntent: wire.capture === 'manual' ? 'Authorize' : 'AuthorizeWithCapture',
        canHandlePendingAuthorization: false,
        chargeAmount: this._priceOf(wire.amount.decimal, wire.amount.currency),
      },
      merchantMetadata: {
        merchantReferenceId: wire.reference,
        ...(wire.description === undefined ? {} : { noteToBuyer: wire.description.slice(0, 255) }),
        ...(custom === undefined ? {} : { customInformation: custom }),
      },
    };
    const session = await this._call<AmazonSession>(
      native,
      'PATCH',
      `checkoutSessions/${id}`,
      signal,
      body,
    );
    return this._sessionOf(session, id, 'create');
  }

  /**
   * A payment by its Checkout Session's id (its charge once the session is complete, with the
   * session's id), or by a charge's id.
   */
  protected override async readPayment(
    native: PaymentAmazonpayNative,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<Payment> {
    if (CHARGE_ID.test(paymentId)) {
      return this._chargeOf(await this._charge(native, paymentId, signal), paymentId, 'get');
    }
    const session = await this._session(native, this._sessionIdOf(paymentId, 'get'), signal);
    if (session.chargeId !== undefined && session.chargeId !== null) {
      const charge = await this._charge(native, session.chargeId, signal);
      return this._chargeOf(charge, paymentId, 'get', session);
    }
    return this._sessionOf(session, paymentId, 'get');
  }

  /**
   * Completes an open Checkout Session after the buyer came back (`complete`, with its amount),
   * or captures the authorized charge of a payment (`charges/{id}/capture`), all of what was
   * authorized or a part.
   */
  protected override async capturePayment(
    native: PaymentAmazonpayNative,
    wire: WireCapture,
    signal: AbortSignal,
  ): Promise<Payment> {
    const key = this._keyFor(wire.idempotencyKey);
    if (CHARGE_ID.test(wire.paymentId)) {
      return this._captureCharge(native, wire.paymentId, wire, key, signal, wire.paymentId);
    }
    const id = this._sessionIdOf(wire.paymentId, 'capture');
    const session = await this.readFirst('capture', () => this._session(native, id, signal));
    if (session.chargeId !== undefined && session.chargeId !== null) {
      const { chargeId } = session;
      const made = await this.readFirst('capture', () => this._charge(native, chargeId, signal));
      if (this._isCaptured(made, wire)) {
        // Asked again after its answer was lost: Amazon Pay would refuse a second capture.
        return this.readFirst('capture', () =>
          Promise.resolve(this._chargeOf(made, id, 'capture', session)),
        );
      }
      return this._captureCharge(native, chargeId, wire, key, signal, id, made);
    }
    const chargeAmount =
      wire.amount === undefined
        ? session.paymentDetails?.chargeAmount
        : this._priceOf(wire.amount.decimal, wire.amount.currency);
    if (chargeAmount === undefined || chargeAmount === null) {
      throw this.notSent(
        new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'capture' }),
        'capture',
      );
    }
    const completed = await this._call<AmazonSession>(
      native,
      'POST',
      `checkoutSessions/${id}/complete`,
      signal,
      { chargeAmount },
      key,
    );
    if (completed.chargeId === undefined || completed.chargeId === null) {
      return this._sessionOf(completed, id, 'capture');
    }
    const { chargeId } = completed;
    return this.readBack('capture', async () =>
      this._chargeOf(await this._charge(native, chargeId, signal), id, 'capture', completed),
    );
  }

  /** Cancels the authorized charge of a payment (`DELETE charges/{id}/cancel`). */
  protected override async cancelPayment(
    native: PaymentAmazonpayNative,
    wire: WireCancel,
    signal: AbortSignal,
  ): Promise<Payment> {
    const chargeId = await this._chargeIdOf(native, wire.paymentId, 'cancel', signal);
    const charge = await this._call<AmazonCharge>(
      native,
      'DELETE',
      `charges/${chargeId}/cancel`,
      signal,
      { cancellationReason: 'Canceled by the merchant' },
    );
    return this._chargeOf(charge, wire.paymentId, 'cancel');
  }

  /**
   * A refund of the payment's charge (`refunds`); without an amount, what was captured and not
   * refunded yet, read first. Refunds are asynchronous: `RefundInitiated` is `pending`.
   */
  protected override async refundPayment(
    native: PaymentAmazonpayNative,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund> {
    const chargeId = await this._chargeIdOf(native, wire.paymentId, 'refund', signal);
    let refundAmount: AmazonPrice;
    if (wire.amount === undefined) {
      const charge = await this.readFirst('refund', () => this._charge(native, chargeId, signal));
      const captured = this._moneyOf(charge.captureAmount);
      const refunded = this._moneyOf(charge.refundedAmount);
      if (captured === undefined) {
        throw this.notSent(
          new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' }),
          'refund',
        );
      }
      if (captured.value === 0) {
        throw this.notCaptured();
      }
      const rest = captured.value - (refunded?.value ?? 0);
      if (rest <= 0) {
        // Amazon Pay lists no refunds of a charge, so the one of this key cannot be looked up.
        throw this.nothingLeft(
          wire,
          new PaymentRejectedError({
            connection: this.name,
            driver: this.tech,
            op: 'refund',
            reason: 'refunded',
          }),
        );
      }
      refundAmount = {
        amount: paymentCurrencyTool.toDecimal(rest, captured.currency),
        currencyCode: captured.currency,
      };
    } else {
      refundAmount = this._priceOf(wire.amount.decimal, wire.amount.currency);
    }
    const refund = await this._call<AmazonRefund>(
      native,
      'POST',
      'refunds',
      signal,
      { chargeId, refundAmount },
      this._keyFor(wire.idempotencyKey),
    );
    const amount = this._moneyOf(refund.refundAmount);
    const state = refund.statusDetails?.state;
    if (refund.refundId === undefined || amount === undefined || state === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'refund' });
    }
    return {
      id: refund.refundId,
      paymentId: wire.paymentId,
      status: REFUND_STATUSES[state] ?? 'pending',
      providerStatus: state,
      amount,
    };
  }

  /**
   * Verifies an instant payment notification: Amazon Pay sends them through Amazon SNS, so the
   * body is an SNS message, checked by its signature and the certificate of its `SigningCertURL`
   * (an SNS host only, cached), and by its topic when `snsTopicArns` is given. A subscription
   * confirmation is answered by fetching its `SubscribeURL`. A notification names an object of
   * Amazon Pay (`ObjectType`, `ObjectId`); the event is built from the object read from Amazon
   * Pay's API (`get` of a charge or a Checkout Session, the refund), never from the message, so a
   * notification only says that something changed.
   */
  protected override async verifyNotification(
    native: PaymentAmazonpayNative,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    const parsed = native.sns.parse(wire.text);
    if (typeof parsed === 'string') {
      this.unverified(parsed);
    }
    // SNS names the type in a header too; a body posted without it did not come from SNS.
    if (wire.headers['x-amz-sns-message-type'] !== parsed.Type) {
      this.unverified('message-type');
    }
    const { snsTopicArns, callTimeoutMs } = this.resolved();
    const topics = (snsTopicArns ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter((t) => t !== '');
    if (topics.length > 0 && !topics.includes(parsed.TopicArn)) {
      this.unverified('topic');
    }
    const refused = await native.sns.check(parsed);
    if (refused !== undefined) {
      this.unverified(refused);
    }
    if (parsed.Type === 'SubscriptionConfirmation') {
      if (!(await native.sns.confirm(parsed))) {
        this.unverified('subscribe-url');
      }
      return [{ id: parsed.MessageId, type: parsed.Type }];
    }
    if (parsed.Type !== 'Notification') {
      return [{ id: parsed.MessageId, type: parsed.Type }];
    }
    const timeoutMs = callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    const signal = timeoutMs === 0 ? new AbortController().signal : AbortSignal.timeout(timeoutMs);
    return [await this._eventOf(native, parsed, signal)];
  }

  /** `GET /v2/disputes/{id}`. */
  protected override async readDispute(
    native: PaymentAmazonpayNative,
    disputeId: string,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    return this._disputeOf(await this._readDispute(native, disputeId, signal), 'get-dispute');
  }

  /**
   * `accept` is `PATCH /v2/disputes/{id}` to `Resolved` with the reason `MerchantAcceptedDispute`
   * and the resolution `BuyerWon`, as the state table of Amazon Pay's Dispute API has it;
   * `contest` is `POST /v2/disputes/{id}/contest` with the text as one evidence of the type
   * `Other`, with the idempotency key (a `PATCH` goes without one, as Amazon Pay recommends). The
   * dispute is read after either, so the answer is the dispute as it stands.
   */
  protected override async answerPaymentDispute(
    native: PaymentAmazonpayNative,
    wire: WireDisputeAnswer,
    signal: AbortSignal,
  ): Promise<PaymentDispute> {
    const path = `disputes/${encodeURIComponent(wire.disputeId)}`;
    if (wire.action === 'accept') {
      const body = {
        statusDetails: {
          state: 'Resolved',
          reasonCode: 'MerchantAcceptedDispute',
          resolution: 'BuyerWon',
        },
      };
      // No key on a PATCH, as Amazon Pay recommends.
      await this._call<object>(native, 'PATCH', path, signal, body);
    } else {
      const body = {
        merchantEvidences: [{ evidenceType: 'Other', evidenceText: wire.evidence }],
      };
      const key = this._keyFor(wire.idempotencyKey);
      await this._call<object>(native, 'POST', `${path}/contest`, signal, body, key);
    }
    return this.readBack('answer-dispute', async () =>
      this._disputeOf(await this._readDispute(native, wire.disputeId, signal), 'answer-dispute'),
    );
  }

  protected override errorReasonOf(e: unknown): string | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const { reasonCode } = (e.sensitive['body'] ?? {}) as AmazonErrorBody;
    return reasonCode;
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
    const { reasonCode } = (e.sensitive['body'] ?? {}) as AmazonErrorBody;
    const known = reasonCode === undefined ? undefined : ERROR_CLASSES[reasonCode];
    if (known !== undefined) {
      return known;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  /**
   * A signed request under the connection's prefix.
   * @throws {PaymentProviderError} for an answer that is no object.
   */
  private async _call<T>(
    native: PaymentAmazonpayNative,
    method: HttpMethod,
    path: string,
    signal: AbortSignal,
    body?: object,
    idempotencyKey?: string,
  ): Promise<T> {
    const { body: answer } = await native.client.request<T | undefined>(
      method,
      `${native.prefix}/${path}`,
      {
        ...(body === undefined ? {} : { body }),
        ...(idempotencyKey === undefined
          ? {}
          : { headers: { 'x-amz-pay-idempotency-key': idempotencyKey } }),
        signal,
        retry: false,
      },
    );
    if (typeof answer !== 'object' || answer === null) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op: path });
    }
    return answer;
  }

  /**
   * A failed request to SNS: `undefined` when SNS does not have the file (a 4xx). It says nothing
   * about Amazon Pay, so it never is `PaymentUnavailableError`, which takes an optional connection
   * down: anyone can post a notification that names a certificate.
   * @throws {PaymentProviderError} `certificate-fetch` when SNS could not be reached or failed: a
   * 5xx, so SNS sends a genuine notification again.
   */
  private _snsFailure(e: unknown): undefined {
    if (e instanceof DeveloperError) {
      throw e;
    }
    const status = this.statusOf(e);
    if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return undefined;
    }
    throw PaymentProviderError.from(e, {
      connection: this.name,
      driver: this.tech,
      op: 'verify',
      reason: 'certificate-fetch',
    });
  }

  /**
   * The event of an SNS notification of Amazon Pay, from the object it names, read from the API.
   * @throws {PaymentSignatureError} `payload` for a message that names no object.
   */
  private async _eventOf(
    native: PaymentAmazonpayNative,
    message: AmazonpaySnsMessage,
    signal: AbortSignal,
  ): Promise<PaymentEvent> {
    let ipn: AmazonNotification;
    try {
      ipn = JSON.parse(message.Message) as AmazonNotification;
    } catch {
      this.unverified('payload');
    }
    const { ObjectType: kind, ObjectId: id } = ipn;
    if (typeof kind !== 'string' || typeof id !== 'string') {
      this.unverified('payload');
    }
    const type = `${kind}.${ipn.NotificationType ?? 'STATE_CHANGE'}`;
    const base = { id: ipn.NotificationId ?? message.MessageId, type };
    if (kind === 'CHARGE' || kind === 'CHECKOUT_SESSION') {
      const payment = await this.readPayment(native, id, signal);
      return {
        ...base,
        paymentId: payment.id,
        status: payment.status,
        amount: payment.amount,
        ...(payment.reference === undefined ? {} : { reference: payment.reference }),
      };
    }
    if (kind === 'REFUND') {
      const refund = await this._call<AmazonRefund>(native, 'GET', `refunds/${id}`, signal);
      const amount = this._moneyOf(refund.refundAmount);
      return {
        ...base,
        refundId: refund.refundId ?? id,
        ...(refund.chargeId === undefined ? {} : { paymentId: refund.chargeId }),
        ...(amount === undefined ? {} : { amount }),
      };
    }
    return base;
  }

  /** A Checkout Session. */
  private _session(
    native: PaymentAmazonpayNative,
    id: string,
    signal: AbortSignal,
  ): Promise<AmazonSession> {
    return this._call<AmazonSession>(native, 'GET', `checkoutSessions/${id}`, signal);
  }

  /** A Charge. */
  private _charge(
    native: PaymentAmazonpayNative,
    id: string,
    signal: AbortSignal,
  ): Promise<AmazonCharge> {
    return this._call<AmazonCharge>(native, 'GET', `charges/${id}`, signal);
  }

  /** Captures a charge, all of what was authorized (read first) or a part. */
  private async _captureCharge(
    native: PaymentAmazonpayNative,
    chargeId: string,
    wire: WireCapture,
    key: string,
    signal: AbortSignal,
    paymentId: string,
    known?: AmazonCharge,
  ): Promise<Payment> {
    let captureAmount: AmazonPrice | null | undefined;
    if (wire.amount === undefined) {
      const charge =
        known ?? (await this.readFirst('capture', () => this._charge(native, chargeId, signal)));
      captureAmount = charge.chargeAmount;
    } else {
      captureAmount = this._priceOf(wire.amount.decimal, wire.amount.currency);
    }
    if (captureAmount === undefined || captureAmount === null) {
      throw this.notSent(
        new PaymentProviderError({ connection: this.name, driver: this.tech, op: 'capture' }),
        'capture',
      );
    }
    const charge = await this._call<AmazonCharge>(
      native,
      'POST',
      `charges/${chargeId}/capture`,
      signal,
      { captureAmount },
      key,
    );
    return this._chargeOf(charge, paymentId, 'capture');
  }

  /** Whether a charge is captured already as asked: all of it, or of the same amount. */
  private _isCaptured(charge: AmazonCharge, wire: WireCapture): boolean {
    if (charge.statusDetails?.state !== 'Captured') {
      return false;
    }
    const captured = this._moneyOf(charge.captureAmount);
    return wire.amount === undefined || captured?.value === wire.amount.value;
  }

  /**
   * The charge of a payment: the id itself, or the charge of a complete session.
   * @throws {PaymentRejectedError} `no-charge` for a session that has none yet.
   */
  private async _chargeIdOf(
    native: PaymentAmazonpayNative,
    id: string,
    op: 'cancel' | 'refund',
    signal: AbortSignal,
  ): Promise<string> {
    if (CHARGE_ID.test(id)) {
      return id;
    }
    const sessionId = this._sessionIdOf(id, op);
    const session = await this.readFirst(op, () => this._session(native, sessionId, signal));
    if (session.chargeId === undefined || session.chargeId === null) {
      throw new PaymentRejectedError({
        connection: this.name,
        driver: this.tech,
        op,
        reason: 'no-charge',
      });
    }
    return session.chargeId;
  }

  /**
   * A Checkout Session's id.
   * @throws {PaymentInvalidError} `payment-id` for an id that is neither a session's nor a charge's.
   */
  private _sessionIdOf(id: string, op: 'get' | 'capture' | 'cancel' | 'refund'): string {
    if (!SESSION_ID.test(id)) {
      this.refuse(op, 'payment-id');
    }
    return id;
  }

  private _readDispute(
    native: PaymentAmazonpayNative,
    disputeId: string,
    signal: AbortSignal,
  ): Promise<AmazonDispute> {
    return this._call<AmazonDispute>(
      native,
      'GET',
      `disputes/${encodeURIComponent(disputeId)}`,
      signal,
    );
  }

  /**
   * A dispute, mapped from its state: `ActionRequired` waits for the merchant (`needs-response`)
   * unless its reason says it waits for the buyer; `UnderReview` is `under-review`; a decided one
   * (`Resolved`, `Closed`) is `lost` when the buyer won and `won` when the merchant did. Anything
   * else (the resolution `NoFault`, a state the driver does not know) is `under-review`.
   * @throws {PaymentProviderError} for an answer without an id or a state.
   */
  private _disputeOf(dispute: AmazonDispute, op: string): PaymentDispute {
    const { disputeId: id, statusDetails: details } = dispute;
    const state = details?.state;
    if (typeof id !== 'string' || typeof state !== 'string') {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op });
    }
    const status = this._disputeStatusOf(state, details?.reasonCode, details?.resolution);
    const amount = this._moneyOf(dispute.disputeAmount);
    const due =
      status === 'needs-response' ? this._timeOf(dispute.merchantResponseDeadline) : undefined;
    return {
      id,
      ...(typeof dispute.chargeId === 'string' ? { paymentId: dispute.chargeId } : {}),
      status,
      providerStatus: state,
      ...(amount === undefined ? {} : { amount }),
      ...(typeof dispute.filingReason === 'string' ? { reason: dispute.filingReason } : {}),
      ...(due === undefined ? {} : { respondBy: due }),
    };
  }

  /** Where a dispute stands, from its state, its reason code and its resolution. */
  private _disputeStatusOf(
    state: string,
    reasonCode: string | null | undefined,
    resolution: string | null | undefined,
  ): PaymentDisputeStatus {
    if (state === 'ActionRequired') {
      return reasonCode === WAITS_FOR_BUYER ? 'under-review' : 'needs-response';
    }
    if (state === 'Resolved' || state === 'Closed') {
      return DISPUTE_RESOLUTIONS[resolution ?? ''] ?? 'under-review';
    }
    return 'under-review';
  }

  /** A timestamp of Amazon Pay, in the basic or the extended form; `undefined` when unreadable. */
  private _timeOf(text: string | null | undefined): Date | undefined {
    if (typeof text !== 'string') {
      return undefined;
    }
    const basic = BASIC_TIME.exec(text);
    const time = new Date(
      basic === null
        ? text
        : `${basic[1] ?? ''}-${basic[2] ?? ''}-${basic[3] ?? ''}T${basic[4] ?? ''}:${basic[5] ?? ''}:${basic[6] ?? ''}Z`,
    );
    return Number.isNaN(time.getTime()) ? undefined : time;
  }

  /**
   * The key Amazon Pay takes: the call's own when it is 1 to 32 letters and digits, else the first
   * 32 hex digits of its SHA-256, so a repeated call with the same key sends the same one.
   */
  private _keyFor(idempotencyKey: string): string {
    return PLAIN_KEY.test(idempotencyKey)
      ? idempotencyKey
      : createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32);
  }

  /** An amount as Amazon Pay writes it. */
  private _priceOf(decimal: string, currency: string): AmazonPrice {
    return { amount: decimal, currencyCode: currency };
  }

  /** An amount of Amazon Pay in minor units; `undefined` when it cannot be read. */
  private _moneyOf(price: AmazonPrice | null | undefined): PaymentAmount | undefined {
    const { amount, currencyCode } = price ?? {};
    if (typeof amount !== 'string' || typeof currencyCode !== 'string') {
      return undefined;
    }
    const value = paymentCurrencyTool.toMinor(amount, currencyCode);
    return value === undefined ? undefined : { value, currency: currencyCode };
  }

  /**
   * A Checkout Session not complete, mapped: `Open` waits for the buyer (the redirect once Amazon
   * Pay gives it), `Canceled` is `expired` for `Expired`, `failed` for a decline, else `canceled`.
   * @throws {PaymentProviderError} for an answer without a state or an amount.
   */
  private _sessionOf(session: AmazonSession, id: string, op: string): Payment {
    const amount = this._moneyOf(session.paymentDetails?.chargeAmount);
    const state = session.statusDetails?.state;
    if (amount === undefined || state === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op });
    }
    const reason = session.statusDetails?.reasonCode ?? undefined;
    const url = session.webCheckoutDetails?.amazonPayRedirectUrl ?? undefined;
    const reference = session.merchantMetadata?.merchantReferenceId ?? undefined;
    let status: PaymentStatus;
    switch (state) {
      case 'Open':
        status = 'requires-action';
        break;
      case 'Completed':
        status = 'pending';
        break;
      default:
        status =
          reason === 'Expired'
            ? 'expired'
            : reason === 'Declined' || reason === 'HardDeclined'
              ? 'failed'
              : 'canceled';
    }
    return {
      id,
      status,
      providerStatus: reason === undefined ? state : `${state}/${reason}`,
      amount,
      ...(reference === undefined ? {} : { reference }),
      ...(status === 'requires-action' && url !== undefined
        ? { action: { kind: 'redirect' as const, url } }
        : {}),
      ...(status === 'failed' && reason !== undefined ? { failure: reason } : {}),
    };
  }

  /**
   * A charge, mapped (`Authorized` is `authorized`, `Captured` `succeeded` or refunded, the
   * `...Initiated` states `pending`, `Declined` `failed`, `Canceled` `expired` for
   * `ExpiredUnused`, else `canceled`), under the id the caller asked with.
   * @throws {PaymentProviderError} for an answer without a state or an amount.
   */
  private _chargeOf(
    charge: AmazonCharge,
    id: string,
    op: string,
    session?: AmazonSession,
  ): Payment {
    const amount = this._moneyOf(charge.chargeAmount);
    const state = charge.statusDetails?.state;
    if (amount === undefined || state === undefined) {
      throw new PaymentProviderError({ connection: this.name, driver: this.tech, op });
    }
    const reason = charge.statusDetails?.reasonCode ?? undefined;
    const captured = this._moneyOf(charge.captureAmount);
    const refunded = this._moneyOf(charge.refundedAmount);
    const reference = session?.merchantMetadata?.merchantReferenceId ?? undefined;
    let status: PaymentStatus;
    switch (state) {
      case 'Authorized':
        status = 'authorized';
        break;
      case 'Captured':
        status =
          refunded === undefined || refunded.value === 0
            ? 'succeeded'
            : refunded.value >= (captured?.value ?? amount.value)
              ? 'refunded'
              : 'partially-refunded';
        break;
      case 'Declined':
        status = 'failed';
        break;
      case 'Canceled':
        status = reason === 'ExpiredUnused' ? 'expired' : 'canceled';
        break;
      default:
        status = 'pending';
    }
    return {
      id,
      status,
      providerStatus: reason === undefined ? state : `${state}/${reason}`,
      amount,
      ...(captured === undefined || captured.value === 0 ? {} : { capturedAmount: captured }),
      ...(refunded === undefined || refunded.value === 0 ? {} : { refundedAmount: refunded }),
      ...(reference === undefined ? {} : { reference }),
      ...(status === 'failed' && reason !== undefined ? { failure: reason } : {}),
    };
  }

  /**
   * The private key, parsed.
   * @throws {DeveloperError} `leyyo.payment.amazonpay.wrong-key` for one that is no RSA private key.
   */
  private _keyOf(pem: string): KeyObject {
    try {
      const key = createPrivateKey(pem);
      if (key.asymmetricKeyType === 'rsa') {
        return key;
      }
    } catch {
      // Answered below.
    }
    throw new DeveloperError(
      'leyyo.payment.amazonpay.wrong-key',
      'The private key of an Amazon Pay connection is no RSA private key in PEM',
      {
        connection: this.name,
        driver: this.tech,
        hint: 'Amazon Pay signs with RSASSA-PSS; its key pairs are RSA 2048.',
        fix: 'Give PAYMENT_AMAZONPAY_PRIVATE_KEY as the PEM file Integration Central gave (-----BEGIN PRIVATE KEY----- ...).',
      },
    );
  }

  /**
   * The start of every path: `v2` for a key id with an environment prefix, else the environment.
   * @throws {DeveloperError} `leyyo.payment.amazonpay.wrong-environment` for a prefixed key id and
   * an `isSandbox` that contradicts it.
   */
  private _prefixOf(publicKeyId: string, isSandbox: boolean | undefined): string {
    const upper = publicKeyId.toUpperCase();
    const prefixed = upper.startsWith('SANDBOX-')
      ? true
      : upper.startsWith('LIVE-')
        ? false
        : undefined;
    if (prefixed === undefined) {
      return `${isSandbox === true ? 'sandbox' : 'live'}/v2`;
    }
    if (isSandbox !== undefined && isSandbox !== prefixed) {
      throw new DeveloperError(
        'leyyo.payment.amazonpay.wrong-environment',
        'The public key id of an Amazon Pay connection names another environment than isSandbox',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'A public key id with SANDBOX- or LIVE- chooses its environment itself.',
          fix: 'Leave PAYMENT_AMAZONPAY_IS_SANDBOX out, or give the key id of the environment you want.',
        },
      );
    }
    return 'v2';
  }
}
