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
import { type PaymentKeyLookup, paymentKeyTool, type PaymentNotification } from '@leyyo/payment';
import type {
  BillingItem,
  BillingCheckout,
  BillingEvent,
  BillingInvoice,
  BillingPortal,
  BillingSubscription,
} from './answer.ts';
import { BillingAuthenticationError } from './billing-authentication.error.ts';
import { BillingConflictError } from './billing-conflict.error.ts';
import { BillingDeclinedError } from './billing-declined.error.ts';
import type { BillingFeature } from './billing-feature.ts';
import { BillingInvalidError } from './billing-invalid.error.ts';
import { BillingNotFoundError } from './billing-not-found.error.ts';
import { BillingOutcomeUnknownError } from './billing-outcome-unknown.error.ts';
import { BillingProviderError } from './billing-provider.error.ts';
import { BillingQuotaError } from './billing-quota.error.ts';
import { BillingRejectedError } from './billing-rejected.error.ts';
import { BillingSignatureError } from './billing-signature.error.ts';
import { BillingTimeoutError } from './billing-timeout.error.ts';
import { BillingUnavailableError } from './billing-unavailable.error.ts';
import { BillingUnsupportedError } from './billing-unsupported.error.ts';
import { BillingConfig } from './config/billing.config.ts';
import { billingHooks, type BillingHook } from './hooks.ts';
import { billingMetrics, type BillingOperation, type BillingOutcome } from './metrics.ts';
import type {
  BillingCancelRequest,
  BillingChangeRequest,
  BillingCheckoutRequest,
  BillingInvoicesRequest,
  BillingPauseRequest,
  BillingPortalRequest,
  BillingResumeRequest,
  BillingSubscribeRequest,
  BillingUsageRequest,
  BillingInterval,
  BillingIdempotent,
  WireBillingCheckout,
  WireBillingItem,
  WireBillingNotification,
  WireBillingOrder,
  WireChange,
  WireInvoices,
  WirePortal,
  WireResume,
  WireStop,
  WireSubscribe,
  WireUsage,
} from './request.ts';
import { billingWireBuilder } from './wire-builder.ts';

const log = logger.named('leyyo.payment.billing.BillingBase');

/** One of the error classes a driver maps the errors of its library to. */
export type BillingErrorClass =
  | typeof BillingUnavailableError
  | typeof BillingAuthenticationError
  | typeof BillingQuotaError
  | typeof BillingTimeoutError
  | typeof BillingOutcomeUnknownError
  | typeof BillingInvalidError
  | typeof BillingRejectedError
  | typeof BillingDeclinedError
  | typeof BillingConflictError
  | typeof BillingNotFoundError
  | typeof BillingSignatureError
  | typeof BillingUnsupportedError
  | typeof BillingProviderError;

/** The error classes of the package, with the outcome of an operation that failed with each. */
const OUTCOMES: readonly (readonly [BillingErrorClass, BillingOutcome])[] = [
  [BillingInvalidError, 'invalid'],
  [BillingRejectedError, 'rejected'],
  [BillingDeclinedError, 'declined'],
  [BillingUnsupportedError, 'unsupported'],
  [BillingConflictError, 'conflict'],
  [BillingNotFoundError, 'not-found'],
  [BillingSignatureError, 'signature'],
  [BillingQuotaError, 'quota'],
  [BillingTimeoutError, 'timeout'],
  [BillingOutcomeUnknownError, 'outcome-unknown'],
  [BillingUnavailableError, 'unavailable'],
  [BillingAuthenticationError, 'authentication'],
  [BillingProviderError, 'error'],
];

/**
 * The classes that say nothing about the provider's health: a wrong request, a missing feature or a
 * forged notification never reaches the connection's state.
 */
const UNREPORTED: readonly BillingErrorClass[] = [
  BillingInvalidError,
  BillingSignatureError,
  BillingUnsupportedError,
];

/**
 * The operations that change something. A failure of the provider's side on one of them leaves its
 * outcome unknown.
 */
const CHANGING: readonly BillingOperation[] = [
  'subscribe',
  'checkout',
  'change',
  'cancel',
  'pause',
  'resume',
  'record-usage',
];

/** The operations that carry an idempotency key. */
const KEYED: readonly BillingOperation[] = [
  'subscribe',
  'checkout',
  'change',
  'resume',
  'record-usage',
];

/**
 * The codes of a connection that was never made: no address, no route, refused, no connection in
 * time, a certificate that was not accepted. The request certainly did not reach the provider;
 * after any other failure (a reset, an answer that is no HTTP, a stream cut short) it may have.
 */
const NEVER_SENT: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NODATA',
  'EAI_NONAME',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * The server errors that say the request was not carried out: an operation the server does not
 * have (501), an HTTP version it does not speak (505).
 */
const NOT_DONE: ReadonlySet<number> = new Set([501, 505]);

/** The error of `@leyyo/http` for an answer above its limit, known by its name (`err`). */
const TOO_LARGE = 'HttpClientResponseTooLargeError';

/**
 * The statuses of an answer that the provider failed on its side after it may have done the work
 * (an internal error, a bad gateway or an overloaded server in front of it): on an operation that
 * changes something they are `BillingOutcomeUnknownError`, whatever class the driver gave.
 */
const MAYBE_DONE: ReadonlySet<number> = new Set([500, 502, 503]);

/** The error classes of HTTP statuses a billing API answers, for `classOfStatus`. */
const STATUSES: Readonly<Record<number, BillingErrorClass>> = {
  400: BillingRejectedError,
  401: BillingAuthenticationError,
  402: BillingDeclinedError,
  403: BillingAuthenticationError,
  404: BillingNotFoundError,
  408: BillingTimeoutError,
  409: BillingConflictError,
  422: BillingRejectedError,
  429: BillingQuotaError,
  502: BillingUnavailableError,
  503: BillingUnavailableError,
  504: BillingTimeoutError,
};

/** The name of a billing connection created without one. */
export const BILLING_DEFAULT_NAME = 'main';

/** How long an operation may take when the options give no `callTimeoutMs`: 1 minute. */
export const BILLING_CALL_TIMEOUT_MS = 60_000;

/** How old a signed notification may be when the options give no `webhookToleranceMs`: 5 minutes. */
export const BILLING_WEBHOOK_TOLERANCE_MS = 300_000;

/**
 * The options every driver shares; a driver's options extend them. `0` turns a limit off.
 */
export interface BillingOptions {
  /**
   * How long one operation may take, the provider's answer included: `BILLING_CALL_TIMEOUT_MS`
   * when missing, `0` for no limit. An operation that runs out of it fails with
   * `BillingTimeoutError`; the provider may still have done it.
   */
  readonly callTimeoutMs?: number | undefined;
  /**
   * How far the timestamp of a signed notification may be from now, against a replay;
   * `BILLING_WEBHOOK_TOLERANCE_MS` when missing. Only for providers that sign a timestamp.
   */
  readonly webhookToleranceMs?: number | undefined;
  /**
   * Whether the connection opens at start. Off by default: it opens on its first operation (or
   * `verify` of a notification), so its client is made only then, and a wrong secret shows there.
   * Its config is still read and checked at start. `BILLING_EAGER` wins over it.
   */
  readonly eager?: boolean | undefined;
  /**
   * The exception of the connection from the transport policy of `@leyyo/core` (`transportPolicy`,
   * common-1660): an address of the driver that leaves the machine without verified TLS (an
   * `http://` base URL off loopback) is refused at attach, or at start for a config, unless the
   * connection has `insecure: { reason }` (`BILLING_<DRIVER>_INSECURE_REASON`). The reason
   * is required in `staging` and `production`; every exception is warned about once and listed in
   * the health output (`transport-exceptions`).
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * An address a driver opens, as it reports it to the transport policy of `@leyyo/core`
 * (`transportOf`).
 */
export interface BillingTransport {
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
export type BillingSettings<O extends object, C extends object> = SourceSettings<O, C>;

/**
 * What only the packages of leyyo use of a connection (`nam.1.6`).
 * @internal
 */
export interface BillingBaseLeyyo<O> {
  /** The options of the connection, read from its config on the first call (after the load). */
  options(): O;
  /** What `.native(...)` gave the driver; `undefined` without it. */
  readonly library: unknown;
  /**
   * Whether the connection opens at start: `BILLING_EAGER`, else its own `eager`. Reads its
   * options (after the config load).
   */
  isEager(): boolean;
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** A subscription a driver found by the mark of a key, with what `sendOnce` compares. */
export interface BillingMade<T> {
  readonly answer: T;
  /** The mark of what was asked for (`orderMarkOf`), as the provider kept it. */
  readonly orderMark: unknown;
  /** The items of today, compared only when there is no mark. */
  readonly items: readonly BillingItem[];
}

/** The units of an interval in the ones they are made of. */
const LENGTHS: Readonly<Record<BillingInterval['unit'], readonly ['day' | 'month', number]>> = {
  day: ['day', 1],
  week: ['day', 7],
  month: ['month', 1],
  year: ['month', 12],
};

/**
 * A named connection to a provider that keeps subscriptions and bills them (Stripe Billing, Paddle
 * Billing, Mollie): the provider owns the state, renews, retries a failed payment and makes the
 * invoices; Leyyo keeps nothing and has no billing engine of its own. Every operation checks its
 * request and turns it into a wire form before the driver gets it, so every driver gets the same
 * input and no invalid request reaches a provider; the base gives every driver the same setup,
 * lifecycle, health check, call limit, idempotency key, metrics and error mapping. The lifecycle
 * reads its config at bootstrap and opens it on its first operation (at bootstrap when it is
 * eager), and closes it at shutdown.
 *
 * Prices are named by the provider's own ids; a driver without a catalog takes the plan with the
 * request (`inline-plans`). What a provider lacks is refused with `BillingUnsupportedError` before
 * any call, read from the driver's `features`.
 */
export abstract class BillingBase<
  N = unknown,
  O extends BillingOptions = BillingOptions,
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
   * developer error at start. Read by `BillingHost` to decide when the connection opens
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

  /** The name of the connection, unique among the billing connections of the process. */
  readonly name: string;
  /** The driver, e.g. `paypal`. */
  readonly tech: string;
  /** What the driver can do; anything outside it fails with `BillingUnsupportedError`. */
  abstract readonly features: readonly BillingFeature[];
  /**
   * The operations whose idempotency key the provider takes, so that a call again with the same
   * key does the work once: every operation that carries a key by default. A driver whose provider
   * has no keys (Paddle) lists none. Only the errors of these carry `idempotencyKey`.
   */
  readonly idempotentOperations: readonly BillingOperation[] = KEYED;
  /**
   * How long the provider keeps the key of an operation that would move money again after it, for
   * `firstTriedAt`; 0 for one without keys. An operation is left out when the provider keeps its
   * keys for good, its state refuses a repeat, or the driver finds the first one by its mark
   * (`sendOnce`).
   */
  readonly keyLifetimesMs: Readonly<Partial<Record<BillingOperation, number>>> = {};
  private readonly _billingSettings: BillingSettings<O, C>;
  private readonly _billingLibrary: unknown;
  /** The connection as the wire builder names it in its errors. */
  private readonly _billingWire: { readonly name: string; readonly driver: string };
  /** The connection's own hooks, from `.hook(...)` of its setup. */
  private readonly _billingHooks: HookSet<BillingHook> | undefined;
  private _billingResolved: O | undefined;
  private _billingLeyyo: BillingBaseLeyyo<O> | undefined;
  private _billingNative: N | undefined;
  /** Errors of failures before a change was sent (`notSent`); told as they are. */
  private readonly _billingNotSent = new WeakSet<BaseError>();
  /** The connect on its way: a second `connect` joins it, `close` waits for it. */
  private _billingConnecting: Promise<void> | undefined;
  /** When the connection opened, epoch milliseconds, for the `closed` hook. */
  private _billingOpenedAt = 0;

  /**
   * Takes the driver, the name, where the settings come from, what `.native(...)` gave and the
   * hooks `.hook(...)` gave. Options given in code are checked here; a config when it is read.
   * @throws {DeveloperError} `leyyo.billing.invalid-name`.
   */
  protected constructor(
    tech: string,
    name: string | undefined,
    settings: BillingSettings<O, C>,
    library?: unknown,
    hooks?: HookSet<BillingHook>,
  ) {
    const given = name ?? BILLING_DEFAULT_NAME;
    if (!NAME.test(given)) {
      throw new DeveloperError(
        'leyyo.billing.invalid-name',
        'A billing connection name is kebab-case',
        {
          name: given,
          hint: 'The name keys the connection in the pool, its config prefix and its metrics; it is lowercase kebab-case.',
          fix: "Give a kebab-case name: BillingStripe.named('eu').configure({ ... }), or leave it out for 'main'.",
        },
      );
    }
    this.tech = tech;
    this.name = given;
    this._billingWire = { name: given, driver: tech };
    this._billingSettings = settings;
    this._billingLibrary = library;
    this._billingHooks = hooks;
    if ('options' in settings) {
      this._reportTransport(settings.options);
    }
  }

  /**
   * The view of the connection for the packages of leyyo.
   * @internal
   */
  get $leyyo(): BillingBaseLeyyo<O> {
    this._billingLeyyo ??= {
      options: () => this.resolved(),
      library: this._billingLibrary,
      isEager: () =>
        (this._billingAreaSettings()?.eager ??
          this.resolved().eager ??
          (this.constructor as { defaultEager?: boolean }).defaultEager) === true,
    };
    return this._billingLeyyo;
  }

  /**
   * The client of the driver's library (an `HttpClient`), for what Leyyo does not offer: one
   * object for the process.
   * @throws {DeveloperError} `leyyo.billing.not-open` before `connect`.
   */
  get native(): N {
    if (this._billingNative === undefined) {
      throw new DeveloperError(
        'leyyo.billing.not-open',
        'The native client exists once the connection is open',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The client of the library is made when the connection opens: on its first operation, at bootstrap when it is eager, or by connect().',
          fix: 'Await connection.connect() before reading native, read it after an operation, or open the connection at start with .configure({ eager: true }) (BILLING_EAGER=true).',
        },
      );
    }
    return this._billingNative;
  }

  /** What the driver does with its provider: the `static direction` of its class. */
  get direction(): ConnectionDirection {
    return (this.constructor as { direction?: ConnectionDirection }).direction ?? 'outbound';
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._billingNative !== undefined;
  }

  /** Whether the driver can do the feature (an operation, or a part of a request). */
  supports(feature: BillingFeature): boolean {
    return this.features.includes(feature);
  }

  /**
   * Makes a subscription on the server, for a customer the provider already has a payment method
   * of. When the first payment needs the customer (3-D Secure) or fails, the subscription is
   * `incomplete` with its `paymentUrl`. A customer without a payment method subscribes through
   * `checkout`.
   * @throws {BillingInvalidError} for a wrong request, {BillingUnsupportedError} for a part the
   * driver lacks, both before anything is sent; {BillingDeclinedError} when the first payment was
   * declined; {BillingOutcomeUnknownError} when it may or may not have been made; the other error
   * classes, mapped from the library's error.
   */
  subscribe(request: BillingSubscribeRequest): Promise<BillingSubscription> {
    return this._billingKeyed('subscribe', request, (signal, native, keep) => {
      const wire = {
        ...billingWireBuilder.subscribe(request, this._billingWire),
        isKeyGiven: request.idempotencyKey !== undefined,
      };
      this._billingCheckOrder(wire, 'subscribe');
      keep(wire.idempotencyKey);
      return this.createSubscription?.(native, wire, signal) ?? this._billingMissing('subscribe');
    });
  }

  /**
   * Opens a page of the provider where the customer gives a payment method and subscribes; send the
   * customer to its `url`. The subscription is made when the customer is done: the notification
   * (`verify`, `created`) tells its id, with the `reference` of the request.
   * @throws {BillingInvalidError}, {BillingUnsupportedError} before anything is sent; the other
   * error classes, mapped from the library's error.
   */
  checkout(request: BillingCheckoutRequest): Promise<BillingCheckout> {
    return this._billingKeyed('checkout', request, (signal, native, keep) => {
      const wire = billingWireBuilder.checkout(request, this._billingWire);
      this._billingCheckOrder(wire, 'checkout');
      keep(wire.idempotencyKey);
      return this.createCheckout?.(native, wire, signal) ?? this._billingMissing('checkout');
    });
  }

  /**
   * Reads a subscription by its id (`BillingSubscription.id`, `BillingEvent.subscriptionId`).
   * @throws {BillingNotFoundError} when the provider knows no such subscription; the other error
   * classes.
   */
  get(subscriptionId: string): Promise<BillingSubscription> {
    return this._billingRun(
      'get',
      (signal, native) =>
        this.readSubscription?.(
          native,
          billingWireBuilder.id(subscriptionId, 'subscription-id', this._billingWire, 'get'),
          signal,
        ) ?? this._billingMissing('get'),
    );
  }

  /**
   * The subscriptions of a customer, the ones that are over included, newest first; at most the
   * newest 1000.
   * @throws {BillingNotFoundError} and the other error classes.
   */
  list(customerId: string): Promise<readonly BillingSubscription[]> {
    return this._billingRun(
      'list',
      (signal, native) =>
        this.listSubscriptions?.(
          native,
          billingWireBuilder.id(customerId, 'customer-id', this._billingWire, 'list'),
          signal,
        ) ?? this._billingMissing('list'),
    );
  }

  /**
   * Changes what a subscription bills: `items` is the whole list after the change (a price that
   * stays keeps its quantity when none is given). `proration` says how the rest of the period is
   * billed.
   * @throws {BillingInvalidError}, {BillingUnsupportedError} before anything is sent;
   * {BillingRejectedError} for a subscription that is over; {BillingDeclinedError} when the
   * difference could not be taken; the other error classes.
   */
  change(request: BillingChangeRequest): Promise<BillingSubscription> {
    return this._billingKeyed('change', request, (signal, native, keep) => {
      const wire = billingWireBuilder.change(request, this._billingWire);
      this._billingCheckItems(wire.items, 'change');
      if (wire.proration !== undefined) {
        this._billingAssertFeature('proration', 'change');
      }
      keep(wire.idempotencyKey);
      return this.changeSubscription?.(native, wire, signal) ?? this._billingMissing('change');
    });
  }

  /**
   * Cancels a subscription: `period-end` lets the customer keep what was paid (`endsAt` tells when
   * it ends; `resume` takes it back until then), `now` ends it at once, for good. Nothing is
   * refunded by it.
   * @throws {BillingUnsupportedError} for `period-end` of a driver without it;
   * {BillingRejectedError} for one that is over; the other error classes.
   */
  cancel(request: BillingCancelRequest): Promise<BillingSubscription> {
    return this._billingRun('cancel', (signal, native) => {
      const wire = billingWireBuilder.stop(request, this._billingWire, 'cancel');
      if (wire.at === 'period-end') {
        this._billingAssertFeature('cancel-at-period-end', 'cancel');
      }
      return this.cancelSubscription?.(native, wire, signal) ?? this._billingMissing('cancel');
    });
  }

  /**
   * Pauses a subscription: nothing is billed and it is `paused` until `resume`.
   * @throws {BillingUnsupportedError} for a moment the driver lacks; {BillingRejectedError} when
   * the provider cannot pause it in its state; the other error classes.
   */
  pause(request: BillingPauseRequest): Promise<BillingSubscription> {
    return this._billingRun('pause', (signal, native) => {
      const wire = billingWireBuilder.stop(request, this._billingWire, 'pause');
      this._billingAssertFeature(wire.at === 'now' ? 'pause-now' : 'pause-at-period-end', 'pause');
      return this.pauseSubscription?.(native, wire, signal) ?? this._billingMissing('pause');
    });
  }

  /**
   * Lets a subscription go on: a paused one is billed again (its first payment may be taken at
   * once), a cancel or a pause that is scheduled is taken back. One that goes on anyway is answered
   * as it is.
   * @throws {BillingRejectedError} for one that is over; {BillingDeclinedError} when the payment
   * was declined; the other error classes.
   */
  resume(request: BillingResumeRequest): Promise<BillingSubscription> {
    return this._billingKeyed('resume', request, (signal, native, keep) => {
      const wire = billingWireBuilder.resume(request, this._billingWire);
      keep(wire.idempotencyKey);
      return this.resumeSubscription?.(native, wire, signal) ?? this._billingMissing('resume');
    });
  }

  /**
   * The newest invoices of a subscription, newest first; the payments of a provider without
   * invoices (Mollie).
   * @throws {BillingNotFoundError} and the other error classes.
   */
  invoices(request: BillingInvoicesRequest): Promise<readonly BillingInvoice[]> {
    return this._billingRun(
      'invoices',
      (signal, native) =>
        this.listInvoices?.(
          native,
          billingWireBuilder.invoices(request, this._billingWire),
          signal,
        ) ?? this._billingMissing('invoices'),
    );
  }

  /**
   * A link to the provider's page where the customer changes its payment method, reads its
   * invoices and cancels. Check that the customer is the signed-in user's before you ask for it:
   * whoever has the link is the customer.
   * @throws {BillingNotFoundError} and the other error classes.
   */
  portal(request: BillingPortalRequest): Promise<BillingPortal> {
    return this._billingRun(
      'portal',
      (signal, native) =>
        this.createPortal?.(
          native,
          billingWireBuilder.portal(request, this._billingWire),
          signal,
        ) ?? this._billingMissing('portal'),
    );
  }

  /**
   * Tells the provider what a customer used, for a price billed by it (`isMetered`): `value` is
   * added to the `meter` of the customer. Give an `idempotencyKey` of your own (the id of the job or
   * the call that was used), so telling it again counts once. The provider may check it later than
   * it answers (Stripe): a wrong customer or meter then comes as its own notification, not as an
   * error here.
   * @throws {BillingInvalidError}, {BillingUnsupportedError} before anything is sent;
   * {BillingOutcomeUnknownError} when it may or may not have been counted; the other error classes.
   */
  recordUsage(request: BillingUsageRequest): Promise<void> {
    return this._billingKeyed('record-usage', request, (signal, native, keep) => {
      const wire = billingWireBuilder.usage(request, this._billingWire);
      keep(wire.idempotencyKey);
      return this.sendUsage?.(native, wire, signal) ?? this._billingMissing('record-usage');
    });
  }

  /**
   * Verifies a notification (a webhook) of the provider and maps it into billing events: the
   * signature over the raw body (an HMAC compared in constant time), or the provider's own
   * confirmation. Its headers and raw body go in as they came; nothing of it is trusted before
   * this. An event that is not about a subscription is answered with its `type` only.
   * @throws {BillingSignatureError} when it cannot be verified; {BillingInvalidError} for an empty
   * or too large body.
   */
  verify(notification: PaymentNotification): Promise<readonly BillingEvent[]> {
    return this._billingRun(
      'verify',
      (signal, native) =>
        this.verifyNotification?.(
          native,
          billingWireBuilder.notification(notification, this._billingWire),
          signal,
        ) ?? this._billingMissing('verify'),
    );
  }

  /**
   * Opens the connection: its first operation does (through `connections` of `@leyyo/core`), or
   * `BillingHost` at bootstrap for an eager one, after the config is loaded. Does nothing when it
   * is open; a call while one opens waits for that one.
   * @throws {BillingUnavailableError} and the other error classes, mapped from the library's error.
   * @param signal aborts the open (the deadline of a shared first open, `CONNECTIONS_OPEN_TIMEOUT_MS`
   * of `@leyyo/core`): it fails at once, so the next call opens again, and a client that opens
   * anyway is closed.
   */
  async connect(signal?: AbortSignal): Promise<void> {
    if (this._billingNative !== undefined) {
      return;
    }
    // A missing or wrong config is the config's error, never one of the provider.
    this.resolved();
    // One open at a time: concurrent calls share it, so the driver never opens two clients.
    const connecting = (this._billingConnecting ??= this._billingConnect(signal));
    try {
      await connecting;
    } finally {
      if (this._billingConnecting === connecting) {
        this._billingConnecting = undefined;
      }
    }
  }

  /**
   * Closes the connection; the lifecycle calls it at shutdown. Does nothing when it is closed. A
   * connect on its way is waited for, and the client it opened is closed.
   * @throws {BillingProviderError} and the other error classes, mapped from the library's error.
   */
  async close(): Promise<void> {
    // A connect on its way ends first, so the client it opens is closed here, never left open.
    await this._billingConnecting?.catch(() => undefined);
    const native = this._billingNative;
    if (native === undefined) {
      return;
    }
    this._billingNative = undefined;
    try {
      await this.disconnect(native);
    } catch (e) {
      throw this.mapError(e, 'close');
    } finally {
      sourceHookTool.closed(billingHooks, {
        area: 'billing',
        tech: this.tech,
        name: this.name,
        openedAt: this._billingOpenedAt,
        own: this._billingHooks,
      });
    }
  }

  /**
   * The health check: the driver's cheapest call that proves the provider answers, within
   * `callTimeoutMs`; a driver without one only checks that the connection is open.
   * @throws {BillingUnavailableError} when the connection is not open, and the other error
   * classes, mapped from the library's error.
   */
  async ping(): Promise<void> {
    const connection = connections.find('billing', this.name);
    try {
      const native = this.getOpenNative('ping');
      await this._billingWithin('ping', (signal) => this.pingServer(native, signal));
      connection?.report();
    } catch (e) {
      throw this._billingReported(e, 'ping', connection);
    }
  }

  /**
   * Turns an error of the library into an error class of the package, the original as its cause;
   * for errors of the native client. An error of the package's classes and a `DeveloperError` come
   * back as they are; another error of the platform (an error of `HttpClient` of `@leyyo/http`)
   * goes through the driver's `errorClassOf` first, and comes back as it is when the driver does
   * not map it. `BillingOutcomeUnknownError` is only for an operation that changes something; for
   * any other `op` it is `BillingUnavailableError`. On an operation that changes something,
   * whatever is no clear refusal is `BillingOutcomeUnknownError` too: a 500, 502 or 503, an answer
   * that cannot be read (`reason: 'unreadable-answer'`), an error nobody mapped.
   */
  mapError(e: unknown, op = 'native'): BaseError {
    return this._billingMapped(e, op, this._billingChanges(op));
  }

  /** `mapError`, for a failure that may have left a change behind (`isChange`) or surely did not. */
  private _billingMapped(e: unknown, op: string, isChange: boolean): BaseError {
    if (e instanceof DeveloperError || OUTCOMES.some(([cls]) => e instanceof cls)) {
      return e as BaseError;
    }
    const params = { connection: this.name, driver: this.tech, op };
    const cls = this._billingClassFor(this.errorClassOf(e), e, isChange);
    if (cls !== undefined) {
      // The class takes none of the library error's params (its URL, its status): only these.
      const reason = this.errorReasonOf(e);
      return cls.from(e, { ...params, ...(reason === undefined ? {} : { reason }) });
    }
    // The client stopped reading an answer that was too large: the request had arrived.
    if (e instanceof BaseError && !(isChange && e.name === TOO_LARGE)) {
      return e;
    }
    return isChange
      ? BillingOutcomeUnknownError.from(e, { ...params, reason: 'unreadable-answer' })
      : BillingProviderError.from(e, params);
  }

  /**
   * The class of a mapped error for its operation. A read that broke off changed nothing: the
   * provider could not be reached, nothing more. A change the provider failed on its side (500,
   * 502, 503) may have been made: its outcome is unknown, never "unavailable", so a caller
   * reconciles (`get`, the idempotency key) instead of trying again with a new key.
   */
  private _billingClassFor(
    given: BillingErrorClass | undefined,
    e: unknown,
    isChange: boolean,
  ): BillingErrorClass | undefined {
    if (given === BillingOutcomeUnknownError) {
      return isChange ? given : BillingUnavailableError;
    }
    const status = this.statusOf(e);
    // An answer that says neither yes nor no: a 2xx that cannot be read, a redirect, another 5xx.
    const isUnclear =
      given === BillingProviderError &&
      (status === undefined || status < 400 || (status >= 500 && !NOT_DONE.has(status)));
    const isFailed =
      given === BillingUnavailableError && status !== undefined && MAYBE_DONE.has(status);
    return isChange && (isUnclear || isFailed) ? BillingOutcomeUnknownError : given;
  }

  /** Whether `op` changes something at the provider. */
  private _billingChanges(op: string): boolean {
    return (CHANGING as readonly string[]).includes(op);
  }

  /**
   * The class of a failure the provider answered on its side (an internal error, a service that is
   * unavailable) without an HTTP status of its own, for a driver that reads it from the body (a
   * GraphQL error, an error code with a `200`): `BillingOutcomeUnknownError` for an operation that
   * changes something, since the provider may have done the work; else `cls`.
   */
  protected classOfFailure(op: string, cls: BillingErrorClass): BillingErrorClass {
    return this._billingChanges(op) ? BillingOutcomeUnknownError : cls;
  }

  /**
   * The error of an operation that failed before its change was sent (its connection did not open, a read it needs failed),
   * mapped as one of a read: never `BillingOutcomeUnknownError`, since nothing can have been done. A
   * read that ran out of time stays `BillingTimeoutError`.
   */
  protected notSent(e: unknown, op: BillingOperation): BaseError {
    const mapped = this._billingMapped(e, op, false);
    const error =
      mapped instanceof BillingOutcomeUnknownError
        ? BillingUnavailableError.from(mapped, { connection: this.name, driver: this.tech, op })
        : mapped;
    this._billingNotSent.add(error);
    return error;
  }

  /**
   * Runs `read`, what a change does before it sends anything: the read of the subscription, with the
   * checks of its answer. Its failure is told as `notSent` tells it.
   */
  protected async readFirst<T>(op: BillingOperation, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (e) {
      throw this.notSent(e, op);
    }
  }

  /** The mark of an idempotency key that a provider keeps with what was made: a hash of it. */
  protected markOf(wire: { readonly idempotencyKey: string }): string {
    return paymentKeyTool.markOf(wire.idempotencyKey);
  }

  /**
   * Sends a change whose provider forgets the key after a time and can keep a mark of it
   * (`markOf`) with what was made. With a key of the caller's own (`isKeyGiven`) `find` looks for
   * that one first and it is answered, so a late repeat does nothing twice; one
   * that was asked for with something else (`orderMarkOf`) is not.
   * A key the provider knows with another body (`isReused`) is looked up again.
   * @throws {BillingOutcomeUnknownError} `unknown-key` when what has the mark is not what the request
   * asks for, when the lookup could not read everything, and when a refused key is found nowhere.
   */
  protected sendOnce<T>(
    wire: WireSubscribe,
    op: BillingOperation,
    find: () => Promise<PaymentKeyLookup<BillingMade<T>>>,
    send: () => Promise<T>,
    isReused: (error: unknown, mapped: BaseError) => boolean,
  ): Promise<T> {
    return paymentKeyTool.once<T, BillingMade<T>>({
      isKeyGiven: wire.isKeyGiven === true,
      find: () => this.readFirst(op, find),
      isSame: (made) => this._isMadeFor(wire, made),
      send,
      isReused: (e) => isReused(e, this.mapError(e, op)),
      unknown: (cause) => this.unknownKey(op, cause),
    });
  }

  /** The error of a key that cannot be told: nothing was sent, or the provider refused the key. */
  protected unknownKey(op: BillingOperation, cause?: unknown): BillingOutcomeUnknownError {
    const params = { connection: this.name, driver: this.tech, op, reason: 'unknown-key' };
    return cause === undefined
      ? new BillingOutcomeUnknownError(params)
      : BillingOutcomeUnknownError.from(this.mapError(cause, op), params);
  }

  /**
   * The mark of what a subscription was asked for with: the items, the trial and the coupon. Kept
   * with it at its creation only, so a later `change` of the items does not hide it from a repeat.
   */
  protected orderMarkOf(wire: WireBillingOrder): string {
    const items = wire.items.map(({ priceId = '', plan, quantity = 1 }) =>
      JSON.stringify([
        priceId,
        ...(plan === undefined
          ? []
          : [plan.amount.value, plan.amount.currency, this._lengthOf(plan.interval)]),
        quantity,
      ]),
    );
    const { idempotencyKey, trialDays = 0, coupon = '' } = wire;
    return paymentKeyTool.markOf(idempotencyKey, String(trialDays), coupon, ...items.sort());
  }

  private _isMadeFor(wire: WireSubscribe, made: BillingMade<unknown>): boolean {
    if (made.orderMark !== undefined) {
      return made.orderMark === this.orderMarkOf(wire);
    }
    const { items } = wire;
    const left = [...made.items];
    return (
      items.length === left.length &&
      items.every((item) => {
        const index = left.findIndex((m) => this._isItem(item, m));
        return index >= 0 && left.splice(index, 1).length === 1;
      })
    );
  }

  private _isItem(asked: WireBillingItem, made: BillingItem): boolean {
    const { plan, priceId } = asked;
    const isPlan =
      plan === undefined ||
      (made.unitAmount?.value === plan.amount.value &&
        made.unitAmount.currency === plan.amount.currency &&
        made.interval !== undefined &&
        this._lengthOf(made.interval) === this._lengthOf(plan.interval));
    // A provider takes 1 for a missing quantity, and gives none for a price of usage.
    return (
      isPlan &&
      (priceId === undefined || made.priceId === priceId) &&
      (made.quantity ?? 1) === (asked.quantity ?? 1)
    );
  }

  /** An interval in one text for all that are as long: 12 months are a year, 7 days a week. */
  private _lengthOf({ unit, count = 1 }: BillingInterval): string {
    const [base, times] = LENGTHS[unit];
    return `${String(count * times)} ${base}`;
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
  protected transportOf(_options: O): readonly BillingTransport[] {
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
    const prefix = `BILLING_${this.tech.replace(/-/g, '_').toUpperCase()}`;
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
        setting: `the address of the billing connection (${prefix}_*), or ${prefix}_INSECURE_REASON`,
      });
    }
  }

  /**
   * The options, resolved once: those given in code, or the values of the config, read after the
   * config is loaded. Drivers read them when they open, never in their constructor.
   * @throws {ConfigLoadError}, {DeveloperError} `leyyo.core.config.wrong-config`.
   */
  protected resolved(): O {
    if (this._billingResolved === undefined) {
      const read = sourceSettings.read(this._billingSettings, { area: 'billing', name: this.name });
      const options = 'options' in read ? read.options : this.toOptions(read.config);
      if (!('options' in read)) {
        // Options in code were checked at attach; a driver may turn the config's values.
        this._reportTransport(options);
      }
      this._billingResolved = options;
    }
    return this._billingResolved;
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
   * socket error), for the `errorClassOf` of a driver: `BillingUnavailableError` only when its code
   * (the causes included) says the connection was never made (no address, no route, refused, no
   * connection in time, a refused certificate); any other failure, also one without a code, may
   * have come after the request was sent, so it is `BillingOutcomeUnknownError`. `mapError` makes
   * the latter `BillingUnavailableError` for an operation that changes nothing.
   */
  protected classOfNetwork(e: unknown): BillingErrorClass {
    return this._billingNeverSent(e) ? BillingUnavailableError : BillingOutcomeUnknownError;
  }

  /**
   * The error class of an HTTP status of a billing API, for the `errorClassOf` of an HTTP driver:
   * 401 and 403 `BillingAuthenticationError`, 402 `BillingDeclinedError`, 404
   * `BillingNotFoundError`, 409 `BillingConflictError`, 429 `BillingQuotaError`, 408 and 504
   * `BillingTimeoutError`, 502 and 503 `BillingUnavailableError`, the other 4xx
   * `BillingRejectedError` (the base checked the request, so the provider refused it), anything
   * else `BillingProviderError`. A driver checks the provider's own error codes first. On an
   * operation that changes something `mapError` makes a 500, 502 or 503
   * `BillingOutcomeUnknownError`.
   */
  protected classOfStatus(status: number): BillingErrorClass {
    const known = STATUSES[status];
    if (known !== undefined) {
      return known;
    }
    return status >= 400 && status < 500 ? BillingRejectedError : BillingProviderError;
  }

  /** How far the timestamp of a signed notification may be from now unless the options say. */
  protected readonly defaultWebhookToleranceMs: number = BILLING_WEBHOOK_TOLERANCE_MS;

  /** The timestamp tolerance of signed notifications: the options', else the driver's default. */
  protected get webhookToleranceMs(): number {
    return this.resolved().webhookToleranceMs ?? this.defaultWebhookToleranceMs;
  }

  /**
   * Refuses a field the provider cannot take, before the call.
   * @throws {BillingInvalidError} with the `field`.
   */
  protected refuse(op: BillingOperation, field: string): never {
    throw new BillingInvalidError({ connection: this.name, driver: this.tech, op, field });
  }

  /**
   * Fails the verification of a notification.
   * @throws {BillingSignatureError} with the `reason` (never the signature or the secret).
   */
  protected unverified(reason: string): never {
    throw new BillingSignatureError({
      connection: this.name,
      driver: this.tech,
      op: 'verify',
      reason,
    });
  }

  /** What `.native(...)` gave the driver; `undefined` without it. */
  protected get library(): unknown {
    return this._billingLibrary;
  }

  /**
   * The native client of an open connection.
   * @throws {BillingUnavailableError} when the connection is not open.
   */
  protected getOpenNative(op: string): N {
    if (this._billingNative === undefined) {
      throw new BillingUnavailableError({ connection: this.name, driver: this.tech, op });
    }
    return this._billingNative;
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
  /** The error class of a library error; `undefined` for `BillingProviderError`. */
  protected abstract errorClassOf(e: unknown): BillingErrorClass | undefined;

  /**
   * The provider's code of a library error (`resource_missing`), the `reason` of the mapped class,
   * which a caller sees; never a message, an id or a value of the customer.
   * None by default.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; drivers override it
  protected errorReasonOf(_e: unknown): string | undefined {
    return undefined;
  }

  /** `subscribe` of a driver with the feature. `signal` aborts at `callTimeoutMs`. */
  protected createSubscription?(
    native: N,
    wire: WireSubscribe,
    signal: AbortSignal,
  ): Promise<BillingSubscription>;

  /** `checkout` of a driver with the feature. */
  protected createCheckout?(
    native: N,
    wire: WireBillingCheckout,
    signal: AbortSignal,
  ): Promise<BillingCheckout>;

  /** `get` of a driver with the feature. */
  protected readSubscription?(
    native: N,
    subscriptionId: string,
    signal: AbortSignal,
  ): Promise<BillingSubscription>;

  /** `list` of a driver with the feature: every page, up to 1000 subscriptions. */
  protected listSubscriptions?(
    native: N,
    customerId: string,
    signal: AbortSignal,
  ): Promise<readonly BillingSubscription[]>;

  /** `change` of a driver with the feature. */
  protected changeSubscription?(
    native: N,
    wire: WireChange,
    signal: AbortSignal,
  ): Promise<BillingSubscription>;

  /** `cancel` of a driver with the feature. */
  protected cancelSubscription?(
    native: N,
    wire: WireStop,
    signal: AbortSignal,
  ): Promise<BillingSubscription>;

  /** `pause` of a driver with the feature. */
  protected pauseSubscription?(
    native: N,
    wire: WireStop,
    signal: AbortSignal,
  ): Promise<BillingSubscription>;

  /** `resume` of a driver with the feature. */
  protected resumeSubscription?(
    native: N,
    wire: WireResume,
    signal: AbortSignal,
  ): Promise<BillingSubscription>;

  /** `invoices` of a driver with the feature: the newest `wire.limit`, newest first. */
  protected listInvoices?(
    native: N,
    wire: WireInvoices,
    signal: AbortSignal,
  ): Promise<readonly BillingInvoice[]>;

  /** `portal` of a driver with the feature. */
  protected createPortal?(native: N, wire: WirePortal, signal: AbortSignal): Promise<BillingPortal>;

  /** `recordUsage` of a driver with the feature `record-usage`. */
  protected sendUsage?(native: N, wire: WireUsage, signal: AbortSignal): Promise<void>;

  /** `verify`: checks the notification and maps it; `unverified(...)` when it cannot be trusted. */
  protected verifyNotification?(
    native: N,
    wire: WireBillingNotification,
    signal: AbortSignal,
  ): Promise<readonly BillingEvent[]>;

  /**
   * A driver that lists an operation without its method.
   * @throws {DeveloperError} `leyyo.billing.missing-operation`.
   */
  private _billingMissing(op: BillingOperation): never {
    throw new DeveloperError(
      'leyyo.billing.missing-operation',
      `The driver lists ${op} in its features but does not implement it`,
      {
        connection: this.name,
        driver: this.tech,
        op,
        hint: 'Every operation a driver lists in its features has its protected method; the base calls it only for listed features.',
        fix: `Implement the method of ${op} in the driver, or take ${op} out of its features.`,
      },
    );
  }

  /** @throws {BillingUnsupportedError} when the driver lacks the feature. */
  private _billingAssertFeature(feature: BillingFeature, op: BillingOperation): void {
    if (!this.supports(feature)) {
      throw new BillingUnsupportedError({
        connection: this.name,
        driver: this.tech,
        op: feature,
        operation: op,
      });
    }
  }

  /** @throws {BillingUnsupportedError} for a part of a new subscription the driver lacks. */
  private _billingCheckOrder(wire: WireBillingOrder, op: BillingOperation): void {
    this._billingCheckItems(wire.items, op);
    if (wire.trialDays !== undefined) {
      this._billingAssertFeature('trial', op);
    }
    if (wire.coupon !== undefined) {
      this._billingAssertFeature('coupon', op);
    }
  }

  /** @throws {BillingUnsupportedError} for a form of items the driver lacks. */
  private _billingCheckItems(items: readonly WireBillingItem[], op: BillingOperation): void {
    if (items.length > 1) {
      this._billingAssertFeature('several-items', op);
    }
    for (const item of items) {
      this._billingAssertFeature(item.plan === undefined ? 'price-ids' : 'inline-plans', op);
      if ((item.quantity ?? 1) !== 1) {
        this._billingAssertFeature('quantities', op);
      }
      if (item.isMetered === true) {
        this._billingAssertFeature('metered-prices', op);
      }
    }
  }

  /** The settings of the area, `BILLING_*`; `undefined` before the config is loaded. */
  private _billingAreaSettings(): BillingConfig | undefined {
    return config.isLoaded ? config.get(BillingConfig) : undefined;
  }

  /**
   * Opens the client, or fails as soon as `signal` aborts; a client that still opens after that is
   * closed when it arrives.
   */
  private async _openWithin(signal: AbortSignal | undefined): Promise<N> {
    if (signal === undefined) {
      return this.open();
    }
    const params = { connection: this.name, driver: this.tech, op: 'connect', reason: 'aborted' };
    if (signal.aborted) {
      throw new BillingUnavailableError(params);
    }
    const aborted = Promise.withResolvers<never>();
    const state = { isAborted: false };
    const onAbort = (): void => {
      state.isAborted = true;
      aborted.reject(new BillingUnavailableError(params));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const opening = (async () => this.open())();
    try {
      return await Promise.race([opening, aborted.promise]);
    } catch (e) {
      if (state.isAborted) {
        // An open that fails late opened nothing; a client that fails to close is logged.
        void opening.then(
          (late) =>
            Promise.resolve()
              .then(() => this.disconnect(late))
              .catch((f: unknown) => {
                log.warn('a client that opened after its open was aborted failed to close', f, {
                  connection: this.name,
                  driver: this.tech,
                });
              }),
          () => undefined,
        );
      }
      throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Opens the client and reports it; the work of one `connect`, however many wait for it. */
  private async _billingConnect(signal: AbortSignal | undefined): Promise<void> {
    try {
      this._billingNative = await this._openWithin(signal);
    } catch (e) {
      throw this.mapError(e, 'connect');
    }
    this._billingOpenedAt = Date.now();
    sourceHookTool.opened(billingHooks, {
      area: 'billing',
      tech: this.tech,
      name: this.name,
      driver: this,
      settings: this._billingSettings,
      options: this.resolved(),
      library: this._billingLibrary,
      own: this._billingHooks,
    });
  }

  /**
   * Whether the failure says the connection was never made: one of `NEVER_SENT` as the code of the
   * error, of one of its causes or of the attempts of an `AggregateError`, at most 5 levels deep;
   * or a port that `fetch` refuses to call, which has no code.
   */
  private _billingNeverSent(e: unknown, depth = 0): boolean {
    if (typeof e !== 'object' || e === null || depth > 5) {
      return false;
    }
    const { code, cause, errors, message } = e as Readonly<Record<string, unknown>>;
    const own = e instanceof BaseError ? e.sensitive['code'] : code;
    return (
      (typeof own === 'string' && NEVER_SENT.has(own)) ||
      message === 'bad port' ||
      [
        cause,
        ...(Array.isArray(errors) ? (errors as unknown[]) : []),
        ...(e instanceof BaseError ? e.$causes : []),
      ].some((c) => this._billingNeverSent(c, depth + 1))
    );
  }

  /**
   * Runs an operation with an idempotency key: `work` hands the key of its checked request to
   * `keep`, so an error can tell it.
   */
  private _billingKeyed<T>(
    op: BillingOperation,
    { idempotencyKey: given, firstTriedAt }: BillingIdempotent,
    work: (signal: AbortSignal, native: N, keep: (key: string) => void) => Promise<T>,
  ): Promise<T> {
    let key = given;
    return this._billingRun(
      op,
      (signal, native) => {
        this._billingCheckTried(op, firstTriedAt, given !== undefined);
        return work(signal, native, (k) => {
          key = k;
        });
      },
      () => key,
    );
  }

  /**
   * Refuses a repeat whose provider forgot the key: it would do the work again.
   * @throws {BillingInvalidError} `first-tried-at` for no date, one in the future, or without the key of the first try;
   * {BillingOutcomeUnknownError} `key-expired`.
   */
  private _billingCheckTried(
    op: BillingOperation,
    firstTriedAt: Date | undefined,
    isKeyGiven: boolean,
  ): void {
    const age = paymentKeyTool.ageOf(firstTriedAt, this.keyLifetimesMs[op], isKeyGiven);
    if (age === 'invalid') {
      this.refuse(op, 'first-tried-at');
    }
    if (age === 'expired') {
      throw new BillingOutcomeUnknownError({
        connection: this.name,
        driver: this.tech,
        op,
        reason: 'key-expired',
      });
    }
  }

  /**
   * Runs an operation: fails at once while an optional connection is known to be down
   * (uncounted), maps the library's errors, tells the connection the result and counts it in
   * `billingMetrics`. An error of an operation of `idempotentOperations` carries its key
   * (`idempotencyKey`, the given or the generated one, read with `keyOf`), to repeat it safely.
   */
  private async _billingRun<T>(
    op: BillingOperation,
    work: (signal: AbortSignal, native: N) => Promise<T>,
    keyOf?: () => string | undefined,
  ): Promise<T> {
    const connection = connections.find('billing', this.name);
    // Down: fails at once, before the request is even checked.
    connection?.assertUp();
    const startedAt = performance.now();
    try {
      // A connection left for its first use opens here; concurrent first calls share one open.
      if (connection !== undefined && !this.isConnected) {
        await connection.ensureOpen();
      }
      const native = this.getOpenNative(op);
      const result = await this._billingWithin(op, (signal) => {
        // Every operation is a feature of its own name; a missing one is refused before its request.
        this._billingAssertFeature(op, op);
        return work(signal, native);
      });
      billingMetrics.measured(this.name, op, 'ok', (performance.now() - startedAt) / 1000);
      connection?.report();
      return result;
    } catch (e) {
      const mapped = this._billingReported(e, op, connection);
      const idempotencyKey = keyOf?.();
      if (
        idempotencyKey !== undefined &&
        this.idempotentOperations.includes(op) &&
        !(mapped instanceof DeveloperError) &&
        !(mapped instanceof BillingInvalidError) &&
        !(mapped instanceof BillingUnsupportedError)
      ) {
        mapped.params = { ...mapped.params, idempotencyKey };
      }
      billingMetrics.measured(
        this.name,
        op,
        this._billingOutcomeOf(mapped),
        (performance.now() - startedAt) / 1000,
      );
      throw mapped;
    }
  }

  /**
   * An answer the driver could not read (`BillingProviderError` of its own) after a change: the
   * provider took the request, so the outcome is unknown, never "failed". One that carries causes
   * (`halfDone`) already tells what was done.
   */
  private _billingUnclear(mapped: BaseError, op: string): BaseError {
    if (
      !this._billingChanges(op) ||
      !(mapped instanceof BillingProviderError) ||
      mapped.$causes.length > 0
    ) {
      return mapped;
    }
    return BillingOutcomeUnknownError.from(mapped, {
      reason: 'unreadable-answer',
      ...mapped.params,
    });
  }

  /**
   * The error of an operation, mapped, after telling the connection: only an error of the
   * package's own classes that reached the provider, never a wrong request, a missing feature or
   * a forged notification, nor an error that reached the operation from elsewhere.
   */
  private _billingReported(
    e: unknown,
    op: string,
    connection: { report(error?: unknown): void } | undefined,
  ): BaseError {
    const mapped =
      e instanceof BaseError && this._billingNotSent.has(e)
        ? e
        : this._billingUnclear(this.mapError(e, op), op);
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
   * `BillingTimeoutError`, whatever the driver does after.
   */
  private async _billingWithin<T>(
    op: string,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const limitMs = this.resolved().callTimeoutMs ?? BILLING_CALL_TIMEOUT_MS;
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
        reject(new BillingTimeoutError({ connection: this.name, driver: this.tech, op }));
      }, limitMs);
    });
    try {
      return await Promise.race([running, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The outcome label of a failed operation. */
  private _billingOutcomeOf(e: BaseError): BillingOutcome {
    return OUTCOMES.find(([cls]) => e instanceof cls)?.[1] ?? 'error';
  }
}
