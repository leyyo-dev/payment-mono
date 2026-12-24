import { randomUUID } from 'node:crypto';
import {
  BaseError,
  config,
  type ConnectionDirection,
  connections,
  DeveloperError,
  logger,
  networkErrors,
  sourceHookTool,
  sourceSettings,
  transportPolicy,
  type TransportInsecure,
  type TransportTls,
  type HookSet,
  type SourceSettings,
} from '@leyyo/core';
import type {
  Payment,
  PaymentCheckout,
  PaymentDispute,
  PaymentEvent,
  PaymentRefund,
  PaymentSavedCustomer,
  PaymentSavedMethod,
} from './answer.ts';
import { PaymentAuthenticationError } from './payment-authentication.error.ts';
import { PaymentConflictError } from './payment-conflict.error.ts';
import { PaymentCurrencyMismatchError } from './payment-currency-mismatch.error.ts';
import { PaymentDeclinedError } from './payment-declined.error.ts';
import { PaymentInvalidError } from './payment-invalid.error.ts';
import { PaymentNotFoundError } from './payment-not-found.error.ts';
import { PaymentOutcomeUnknownError } from './payment-outcome-unknown.error.ts';
import { PaymentProviderError } from './payment-provider.error.ts';
import { PaymentQuotaError } from './payment-quota.error.ts';
import { PaymentRejectedError } from './payment-rejected.error.ts';
import { PaymentSignatureError } from './payment-signature.error.ts';
import { PaymentTimeoutError } from './payment-timeout.error.ts';
import { PaymentUnavailableError } from './payment-unavailable.error.ts';
import { PaymentUnsupportedError } from './payment-unsupported.error.ts';
import type { PaymentConnectionScope } from './payment-connection-scope.ts';
import type { PaymentFeature } from './payment-feature.ts';
import { PaymentConfig } from './config/payment.config.ts';
import { paymentHooks, type PaymentHook } from './hooks.ts';
import { paymentMetrics, type PaymentOperation, type PaymentOutcome } from './metrics.ts';
import type {
  PaymentCancelRequest,
  PaymentCaptureRequest,
  PaymentCheckoutRequest,
  PaymentCreateRequest,
  PaymentCustomerSaveRequest,
  PaymentDisputeAnswerRequest,
  PaymentMethodDeleteRequest,
  PaymentMethodSaveRequest,
  PaymentNotification,
  PaymentNotificationAnswer,
  PaymentRefundRequest,
  PaymentSplitReleaseRequest,
  WireCancel,
  WireCapture,
  WireCheckout,
  WireCreate,
  WireCustomerSave,
  WireDisputeAnswer,
  WireMethodDelete,
  WireMethodSave,
  WireNotification,
  WireRefund,
  WireSplit,
  WireSplitRelease,
} from './request.ts';
import { wireBuilder } from './wire-builder.ts';

/** One of the error classes a driver maps the errors of its library to. */
export type PaymentErrorClass =
  | typeof PaymentUnavailableError
  | typeof PaymentAuthenticationError
  | typeof PaymentQuotaError
  | typeof PaymentTimeoutError
  | typeof PaymentOutcomeUnknownError
  | typeof PaymentInvalidError
  | typeof PaymentCurrencyMismatchError
  | typeof PaymentDeclinedError
  | typeof PaymentRejectedError
  | typeof PaymentConflictError
  | typeof PaymentNotFoundError
  | typeof PaymentSignatureError
  | typeof PaymentUnsupportedError
  | typeof PaymentProviderError;

const log = logger.named('leyyo.payment.PaymentBase');

/** The error classes of the package, with the outcome of an operation that failed with each. */
const OUTCOMES: readonly (readonly [PaymentErrorClass, PaymentOutcome])[] = [
  [PaymentInvalidError, 'invalid'],
  [PaymentUnsupportedError, 'unsupported'],
  [PaymentCurrencyMismatchError, 'currency-mismatch'],
  [PaymentDeclinedError, 'declined'],
  [PaymentRejectedError, 'rejected'],
  [PaymentConflictError, 'conflict'],
  [PaymentNotFoundError, 'not-found'],
  [PaymentSignatureError, 'signature'],
  [PaymentQuotaError, 'quota'],
  [PaymentTimeoutError, 'timeout'],
  [PaymentOutcomeUnknownError, 'outcome-unknown'],
  [PaymentUnavailableError, 'unavailable'],
  [PaymentAuthenticationError, 'authentication'],
  [PaymentProviderError, 'error'],
];

/**
 * The classes that say nothing about the provider's health: a wrong request, a missing feature, a
 * currency that is not the payment's or a forged notification never reach the connection's state.
 */
const UNREPORTED: readonly PaymentErrorClass[] = [
  PaymentInvalidError,
  PaymentUnsupportedError,
  PaymentCurrencyMismatchError,
  PaymentSignatureError,
];

/** The operations that change something and carry an idempotency key. */
const KEYED: readonly PaymentOperation[] = [
  'create',
  'checkout',
  'capture',
  'cancel',
  'refund',
  'answer-dispute',
  'save-customer',
  'save-method',
  'release-split',
  'hold-split',
];

/**
 * The operations that change something: the keyed ones and the deletes, which are safe to repeat
 * by themselves. A failure of the provider's side on one of them leaves its outcome unknown.
 */
const CHANGING: readonly PaymentOperation[] = [...KEYED, 'delete-customer', 'delete-method'];

/**
 * The network codes of a connection that broke once it was made: reset, aborted or closed by the
 * other side, a broken pipe, a socket that timed out. The request may have reached the provider.
 * Any other failure (no address, no route, refused, no connection in time, a TLS failure, a port
 * `fetch` refuses) happened before it was sent.
 */
const MAYBE_SENT: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
]);

/**
 * The statuses of an answer that the provider failed on its side after it may have done the work
 * (an internal error, a bad gateway or an overloaded server in front of it): on an operation that
 * changes something they are `PaymentOutcomeUnknownError`, whatever class the driver gave.
 */
const MAYBE_DONE: ReadonlySet<number> = new Set([500, 502, 503]);

/** The error classes of HTTP statuses a payment API answers, for `classOfStatus`. */
const STATUSES: Readonly<Record<number, PaymentErrorClass>> = {
  400: PaymentRejectedError,
  401: PaymentAuthenticationError,
  402: PaymentDeclinedError,
  403: PaymentAuthenticationError,
  404: PaymentNotFoundError,
  408: PaymentTimeoutError,
  409: PaymentConflictError,
  422: PaymentRejectedError,
  429: PaymentQuotaError,
  502: PaymentUnavailableError,
  503: PaymentUnavailableError,
  504: PaymentTimeoutError,
};

/** The name of a payment connection created without one. */
export const PAYMENT_DEFAULT_NAME = 'main';

/** How long an operation may take when the options give no `callTimeoutMs`: 1 minute. */
export const PAYMENT_CALL_TIMEOUT_MS = 60_000;

/** How old a signed notification may be when the options give no `webhookToleranceMs`: 5 minutes. */
export const PAYMENT_WEBHOOK_TOLERANCE_MS = 300_000;

/**
 * The options every driver shares; a driver's options extend them. `0` turns a limit off.
 */
export interface PaymentOptions {
  /** How long connecting may take; the driver's default when missing (its README lists it). */
  readonly connectTimeoutMs?: number | undefined;
  /**
   * How long one operation may take, the provider's answer included: `PAYMENT_CALL_TIMEOUT_MS`
   * when missing, `0` for no limit. An operation that runs out of it fails with
   * `PaymentTimeoutError`; the provider may still have done it.
   */
  readonly callTimeoutMs?: number | undefined;
  /**
   * How far the timestamp of a signed notification may be from now, either way:
   * `PAYMENT_WEBHOOK_TOLERANCE_MS` when missing. Only for providers that sign a timestamp.
   */
  readonly webhookToleranceMs?: number | undefined;
  /**
   * Whether the connection opens at start. Off by default (on for the memory driver): it opens on
   * its first operation (or `verify` of a notification), so its client is made only then, and a
   * wrong secret shows there. Its config is still read and checked at start. `PAYMENT_EAGER` wins
   * over it.
   */
  readonly eager?: boolean | undefined;
  /**
   * How long the client of the connection lives: `process` (default), one client for the process;
   * `request`, one client per request, only on a driver that runs per request
   * (`connectionScopes`), else a developer error (`leyyo.payment.unsupported-scope`). Given in code
   * only: no driver config reads it, as it follows the runtime, not the deployment.
   * It never opens at start: with `eager: true` or `PAYMENT_EAGER=true` the request scope is a
   * developer error (`leyyo.payment.eager-request`).
   */
  readonly connectionScope?: PaymentConnectionScope | undefined;
  /**
   * The exception of the connection from the transport policy of `@leyyo/core` (`transportPolicy`,
   * common-1660): an address of the driver that leaves the machine without verified TLS (an
   * `http://` base URL or endpoint off loopback) is refused at attach, or at start for a config,
   * unless the connection has `insecure: { reason }` (`PAYMENT_<DRIVER>_INSECURE_REASON`). The
   * reason is required in `staging` and `production`; every exception is warned about once and
   * listed in the health output (`transport-exceptions`).
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * An address a driver opens, as it reports it to the transport policy of `@leyyo/core`
 * (`transportOf`).
 */
export interface PaymentTransport {
  /** The URL or `host[:port]` the driver connects to, after its defaults. */
  readonly address: string;
  /**
   * How it is protected as the driver opens it; read from the scheme when missing: `https:` (and
   * `wss:`) is `verified`, anything else `none`.
   */
  readonly tls?: TransportTls | undefined;
  /** Whether it carries credentials (a key, a token, a signature); `true` when missing. */
  readonly hasCredentials?: boolean | undefined;
}

/**
 * Where a connection takes its settings from, given by its setup: the options themselves, or the
 * config section to read them from at bootstrap (`SourceSettings` of `@leyyo/core`).
 */
export type PaymentSettings<O extends object, C extends object> = SourceSettings<O, C>;

/**
 * What only the packages of leyyo use of a connection (`nam.1.6`).
 * @internal
 */
export interface PaymentBaseLeyyo<O> {
  /** The options of the connection, read from its config on the first call (after the load). */
  options(): O;
  /** What `.native(...)` gave the driver; `undefined` without it. */
  readonly library: unknown;
  /**
   * Whether the connection opens at start: `PAYMENT_EAGER`, else its own `eager`. Reads its
   * options (after the config load).
   */
  isEager(): boolean;
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** The scopes of a driver that opens one client for the process. */
const PROCESS_SCOPE: readonly PaymentConnectionScope[] = Object.freeze(['process']);

/** The feature each operation needs. */
const NEEDS: Readonly<Record<PaymentOperation, PaymentFeature>> = {
  create: 'create',
  checkout: 'checkout',
  get: 'get',
  capture: 'capture',
  cancel: 'cancel',
  refund: 'refund',
  verify: 'verify',
  'get-dispute': 'get-dispute',
  'answer-dispute': 'answer-dispute',
  'save-customer': 'saved-customers',
  'delete-customer': 'saved-customers',
  'save-method': 'saved-methods',
  'list-methods': 'saved-methods',
  'delete-method': 'saved-methods',
  'release-split': 'release-split',
  'hold-split': 'hold-split',
};

/**
 * A named connection to a payment provider (Stripe, Adyen, PayPal, iyzico, ...). Every operation
 * checks its request and turns it into a wire form before the driver gets it, so every driver gets
 * the same input and no invalid request reaches a provider; the base gives every driver the same
 * setup, lifecycle, health check, call limit, idempotency key, metrics and error mapping. The
 * lifecycle reads its config at bootstrap and opens it on its first operation (at bootstrap when
 * it is eager), and closes it at shutdown.
 *
 * The platform never takes a card number: a payment is made on the provider's hosted page
 * (`checkout`) or with a token its browser component made (`create` with `paymentMethod`).
 * @see PCI DSS 4.0.1
 */
export abstract class PaymentBase<
  N = unknown,
  O extends PaymentOptions = PaymentOptions,
  C extends object = O,
> {
  /**
   * The setup of the connection `main`, configured: `{Driver}.configure({ ... })`. The steps after
   * it (`.native(...)`, `.hook(...)`) chain; `.attach()` is optional: it builds the connection there
   * and returns it, else the connection is built when the application starts.
   */
  static configure<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    value: Parameters<S['configure']>[0],
  ): S {
    return this.create().configure(value);
  }

  /** The setup of a connection with a name, configured next: `{Driver}.named('eu').configure({ ... })`. */
  static named<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    name: string,
  ): Pick<S, 'configure'> {
    const setup = this.create(name);
    return { configure: (value) => setup.configure(value) };
  }

  /**
   * What the driver does with its provider: `outbound`, it only makes calls (a notification comes
   * in through the HTTP server, never through the connection). An inbound user mounted on it is a
   * developer error at start. Read by `PaymentHost` to decide when the connection opens
   * (`connections.start` of `@leyyo/core`).
   */
  static direction: ConnectionDirection = 'outbound';

  /**
   * Whether a connection of the driver opens at start when neither its own `eager` (option or
   * key) nor the area's `_EAGER` key says: off, so it opens on its first use. A memory driver
   * says `true`: it loads no library and opens nothing real, so its `native` reads right after
   * the start; `eager: false` still makes it open on its first use.
   */
  static defaultEager = false;

  /** The name of the connection, unique among the payment connections of the process. */
  readonly name: string;
  /** The driver, e.g. `stripe`. */
  readonly tech: string;
  /** What the driver can do; an operation outside it fails with `PaymentUnsupportedError`. */
  abstract readonly features: readonly PaymentFeature[];
  /**
   * The operations whose idempotency key the provider takes, so that a call again with the same
   * key does the work once: every operation that changes something and carries a key by default. A driver whose
   * provider has no keys (Paddle, PayTR, iyzico) lists none, one with keys for some operations
   * only (Razorpay's refunds) lists those. Only the errors of these carry `idempotencyKey`.
   */
  readonly idempotentOperations: readonly PaymentOperation[] = KEYED;
  /**
   * The answer the provider requires to its notifications (PayTR's plain `OK`); `undefined` when
   * any 2xx will do, so the route answers as it likes.
   */
  readonly notificationAnswer: PaymentNotificationAnswer | undefined = undefined;
  private readonly _paymentSettings: PaymentSettings<O, C>;
  private readonly _paymentLibrary: unknown;
  /** The connection as the wire builder names it in its errors. */
  private readonly _paymentWire: { readonly name: string; readonly driver: string };
  /** The connection's own hooks, from `.hook(...)` of its setup. */
  private readonly _paymentHooks: HookSet<PaymentHook> | undefined;
  private _paymentResolved: O | undefined;
  private _paymentLeyyo: PaymentBaseLeyyo<O> | undefined;
  private _paymentNative: N | undefined;
  /** The connect on its way: a second `connect` joins it, `close` waits for it. */
  private _paymentConnecting: Promise<void> | undefined;
  /** When the connection opened, epoch milliseconds, for the `closed` hook. */
  private _paymentOpenedAt = 0;

  /**
   * Takes the driver, the name, where the settings come from, what `.native(...)` gave and the
   * hooks `.hook(...)` gave. Options given in code are checked here; a config when it is read.
   * @throws {DeveloperError} `leyyo.payment.invalid-name`, `leyyo.payment.unsupported-scope`,
   * `leyyo.payment.eager-request`.
   */
  protected constructor(
    tech: string,
    name: string | undefined,
    settings: PaymentSettings<O, C>,
    library?: unknown,
    hooks?: HookSet<PaymentHook>,
  ) {
    const given = name ?? PAYMENT_DEFAULT_NAME;
    if (!NAME.test(given)) {
      throw new DeveloperError(
        'leyyo.payment.invalid-name',
        'A payment connection name is kebab-case',
        {
          name: given,
          hint: 'The name keys the connection in the pool, its config prefix and its metrics; it is lowercase kebab-case.',
          fix: "Give a kebab-case name: PaymentStripe.named('eu').configure({ ... }), or leave it out for 'main'.",
        },
      );
    }
    this.tech = tech;
    this.name = given;
    this._paymentWire = { name: given, driver: tech };
    this._paymentSettings = settings;
    this._paymentLibrary = library;
    this._paymentHooks = hooks;
    if ('options' in settings) {
      this._checkScope(settings.options);
      this._reportTransport(settings.options);
    }
  }

  /**
   * The view of the connection for the packages of leyyo.
   * @internal
   */
  get $leyyo(): PaymentBaseLeyyo<O> {
    this._paymentLeyyo ??= {
      options: () => this.resolved(),
      library: this._paymentLibrary,
      isEager: () =>
        !this._isPerRequest(this._paymentAreaSettings()?.eager) &&
        (this._paymentAreaSettings()?.eager ??
          (this.resolved().eager ??
            (this.constructor as { defaultEager?: boolean }).defaultEager) === true),
    };
    return this._paymentLeyyo;
  }

  /**
   * The client of the driver's library (an `HttpClient`, an SDK client), for what Leyyo does not
   * offer. With `connectionScope` `process` it is one object for the process; with `request` it may
   * be the client of the current request only: read it where it is used, never keep it in a field or
   * across requests (Workers refuse a socket of another request).
   * @throws {DeveloperError} `leyyo.payment.not-open` before `connect`.
   */
  get native(): N {
    if (this._paymentNative === undefined) {
      throw new DeveloperError(
        'leyyo.payment.not-open',
        'The native client exists once the connection is open',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The client of the library is made when the connection opens: on its first operation, at bootstrap when it is eager, or by connect().',
          fix: 'Await connection.connect() before reading native, read it after an operation, or open the connection at start with .configure({ eager: true }) (PAYMENT_EAGER=true).',
        },
      );
    }
    return this._paymentNative;
  }

  /** What the driver does with its provider: the `static direction` of its class. */
  get direction(): ConnectionDirection {
    return (this.constructor as { direction?: ConnectionDirection }).direction ?? 'outbound';
  }

  /**
   * How long the client of the connection lives: `process` (default), one client opened once and
   * shared by every call until shutdown, so `native` is the same object for every call; `request`,
   * one client per request (an edge driver), so `native` belongs to the request that reads it and
   * is never kept beyond it. Read from the options, so after the config is loaded for a config
   * source.
   */
  get connectionScope(): PaymentConnectionScope {
    return this._scopeOf(this.resolved());
  }

  /**
   * The connection scopes the driver runs: `process` only; a driver that opens a client per
   * request adds `request`. Asked while the connection is built, so a getter, never a field.
   */
  protected get connectionScopes(): readonly PaymentConnectionScope[] {
    return PROCESS_SCOPE;
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._paymentNative !== undefined;
  }

  /** Whether the driver can do the feature (an operation, or a partial capture or refund). */
  supports(feature: PaymentFeature): boolean {
    return this.features.includes(feature);
  }

  /**
   * Creates a payment on the server, with a token of the payment method that the provider's
   * component made in the browser; without one the payment waits for the customer
   * (`requires-action` with its `action`).
   * @throws {PaymentInvalidError} for a wrong request, before anything is sent;
   * {PaymentUnsupportedError} when the driver cannot create payments; {PaymentDeclinedError} when
   * the payment was declined; the other error classes, mapped from the library's error.
   */
  create(request: PaymentCreateRequest): Promise<Payment> {
    const keyed = this._paymentKeyed(request);
    return this._paymentRun(
      'create',
      (signal, native) => {
        const wire = wireBuilder.create(keyed, this._paymentWire);
        this._paymentCheckCapture(wire.capture, 'create');
        if (wire.customerId !== undefined && !this.supports('saved-customers')) {
          // A provider's customer id means nothing to a driver that keeps no customers.
          this.refuse('create', 'customer-id');
        }
        this._paymentCheckSplits(wire, 'create');
        return this.createPayment?.(native, wire, signal) ?? this._paymentMissing('create');
      },
      keyed.idempotencyKey,
    );
  }

  /**
   * Opens a hosted page of the provider that takes the payment (and 3-D Secure, wallets, local
   * methods), the default way to take a card: the application sends the customer to its `url`
   * and learns the result from the notification or with `get`.
   * @see EMV 3-D Secure
   * @see PSD2 SCA
   * @throws {PaymentInvalidError}, {PaymentUnsupportedError} and the mapped error classes.
   */
  checkout(request: PaymentCheckoutRequest): Promise<PaymentCheckout> {
    const keyed = this._paymentKeyed(request);
    return this._paymentRun(
      'checkout',
      (signal, native) => {
        const wire = wireBuilder.checkout(keyed, this._paymentWire);
        this._paymentCheckCapture(wire.capture, 'checkout');
        this._paymentCheckSplits(wire, 'checkout');
        return this.createCheckout?.(native, wire, signal) ?? this._paymentMissing('checkout');
      },
      keyed.idempotencyKey,
    );
  }

  /**
   * Reads a payment by the provider's id.
   * @throws {PaymentNotFoundError} when the provider knows no such payment; the other error
   * classes, mapped from the library's error.
   */
  get(paymentId: string): Promise<Payment> {
    return this._paymentRun(
      'get',
      (signal, native) =>
        this.readPayment?.(
          native,
          wireBuilder.paymentId(paymentId, this._paymentWire, 'get'),
          signal,
        ) ?? this._paymentMissing('get'),
    );
  }

  /**
   * Takes the money of an authorized payment, all of it or `amount` of it (`partial-capture`).
   * An amount in another currency than the payment's is refused before the capture is sent: the
   * base reads the payment first (`paymentCurrencyOf`).
   * @throws {PaymentInvalidError}, {PaymentUnsupportedError}, {PaymentCurrencyMismatchError} for an
   * amount in another currency than the payment's, {PaymentRejectedError} for a payment that is not
   * authorized, and the other mapped error classes.
   */
  capture(request: PaymentCaptureRequest): Promise<Payment> {
    const keyed = this._paymentKeyed(request);
    return this._paymentRun(
      'capture',
      async (signal, native) => {
        const wire = wireBuilder.capture(keyed, this._paymentWire);
        if (wire.amount !== undefined) {
          this._paymentAssertFeature('partial-capture', 'capture');
          this._paymentCheckSplits(wire, 'capture');
          await this._paymentCheckCurrency(native, wire, 'capture', signal);
        }
        return this.capturePayment?.(native, wire, signal) ?? this._paymentMissing('capture');
      },
      keyed.idempotencyKey,
    );
  }

  /**
   * Cancels (voids) a payment whose money was not taken: an authorized one, or one that waits for
   * the customer.
   * @throws {PaymentInvalidError}, {PaymentUnsupportedError}, {PaymentRejectedError} for a payment
   * that cannot be canceled, and the other mapped error classes.
   */
  cancel(request: PaymentCancelRequest): Promise<Payment> {
    const keyed = this._paymentKeyed(request);
    return this._paymentRun(
      'cancel',
      (signal, native) =>
        this.cancelPayment?.(native, wireBuilder.cancel(keyed, this._paymentWire), signal) ??
        this._paymentMissing('cancel'),
      keyed.idempotencyKey,
    );
  }

  /**
   * Gives back the money of a payment, all that is left or `amount` of it (`partial-refund`); a
   * payment may be refunded several times until nothing is left.
   * An amount in another currency than the payment's is refused before the refund is sent: the
   * base reads the payment first (`paymentCurrencyOf`).
   * @throws {PaymentInvalidError}, {PaymentUnsupportedError}, {PaymentCurrencyMismatchError} for an
   * amount in another currency than the payment's, {PaymentRejectedError} for an amount above what
   * is left, and the other mapped error classes.
   */
  refund(request: PaymentRefundRequest): Promise<PaymentRefund> {
    const keyed = this._paymentKeyed(request);
    return this._paymentRun(
      'refund',
      async (signal, native) => {
        const wire = wireBuilder.refund(keyed, this._paymentWire);
        if (wire.amount !== undefined) {
          this._paymentAssertFeature('partial-refund', 'refund');
          this._paymentCheckSplits(wire, 'refund');
          await this._paymentCheckCurrency(native, wire, 'refund', signal);
        }
        return this.refundPayment?.(native, wire, signal) ?? this._paymentMissing('refund');
      },
      keyed.idempotencyKey,
    );
  }

  /**
   * Releases a seller's share of a split payment that the provider holds until the platform says
   * so (iyzico, Craftgate): the seller is paid with the provider's next payout. One share at a
   * time, so nothing is half done; a share released before is left as it is.
   * @throws {PaymentInvalidError} for a wrong request, or `seller` for one the payment has no share
   * of; {PaymentUnsupportedError} for a driver whose provider holds nothing;
   * {PaymentRejectedError} when the provider does not release it; the other mapped error classes.
   */
  releaseSplit(request: PaymentSplitReleaseRequest): Promise<void> {
    const keyed = this._paymentKeyed(request);
    return this._paymentRun(
      'release-split',
      (signal, native) =>
        this.releasePaymentSplit?.(
          native,
          wireBuilder.splitRelease(keyed, this._paymentWire, 'release-split'),
          signal,
        ) ?? this._paymentMissing('release-split'),
      keyed.idempotencyKey,
    );
  }

  /**
   * Holds a seller's released share again (iyzico, Craftgate), e.g. for a complaint before the
   * payout: `releaseSplit` pays it out later. A share that is held already is left as it is; one
   * whose payout began cannot be taken back, the provider refuses it.
   * @throws {PaymentInvalidError} for a wrong request, or `seller` for one the payment has no share
   * of; {PaymentUnsupportedError} for a driver whose provider holds nothing;
   * {PaymentRejectedError} when the provider does not hold it; the other mapped error classes.
   */
  holdSplit(request: PaymentSplitReleaseRequest): Promise<void> {
    const keyed = this._paymentKeyed(request);
    return this._paymentRun(
      'hold-split',
      (signal, native) =>
        this.holdPaymentSplit?.(
          native,
          wireBuilder.splitRelease(keyed, this._paymentWire, 'hold-split'),
          signal,
        ) ?? this._paymentMissing('hold-split'),
      keyed.idempotencyKey,
    );
  }

  /**
   * Verifies a notification (a webhook) of the provider and maps it into payment events: the
   * signature over the raw body (an HMAC compared in constant time, the timestamp within
   * `webhookToleranceMs`), or the provider's own confirmation where it signs nothing. Its headers
   * and raw body go in as they came; nothing of it is trusted before this.
   * @throws {PaymentSignatureError} when it cannot be verified; {PaymentInvalidError} for an empty
   * or too large body; {PaymentUnsupportedError} for a driver that cannot verify notifications.
   */
  verify(notification: PaymentNotification): Promise<readonly PaymentEvent[]> {
    return this._paymentRun(
      'verify',
      (signal, native) =>
        this.verifyNotification?.(
          native,
          wireBuilder.notification(notification, this._paymentWire),
          signal,
        ) ?? this._paymentMissing('verify'),
    );
  }

  /**
   * Reads a dispute (a chargeback, a claim, an inquiry) by the provider's id, which a notification
   * of it carries (`PaymentEvent.disputeId`).
   * @throws {PaymentUnsupportedError} for a driver that cannot read disputes;
   * {PaymentNotFoundError} when the provider knows no such dispute; the other mapped error classes.
   */
  getDispute(disputeId: string): Promise<PaymentDispute> {
    return this._paymentRun(
      'get-dispute',
      (signal, native) =>
        this.readDispute?.(
          native,
          wireBuilder.paymentId(disputeId, this._paymentWire, 'get-dispute', 'dispute-id'),
          signal,
        ) ?? this._paymentMissing('get-dispute'),
    );
  }

  /**
   * Answers a dispute: `accept` gives the money back without a fight, `contest` sends the
   * `evidence` (text) and lets the bank decide. An answer cannot be taken back, and most providers
   * take only one. Files of evidence go through the provider's API (`native`) before it.
   * @throws {PaymentInvalidError} for a wrong request (`contest` without `evidence`), before
   * anything is sent; {PaymentUnsupportedError}; {PaymentRejectedError} for a dispute that takes no
   * answer any more; the other mapped error classes.
   */
  answerDispute(request: PaymentDisputeAnswerRequest): Promise<PaymentDispute> {
    const keyed = this._paymentKeyed(request);
    return this._paymentRun(
      'answer-dispute',
      (signal, native) =>
        this.answerPaymentDispute?.(
          native,
          wireBuilder.disputeAnswer(keyed, this._paymentWire),
          signal,
        ) ?? this._paymentMissing('answer-dispute'),
      keyed.idempotencyKey,
    );
  }

  /**
   * Keeps a customer at the provider, the owner of saved payment methods: its id goes into
   * `saveMethod`, `listMethods` and `create` (`customerId`). Personal data that stays at the
   * provider until `deleteCustomer`.
   * @throws {PaymentInvalidError}, {PaymentUnsupportedError} and the mapped error classes.
   */
  saveCustomer(request: PaymentCustomerSaveRequest): Promise<PaymentSavedCustomer> {
    const keyed = this._paymentKeyed(request);
    return this._paymentRun(
      'save-customer',
      (signal, native) =>
        this.saveProviderCustomer?.(
          native,
          wireBuilder.customerSave(keyed, this._paymentWire),
          signal,
        ) ?? this._paymentMissing('save-customer'),
      keyed.idempotencyKey,
    );
  }

  /**
   * Deletes a customer at the provider, with its saved payment methods (the right to erasure).
   * @throws {PaymentNotFoundError} for an unknown customer; {PaymentUnsupportedError} and the
   * other mapped error classes.
   */
  deleteCustomer(customerId: string): Promise<void> {
    return this._paymentRun(
      'delete-customer',
      (signal, native) =>
        this.deleteProviderCustomer?.(
          native,
          wireBuilder.paymentId(customerId, this._paymentWire, 'delete-customer', 'customer-id'),
          signal,
        ) ?? this._paymentMissing('delete-customer'),
    );
  }

  /**
   * Saves a payment method at the provider from the token its browser component made, so the
   * customer pays again without typing it: `create` takes the saved method's `id` as
   * `paymentMethod`. The customer must have agreed to it. Never a card number.
   * @see PCI DSS 4.0.1
   * @throws {PaymentInvalidError} for a wrong request, or without the `customerId` a driver with
   * `saved-customers` needs; {PaymentUnsupportedError}; {PaymentDeclinedError} for a method the
   * provider or the bank refuses; the other mapped error classes.
   */
  saveMethod(request: PaymentMethodSaveRequest): Promise<PaymentSavedMethod> {
    const keyed = this._paymentKeyed(request);
    return this._paymentRun(
      'save-method',
      (signal, native) => {
        const wire = wireBuilder.methodSave(keyed, this._paymentWire);
        this._paymentCheckOwner(wire.customerId, 'save-method');
        return (
          this.savePaymentMethod?.(native, wire, signal) ?? this._paymentMissing('save-method')
        );
      },
      keyed.idempotencyKey,
    );
  }

  /**
   * Lists the saved payment methods of a customer: the provider's customer id for a driver with
   * `saved-customers`, else the id the provider keeps its methods under (PayPal: the merchant's
   * own customer id).
   * @throws {PaymentUnsupportedError} and the mapped error classes.
   */
  listMethods(customerId: string): Promise<readonly PaymentSavedMethod[]> {
    return this._paymentRun(
      'list-methods',
      (signal, native) =>
        this.listPaymentMethods?.(
          native,
          wireBuilder.paymentId(customerId, this._paymentWire, 'list-methods', 'customer-id'),
          signal,
        ) ?? this._paymentMissing('list-methods'),
    );
  }

  /**
   * Forgets a saved payment method at the provider.
   * @throws {PaymentNotFoundError} for an unknown method; {PaymentUnsupportedError} and the other
   * mapped error classes.
   */
  deleteMethod(request: PaymentMethodDeleteRequest): Promise<void> {
    return this._paymentRun(
      'delete-method',
      (signal, native) =>
        this.deletePaymentMethod?.(
          native,
          wireBuilder.methodDelete(request, this._paymentWire),
          signal,
        ) ?? this._paymentMissing('delete-method'),
    );
  }

  /**
   * Opens the connection: its first operation does (through `connections` of `@leyyo/core`), or
   * `PaymentHost` at bootstrap for an eager one, after the config is loaded. Does nothing when it
   * is open; a call while one opens waits for that one.
   * @throws {PaymentUnavailableError} and the other error classes, mapped from the library's error.
   */
  async connect(): Promise<void> {
    if (this._paymentNative !== undefined) {
      return;
    }
    // A missing or wrong config is the config's error, never one of the provider.
    this.resolved();
    // One open at a time: concurrent calls share it, so the driver never opens two clients.
    const connecting = (this._paymentConnecting ??= this._paymentConnect());
    try {
      await connecting;
    } finally {
      if (this._paymentConnecting === connecting) {
        this._paymentConnecting = undefined;
      }
    }
  }

  /**
   * Closes the connection; the lifecycle calls it at shutdown. Does nothing when it is closed. A
   * connect on its way is waited for, and the client it opened is closed.
   * @throws {PaymentProviderError} and the other error classes, mapped from the library's error.
   */
  async close(): Promise<void> {
    // A connect on its way ends first, so the client it opens is closed here, never left open.
    await this._paymentConnecting?.catch(() => undefined);
    const native = this._paymentNative;
    if (native === undefined) {
      return;
    }
    this._paymentNative = undefined;
    try {
      await this.disconnect(native);
    } catch (e) {
      throw this.mapError(e, 'close');
    } finally {
      sourceHookTool.closed(paymentHooks, {
        area: 'payment',
        tech: this.tech,
        name: this.name,
        openedAt: this._paymentOpenedAt,
        own: this._paymentHooks,
      });
    }
  }

  /**
   * The health check: the driver's cheapest call that proves the provider answers, within
   * `callTimeoutMs`; a driver without one only checks that the connection is open.
   * @throws {PaymentUnavailableError} when the connection is not open, and the other error
   * classes, mapped from the library's error.
   */
  async ping(): Promise<void> {
    const connection = connections.find('payment', this.name);
    try {
      const native = this.getOpenNative('ping');
      await this._paymentWithin('ping', (signal) => this.pingServer(native, signal));
      connection?.report();
    } catch (e) {
      throw this._paymentReported(e, 'ping', connection);
    }
  }

  /**
   * Turns an error of the library into an error class of the package, the original as its cause;
   * for errors of the native client. An error of the package's classes and a `DeveloperError` come
   * back as they are; another error of the platform (an error of `HttpClient` of `@leyyo/http`)
   * goes through the driver's `errorClassOf` first, and comes back as it is when the driver does
   * not map it. `PaymentOutcomeUnknownError` is only for an operation that changes something; for
   * any other `op` it is `PaymentUnavailableError`. On an operation that changes something, an
   * answer of 500, 502 or 503 (`statusOf`) that the driver mapped to `PaymentUnavailableError` or
   * `PaymentProviderError` is `PaymentOutcomeUnknownError`: the provider may have done the work.
   */
  mapError(e: unknown, op = 'native'): BaseError {
    if (e instanceof DeveloperError || OUTCOMES.some(([cls]) => e instanceof cls)) {
      return e as BaseError;
    }
    const cls = this._paymentClassFor(this.errorClassOf(e), e, op);
    if (cls !== undefined) {
      // The class takes none of the library error's params (its URL, its status): only these.
      const reason = this.errorReasonOf(e);
      return cls.from(e, {
        connection: this.name,
        driver: this.tech,
        op,
        ...(reason === undefined ? {} : { reason }),
      });
    }
    return e instanceof BaseError
      ? e
      : PaymentProviderError.from(e, { connection: this.name, driver: this.tech, op });
  }

  /**
   * The class of a mapped error for its operation. A read that broke off changed nothing: the
   * provider could not be reached, nothing more. A change the provider failed on its side (500,
   * 502, 503) may have been made: its outcome is unknown, never "unavailable", so a caller
   * reconciles (`get`, the idempotency key) instead of trying again with a new key.
   */
  private _paymentClassFor(
    given: PaymentErrorClass | undefined,
    e: unknown,
    op: string,
  ): PaymentErrorClass | undefined {
    if (given === PaymentOutcomeUnknownError) {
      return (CHANGING as readonly string[]).includes(op) ? given : PaymentUnavailableError;
    }
    const status = this.statusOf(e);
    if (
      (given === PaymentUnavailableError || given === PaymentProviderError) &&
      status !== undefined &&
      MAYBE_DONE.has(status)
    ) {
      return this.classOfFailure(op, given);
    }
    return given;
  }

  /**
   * The class of a failure the provider answered on its side (an internal error, a service that is
   * unavailable) without an HTTP status of its own, for a driver that reads it from the body (a
   * GraphQL error, an error code with a `200`): `PaymentOutcomeUnknownError` for an operation that
   * changes something, since the provider may have done the work; else `cls`.
   */
  protected classOfFailure(op: string, cls: PaymentErrorClass): PaymentErrorClass {
    return (CHANGING as readonly string[]).includes(op) ? PaymentOutcomeUnknownError : cls;
  }

  /**
   * The HTTP status of the provider's answer in a library error, for `mapError`: the `status`
   * param of an error of `HttpClient` of `@leyyo/http`; `undefined` for an error without one. A
   * driver whose library keeps it elsewhere overrides it.
   */
  protected statusOf(e: unknown): number | undefined {
    if (!(e instanceof BaseError)) {
      return undefined;
    }
    const status = e.params['status'];
    return typeof status === 'number' ? status : undefined;
  }

  /**
   * The addresses the driver opens with `options`, after its defaults, for the transport policy of
   * `@leyyo/core` (common-1660): checked at attach for options given in code, when the config is
   * read for a config section (at start). None by default: a driver without a network, or one that
   * checks its own connection.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; drivers override it
  protected transportOf(_options: O): readonly PaymentTransport[] {
    return [];
  }

  /**
   * The `insecure` option of the connection for an `HttpClient` of `@leyyo/http`, which checks its
   * `baseUrl` again when it is made: spread into its options, empty without an exception.
   */
  protected insecureOption(): { readonly insecure?: TransportInsecure } {
    const { insecure } = this.resolved();
    return insecure?.reason === undefined ? {} : { insecure };
  }

  /**
   * Reports the addresses of `transportOf` to the transport policy of `@leyyo/core`.
   * @throws {DeveloperError} `leyyo.core.transport.refused` off loopback without verified TLS and
   * without an exception, `leyyo.core.transport.no-reason` for one without a reason in `staging` or
   * `production`.
   */
  private _reportTransport(options: O): void {
    const prefix = `PAYMENT_${this.tech.replace(/-/g, '_').toUpperCase()}`;
    for (const i of this.transportOf(options)) {
      if (i.address.trim() === '') {
        // A missing address is the driver's own error, at its open.
        continue;
      }
      transportPolicy.check({
        kind: this.tech,
        name: this.name,
        address: i.address,
        tls: i.tls ?? (/^(https|wss):/i.test(i.address) ? 'verified' : 'none'),
        hasCredentials: i.hasCredentials ?? true,
        insecure: options.insecure,
        setting: `the address of the payment connection (${prefix}_*), or ${prefix}_INSECURE_REASON`,
      });
    }
  }

  /**
   * The options, resolved once: those given in code, or the values of the config, read after the
   * config is loaded. Drivers read them when they open, never in their constructor.
   * @throws {ConfigLoadError}, {DeveloperError} `leyyo.core.config.wrong-config`,
   * `leyyo.payment.unsupported-scope`, `leyyo.payment.eager-request`.
   */
  protected resolved(): O {
    if (this._paymentResolved === undefined) {
      const read = sourceSettings.read(this._paymentSettings, { area: 'payment', name: this.name });
      const options = 'options' in read ? read.options : this.toOptions(read.config);
      if (!('options' in read)) {
        // Options in code were checked at attach; a driver may turn the config's values.
        this._checkScope(options);
        this._reportTransport(options);
      }
      this._paymentResolved = options;
    }
    return this._paymentResolved;
  }

  /**
   * Refuses a `connectionScope` the driver does not run, and `eager: true` with the request scope.
   * @throws {DeveloperError} `leyyo.payment.unsupported-scope`, `leyyo.payment.eager-request`.
   */
  private _checkScope(options: O): void {
    const scope = this._scopeOf(options);
    if (this.connectionScopes.includes(scope)) {
      if (scope === 'request' && options.eager === true) {
        this._refuseEagerRequest('eager: true');
      }
      return;
    }
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.payment.unsupported-scope',
      `${driver} (${this.name}) does not run with the connection scope ${scope}`,
      {
        connection: this.name,
        driver: this.tech,
        scope,
        scopes: [...this.connectionScopes],
        hint: 'A client per request is for runtimes that forbid reusing a socket across requests (Cloudflare Workers); the drivers of Node.js open one client for the process.',
        fix: `Leave connectionScope out of the options of ${driver} (process), or use a driver that runs per request.`,
      },
    );
  }

  /** The `connectionScope` of the options; `process` without it. */
  private _scopeOf(options: O): PaymentConnectionScope {
    return options.connectionScope ?? 'process';
  }

  /**
   * Whether the connection has the request scope, so nothing opens it at start: its client opens
   * per request.
   * @throws {DeveloperError} `leyyo.payment.eager-request` when `PAYMENT_EAGER` (`area`) turns it on.
   */
  private _isPerRequest(area: boolean | undefined): boolean {
    if (this._scopeOf(this.resolved()) !== 'request') {
      return false;
    }
    if (area === true) {
      this._refuseEagerRequest('PAYMENT_EAGER=true');
    }
    return true;
  }

  /**
   * Refuses to open a connection with the request scope at start.
   * @throws {DeveloperError} `leyyo.payment.eager-request`.
   */
  private _refuseEagerRequest(given: string): never {
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.payment.eager-request',
      `${driver} (${this.name}) opens a client per request and cannot open at start (${given})`,
      {
        connection: this.name,
        driver: this.tech,
        given,
        hint: 'With connectionScope request the client opens for each request and closes after it; at start there is no request, so the connection cannot be eager.',
        fix: `Leave eager out of the options of the "${this.name}" connection (or set it false) and unset PAYMENT_EAGER and PAYMENT_<DRIVER>_EAGER, or use connectionScope process.`,
      },
    );
  }

  /**
   * The options of a config: the config itself by default, since the config class implements the
   * options interface (`C` = `O`). A driver whose config differs (`dsr.3.5`) turns it here.
   */
  protected toOptions(values: C): O {
    return values as unknown as O;
  }

  /** Whether `code` is one of Node's codes for a server that cannot be reached (`networkErrors`). */
  protected isNetworkCode(code: unknown): boolean {
    return typeof code === 'string' && networkErrors.codes.has(code);
  }

  /**
   * The error class of a connection that failed (`HttpClientNetworkError` of `@leyyo/http`, a
   * socket error), for the `errorClassOf` of a driver: `PaymentOutcomeUnknownError` when its
   * network code (the cause chain included) says the connection broke once it was made (reset,
   * closed by the provider, a broken pipe, a socket timeout), since the request may have reached
   * the provider; else `PaymentUnavailableError` (no address, no route, refused, no connection in
   * time). `mapError` makes the former `PaymentUnavailableError` for an operation that changes
   * nothing.
   */
  protected classOfNetwork(e: unknown): PaymentErrorClass {
    const code = this._paymentNetworkCode(e);
    return code !== undefined && MAYBE_SENT.has(code)
      ? PaymentOutcomeUnknownError
      : PaymentUnavailableError;
  }

  /**
   * The error class of an HTTP status of a payment API, for the `errorClassOf` of an HTTP driver:
   * 401 and 403 `PaymentAuthenticationError`, 402 `PaymentDeclinedError`, 404
   * `PaymentNotFoundError`, 409 `PaymentConflictError`, 429 `PaymentQuotaError`, 408 and 504
   * `PaymentTimeoutError`, 502 and 503 `PaymentUnavailableError`, the other 4xx
   * `PaymentRejectedError` (the base checked the request, so the provider refused it), anything
   * else `PaymentProviderError`. A driver checks the provider's own error codes first. On an
   * operation that changes something `mapError` makes a 500, 502 or 503
   * `PaymentOutcomeUnknownError`.
   */
  protected classOfStatus(status: number): PaymentErrorClass {
    const known = STATUSES[status];
    if (known !== undefined) {
      return known;
    }
    return status >= 400 && status < 500 ? PaymentRejectedError : PaymentProviderError;
  }

  /**
   * The timestamp tolerance of signed notifications when the options give none: 5 minutes; a
   * driver whose provider advises another sets its own (Paddle: 5 seconds).
   */
  protected readonly defaultWebhookToleranceMs: number = PAYMENT_WEBHOOK_TOLERANCE_MS;

  /** The timestamp tolerance of signed notifications: the options', else the driver's default. */
  protected get webhookToleranceMs(): number {
    return this.resolved().webhookToleranceMs ?? this.defaultWebhookToleranceMs;
  }

  /**
   * Refuses a field the provider cannot take, before the call.
   * @throws {PaymentInvalidError} with the `field`.
   */
  protected refuse(op: PaymentOperation, field: string): never {
    throw new PaymentInvalidError({ connection: this.name, driver: this.tech, op, field });
  }

  /**
   * Fails the verification of a notification.
   * @throws {PaymentSignatureError} with the `reason` (never the signature or the secret).
   */
  protected unverified(reason: string): never {
    throw new PaymentSignatureError({
      connection: this.name,
      driver: this.tech,
      op: 'verify',
      reason,
    });
  }

  /**
   * Warns once per key that the driver sets these settings itself, over what `.native(...)` gave.
   * @param native the settings given to `.native(...)`.
   * @param owned the keys the driver sets.
   */
  protected warnOwned(native: object, owned: readonly string[]): void {
    const given = native as Readonly<Record<string, unknown>>;
    for (const key of owned) {
      if (given[key] !== undefined) {
        log.warn('an option of .native(...) is overridden by the options', {
          option: key,
          connection: this.name,
          driver: this.tech,
        });
      }
    }
  }

  /** What `.native(...)` gave the driver; `undefined` without it. */
  protected get library(): unknown {
    return this._paymentLibrary;
  }

  /**
   * The native client of an open connection.
   * @throws {PaymentUnavailableError} when the connection is not open.
   */
  protected getOpenNative(op: string): N {
    if (this._paymentNative === undefined) {
      throw new PaymentUnavailableError({ connection: this.name, driver: this.tech, op });
    }
    return this._paymentNative;
  }

  /**
   * The cheapest call that proves the provider answers, for `ping`; nothing by default, for an
   * API without a free call. `signal` aborts when `callTimeoutMs` ran out.
   */
  protected pingServer(native: N, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return Promise.resolve(native).then(() => undefined);
  }

  /**
   * Creates the client of the library; reads the options. A driver with a library loads it here
   * (`await import(...)`, types with `import type`), so an application whose connection never
   * opens never loads it.
   */
  protected abstract open(): Promise<N>;
  /** Closes the client of the library. */
  protected abstract disconnect(native: N): Promise<void>;
  /** The error class of a library error; `undefined` for `PaymentProviderError`. */
  protected abstract errorClassOf(e: unknown): PaymentErrorClass | undefined;

  /**
   * The provider's code of a library error (a decline code: `insufficient_funds`), the `reason`
   * of the mapped class, which a caller sees; never a message, an id or a value of the customer.
   * None by default.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; drivers override it
  protected errorReasonOf(_e: unknown): string | undefined {
    return undefined;
  }

  /**
   * The currency of a payment, for the check of a capture's or a refund's amount before it is sent:
   * read with the driver's `readPayment` by default; `undefined` (not checked) for a driver without
   * `get`, whose provider checks the currency itself or needs the amount anyway (Adyen). A driver
   * may answer it from a cheaper call.
   */
  protected async paymentCurrencyOf(
    native: N,
    paymentId: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (!this.supports('get') || this.readPayment === undefined) {
      return undefined;
    }
    return (await this.readPayment(native, paymentId, signal)).amount?.currency;
  }

  /** `create` of a driver with the `create` feature. `signal` aborts at `callTimeoutMs`. */
  protected createPayment?(native: N, wire: WireCreate, signal: AbortSignal): Promise<Payment>;

  /** `checkout` of a driver with the `checkout` feature. */
  protected createCheckout?(
    native: N,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout>;

  /** `get` of a driver with the `get` feature. */
  protected readPayment?(native: N, paymentId: string, signal: AbortSignal): Promise<Payment>;

  /** `capture` of a driver with the `capture` feature. */
  protected capturePayment?(native: N, wire: WireCapture, signal: AbortSignal): Promise<Payment>;

  /** `cancel` of a driver with the `cancel` feature. */
  protected cancelPayment?(native: N, wire: WireCancel, signal: AbortSignal): Promise<Payment>;

  /** `refund` of a driver with the `refund` feature. */
  protected refundPayment?(
    native: N,
    wire: WireRefund,
    signal: AbortSignal,
  ): Promise<PaymentRefund>;

  /** `releaseSplit` of a driver with the `release-split` feature. */
  protected releasePaymentSplit?(
    native: N,
    wire: WireSplitRelease,
    signal: AbortSignal,
  ): Promise<void>;

  /** `holdSplit` of a driver with the `hold-split` feature. */
  protected holdPaymentSplit?(
    native: N,
    wire: WireSplitRelease,
    signal: AbortSignal,
  ): Promise<void>;

  /** `verify` of a driver with the `verify` feature. */
  protected verifyNotification?(
    native: N,
    wire: WireNotification,
    signal: AbortSignal,
  ): Promise<readonly PaymentEvent[]>;

  /** `getDispute` of a driver with the `get-dispute` feature. */
  protected readDispute?(
    native: N,
    disputeId: string,
    signal: AbortSignal,
  ): Promise<PaymentDispute>;

  /** `answerDispute` of a driver with the `answer-dispute` feature. */
  protected answerPaymentDispute?(
    native: N,
    wire: WireDisputeAnswer,
    signal: AbortSignal,
  ): Promise<PaymentDispute>;

  /** `saveCustomer` of a driver with the `saved-customers` feature. */
  protected saveProviderCustomer?(
    native: N,
    wire: WireCustomerSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedCustomer>;

  /** `deleteCustomer` of a driver with the `saved-customers` feature. */
  protected deleteProviderCustomer?(
    native: N,
    customerId: string,
    signal: AbortSignal,
  ): Promise<void>;

  /** `saveMethod` of a driver with the `saved-methods` feature. */
  protected savePaymentMethod?(
    native: N,
    wire: WireMethodSave,
    signal: AbortSignal,
  ): Promise<PaymentSavedMethod>;

  /** `listMethods` of a driver with the `saved-methods` feature. */
  protected listPaymentMethods?(
    native: N,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly PaymentSavedMethod[]>;

  /** `deleteMethod` of a driver with the `saved-methods` feature. */
  protected deletePaymentMethod?(
    native: N,
    wire: WireMethodDelete,
    signal: AbortSignal,
  ): Promise<void>;

  /**
   * A driver that lists a feature without its method.
   * @throws {DeveloperError} `leyyo.payment.missing-operation`.
   */
  private _paymentMissing(op: PaymentOperation): never {
    throw new DeveloperError(
      'leyyo.payment.missing-operation',
      `The driver lists ${op} in its features but does not implement it`,
      {
        connection: this.name,
        driver: this.tech,
        op,
        hint: 'Every feature a driver lists has its protected method; the base calls it only for listed features.',
        fix: `Implement the method of ${op} in the driver, or take ${op} out of its features.`,
      },
    );
  }

  /** The request with its idempotency key: the given one, or a new UUID. */
  private _paymentKeyed<R extends { readonly idempotencyKey?: string | undefined }>(
    request: R,
  ): R & { readonly idempotencyKey: string } {
    const given = (request as Partial<R>).idempotencyKey;
    return { ...request, idempotencyKey: given ?? randomUUID() };
  }

  /** `PAYMENT_EAGER`, once the config is loaded. */
  private _paymentAreaSettings(): PaymentConfig | undefined {
    return config.isLoaded ? config.get(PaymentConfig) : undefined;
  }

  /** Opens the client and reports it; the work of one `connect`, however many wait for it. */
  private async _paymentConnect(): Promise<void> {
    try {
      this._paymentNative = await this.open();
    } catch (e) {
      throw this.mapError(e, 'connect');
    }
    this._paymentOpenedAt = Date.now();
    sourceHookTool.opened(paymentHooks, {
      area: 'payment',
      tech: this.tech,
      name: this.name,
      driver: this,
      settings: this._paymentSettings,
      options: this.resolved(),
      library: this._paymentLibrary,
      own: this._paymentHooks,
    });
  }

  /**
   * A manual capture needs the `capture` feature.
   * @throws {PaymentInvalidError} with the field `capture`.
   */
  private _paymentCheckCapture(capture: string, op: PaymentOperation): void {
    if (capture === 'manual' && !this.supports('capture')) {
      this.refuse(op, 'capture');
    }
  }

  /**
   * Shares of sellers need the `splits` feature.
   * @throws {PaymentUnsupportedError} when the driver lacks it.
   */
  private _paymentCheckSplits(
    wire: { readonly splits?: readonly WireSplit[] | undefined },
    op: PaymentOperation,
  ): void {
    if (wire.splits !== undefined) {
      this._paymentAssertFeature('splits', op);
    }
  }

  /**
   * A driver that keeps customers saves a method below one of them.
   * @throws {PaymentInvalidError} with the field `customer-id`.
   */
  private _paymentCheckOwner(customerId: string | undefined, op: PaymentOperation): void {
    if (customerId === undefined && this.supports('saved-customers')) {
      this.refuse(op, 'customer-id');
    }
  }

  /**
   * @throws {PaymentUnsupportedError} when the driver lacks the feature.
   */
  private _paymentAssertFeature(feature: PaymentFeature, op: PaymentOperation): void {
    if (!this.supports(feature)) {
      throw new PaymentUnsupportedError({
        connection: this.name,
        driver: this.tech,
        op: feature,
        operation: op,
      });
    }
  }

  /**
   * The network code of an error: of a wrapped one (`HttpClientNetworkError.from(e)` keeps the
   * original's `code` in `sensitive` and the original in `$causes`), else `networkErrors.codeOf`.
   */
  private _paymentNetworkCode(e: unknown): string | undefined {
    if (e instanceof BaseError) {
      const own = e.sensitive['code'];
      if (typeof own === 'string' && networkErrors.codes.has(own)) {
        return own;
      }
      for (const cause of e.$causes) {
        const code = networkErrors.codeOf(cause);
        if (code !== undefined) {
          return code;
        }
      }
    }
    return networkErrors.codeOf(e);
  }

  /**
   * Refuses an amount in another currency than the payment's, before the capture or the refund is
   * sent.
   * @throws {PaymentCurrencyMismatchError} with `currency` and `paymentCurrency`.
   */
  private async _paymentCheckCurrency(
    native: N,
    wire: WireCapture | WireRefund,
    op: PaymentOperation,
    signal: AbortSignal,
  ): Promise<void> {
    const currency = wire.amount?.currency;
    if (currency === undefined) {
      return;
    }
    const paymentCurrency = await this.paymentCurrencyOf(native, wire.paymentId, signal);
    if (paymentCurrency !== undefined && paymentCurrency !== currency) {
      throw new PaymentCurrencyMismatchError({
        connection: this.name,
        driver: this.tech,
        op,
        field: 'currency',
        currency,
        paymentCurrency,
      });
    }
  }

  /**
   * Runs an operation: fails at once while an optional connection is known to be down
   * (uncounted), checks the feature, maps the library's errors, tells the connection the result
   * and counts it in `paymentMetrics`. An error of a call whose key the provider takes
   * (`idempotentOperations`) carries it (`idempotencyKey`, the given or the generated one), to
   * repeat it safely; a call without a key at the provider carries none, since a call again may do
   * the work twice.
   */
  private async _paymentRun<T>(
    op: PaymentOperation,
    work: (signal: AbortSignal, native: N) => Promise<T>,
    idempotencyKey?: string,
  ): Promise<T> {
    const connection = connections.find('payment', this.name);
    // Down: fails at once, before the request is even checked.
    connection?.assertUp();
    const startedAt = performance.now();
    try {
      this._paymentAssertFeature(NEEDS[op], op);
      // A connection left for its first use opens here; concurrent first calls share one open.
      if (connection !== undefined && !this.isConnected) {
        await connection.ensureOpen();
      }
      const native = this.getOpenNative(op);
      const result = await this._paymentWithin(op, (signal) => work(signal, native));
      paymentMetrics.measured(this.name, op, 'ok', (performance.now() - startedAt) / 1000);
      connection?.report();
      return result;
    } catch (e) {
      const mapped = this._paymentReported(e, op, connection);
      if (
        idempotencyKey !== undefined &&
        this.idempotentOperations.includes(op) &&
        !(mapped instanceof DeveloperError)
      ) {
        mapped.params = { ...mapped.params, idempotencyKey };
      }
      paymentMetrics.measured(
        this.name,
        op,
        this._paymentOutcomeOf(mapped),
        (performance.now() - startedAt) / 1000,
      );
      throw mapped;
    }
  }

  /**
   * The error of an operation, mapped, after telling the connection: only an error of the
   * package's own classes that reached the provider, never a wrong request, a missing feature or
   * a forged notification, nor an error that reached the operation from elsewhere.
   */
  private _paymentReported(
    e: unknown,
    op: string,
    connection: { report(error?: unknown): void } | undefined,
  ): BaseError {
    const mapped = this.mapError(e, op);
    if (
      !UNREPORTED.some((cls) => mapped instanceof cls) &&
      OUTCOMES.some(([cls]) => mapped instanceof cls)
    ) {
      connection?.report(mapped);
    }
    return mapped;
  }

  /**
   * Runs `work` within `callTimeoutMs`: at the end of it the signal aborts and the call fails with
   * `PaymentTimeoutError`, whatever the driver does after.
   */
  private async _paymentWithin<T>(
    op: string,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const limitMs = this.resolved().callTimeoutMs ?? PAYMENT_CALL_TIMEOUT_MS;
    const controller = new AbortController();
    // A driver that throws before its promise fails the same way.
    const running = (async () => work(controller.signal))();
    if (limitMs === 0) {
      return running;
    }
    // A late failure of the driver, after the limit, is not left unhandled.
    running.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new PaymentTimeoutError({ connection: this.name, driver: this.tech, op }));
      }, limitMs);
    });
    try {
      return await Promise.race([running, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The outcome label of a failed operation. */
  private _paymentOutcomeOf(e: BaseError): PaymentOutcome {
    return OUTCOMES.find(([cls]) => e instanceof cls)?.[1] ?? 'error';
  }
}
