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
import {
  type PaymentAmount,
  type PaymentKeyLookup,
  paymentKeyTool,
  type PaymentNotification,
} from '@leyyo/payment';
import type { Payout, PayoutEvent } from './answer.ts';
import { PayoutAuthenticationError } from './payout-authentication.error.ts';
import { PayoutConflictError } from './payout-conflict.error.ts';
import { PayoutInvalidError } from './payout-invalid.error.ts';
import { PayoutNotFoundError } from './payout-not-found.error.ts';
import { PayoutOutcomeUnknownError } from './payout-outcome-unknown.error.ts';
import { PayoutProviderError } from './payout-provider.error.ts';
import { PayoutQuotaError } from './payout-quota.error.ts';
import { PayoutRejectedError } from './payout-rejected.error.ts';
import { PayoutSignatureError } from './payout-signature.error.ts';
import { PayoutTimeoutError } from './payout-timeout.error.ts';
import { PayoutUnavailableError } from './payout-unavailable.error.ts';
import type { PayoutRecipientKind } from './payout-recipient-kind.ts';
import { PayoutConfig } from './config/payout.config.ts';
import { payoutHooks, type PayoutHook } from './hooks.ts';
import { payoutMetrics, type PayoutOperation, type PayoutOutcome } from './metrics.ts';
import type { PayoutCreateRequest, WirePayoutCreate, WirePayoutNotification } from './request.ts';
import { payoutWireBuilder } from './wire-builder.ts';

const log = logger.named('leyyo.payment.payout.PayoutBase');

/** One of the error classes a driver maps the errors of its library to. */
export type PayoutErrorClass =
  | typeof PayoutUnavailableError
  | typeof PayoutAuthenticationError
  | typeof PayoutQuotaError
  | typeof PayoutTimeoutError
  | typeof PayoutOutcomeUnknownError
  | typeof PayoutInvalidError
  | typeof PayoutRejectedError
  | typeof PayoutConflictError
  | typeof PayoutNotFoundError
  | typeof PayoutSignatureError
  | typeof PayoutProviderError;

/** The error classes of the package, with the outcome of an operation that failed with each. */
const OUTCOMES: readonly (readonly [PayoutErrorClass, PayoutOutcome])[] = [
  [PayoutInvalidError, 'invalid'],
  [PayoutRejectedError, 'rejected'],
  [PayoutConflictError, 'conflict'],
  [PayoutNotFoundError, 'not-found'],
  [PayoutSignatureError, 'signature'],
  [PayoutQuotaError, 'quota'],
  [PayoutTimeoutError, 'timeout'],
  [PayoutOutcomeUnknownError, 'outcome-unknown'],
  [PayoutUnavailableError, 'unavailable'],
  [PayoutAuthenticationError, 'authentication'],
  [PayoutProviderError, 'error'],
];

/**
 * The classes that say nothing about the provider's health: a wrong request or a forged
 * notification never reaches the connection's state.
 */
const UNREPORTED: readonly PayoutErrorClass[] = [PayoutInvalidError, PayoutSignatureError];

/**
 * The operations that change something and carry an idempotency key. A failure of the provider's
 * side on one of them leaves its outcome unknown.
 */
const CHANGING: readonly PayoutOperation[] = ['create'];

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
 * changes something they are `PayoutOutcomeUnknownError`, whatever class the driver gave.
 */
const MAYBE_DONE: ReadonlySet<number> = new Set([500, 502, 503]);

/** The error classes of HTTP statuses a payout API answers, for `classOfStatus`. */
const STATUSES: Readonly<Record<number, PayoutErrorClass>> = {
  400: PayoutRejectedError,
  401: PayoutAuthenticationError,
  402: PayoutRejectedError,
  403: PayoutAuthenticationError,
  404: PayoutNotFoundError,
  408: PayoutTimeoutError,
  409: PayoutConflictError,
  422: PayoutRejectedError,
  429: PayoutQuotaError,
  502: PayoutUnavailableError,
  503: PayoutUnavailableError,
  504: PayoutTimeoutError,
};

/** The name of a payout connection created without one. */
export const PAYOUT_DEFAULT_NAME = 'main';

/** How long an operation may take when the options give no `callTimeoutMs`: 1 minute. */
export const PAYOUT_CALL_TIMEOUT_MS = 60_000;

/**
 * The options every driver shares; a driver's options extend them. `0` turns a limit off.
 */
export interface PayoutOptions {
  /**
   * How long one operation may take, the provider's answer included: `PAYOUT_CALL_TIMEOUT_MS`
   * when missing, `0` for no limit. An operation that runs out of it fails with
   * `PayoutTimeoutError`; the provider may still have done it.
   */
  readonly callTimeoutMs?: number | undefined;
  /**
   * Whether the connection opens at start. Off by default: it opens on its first operation (or
   * `verify` of a notification), so its client is made only then, and a wrong secret shows there.
   * Its config is still read and checked at start. `PAYOUT_EAGER` wins over it.
   */
  readonly eager?: boolean | undefined;
  /**
   * The exception of the connection from the transport policy of `@leyyo/core` (`transportPolicy`,
   * common-1660): an address of the driver that leaves the machine without verified TLS (an
   * `http://` base URL off loopback) is refused at attach, or at start for a config, unless the
   * connection has `insecure: { reason }` (`PAYOUT_<DRIVER>_INSECURE_REASON`). The reason
   * is required in `staging` and `production`; every exception is warned about once and listed in
   * the health output (`transport-exceptions`).
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * An address a driver opens, as it reports it to the transport policy of `@leyyo/core`
 * (`transportOf`).
 */
export interface PayoutTransport {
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
export type PayoutSettings<O extends object, C extends object> = SourceSettings<O, C>;

/**
 * What only the packages of leyyo use of a connection (`nam.1.6`).
 * @internal
 */
export interface PayoutBaseLeyyo<O> {
  /** The options of the connection, read from its config on the first call (after the load). */
  options(): O;
  /** What `.native(...)` gave the driver; `undefined` without it. */
  readonly library: unknown;
  /**
   * Whether the connection opens at start: `PAYOUT_EAGER`, else its own `eager`. Reads its
   * options (after the config load).
   */
  isEager(): boolean;
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** A payout a driver found by the mark of a key, with what `sendOnce` compares. */
export interface PayoutMade<T> {
  readonly answer: T;
  readonly amount: PaymentAmount | undefined;
  /** Whether it goes to the recipient of the request; `false` when that cannot be told. */
  readonly isRecipient: boolean;
}

/**
 * A named connection to a provider that pays third parties from the account's balance (PayPal
 * Payouts, RazorpayX): a vendor, a seller, a customer owed a prize or a cashback. Settling the
 * account's own balance to its own bank (a "payout" of Stripe) is not this. Every operation checks
 * its request and turns it into a wire form before the driver gets it, so every driver gets the
 * same input and no invalid request reaches a provider; the base gives every driver the same
 * setup, lifecycle, health check, call limit, idempotency key, metrics and error mapping. The
 * lifecycle reads its config at bootstrap and opens it on its first operation (at bootstrap when
 * it is eager), and closes it at shutdown.
 *
 * A payout cannot be taken back once the recipient has the money, and a second call with a new
 * key pays twice: `create` always carries an idempotency key, and an error whose outcome is not
 * known carries it too.
 */
export abstract class PayoutBase<
  N = unknown,
  O extends PayoutOptions = PayoutOptions,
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
   * developer error at start. Read by `PayoutHost` to decide when the connection opens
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

  /** The name of the connection, unique among the payout connections of the process. */
  readonly name: string;
  /** The driver, e.g. `paypal`. */
  readonly tech: string;
  /**
   * How long the provider keeps the key of an operation that would move money again after it, for
   * `firstTriedAt`; 0 for one without keys. An operation is left out when the provider keeps its
   * keys for good, its state refuses a repeat, or the driver finds the first one by its mark
   * (`sendOnce`).
   */
  readonly keyLifetimesMs: Readonly<Partial<Record<PayoutOperation, number>>> = {};
  /**
   * The kinds of recipient the provider of the driver pays; a payout to another kind is refused
   * with `PayoutInvalidError` (`recipient`) before any call.
   */
  abstract readonly recipientKinds: readonly PayoutRecipientKind[];
  private readonly _payoutSettings: PayoutSettings<O, C>;
  private readonly _payoutLibrary: unknown;
  /** The connection as the wire builder names it in its errors. */
  private readonly _payoutWire: { readonly name: string; readonly driver: string };
  /** The connection's own hooks, from `.hook(...)` of its setup. */
  private readonly _payoutHooks: HookSet<PayoutHook> | undefined;
  private _payoutResolved: O | undefined;
  private _payoutLeyyo: PayoutBaseLeyyo<O> | undefined;
  private _payoutNative: N | undefined;
  /** The connect on its way: a second `connect` joins it, `close` waits for it. */
  private _payoutConnecting: Promise<void> | undefined;
  /** When the connection opened, epoch milliseconds, for the `closed` hook. */
  private _payoutOpenedAt = 0;

  /**
   * Takes the driver, the name, where the settings come from, what `.native(...)` gave and the
   * hooks `.hook(...)` gave. Options given in code are checked here; a config when it is read.
   * @throws {DeveloperError} `leyyo.payout.invalid-name`.
   */
  protected constructor(
    tech: string,
    name: string | undefined,
    settings: PayoutSettings<O, C>,
    library?: unknown,
    hooks?: HookSet<PayoutHook>,
  ) {
    const given = name ?? PAYOUT_DEFAULT_NAME;
    if (!NAME.test(given)) {
      throw new DeveloperError(
        'leyyo.payout.invalid-name',
        'A payout connection name is kebab-case',
        {
          name: given,
          hint: 'The name keys the connection in the pool, its config prefix and its metrics; it is lowercase kebab-case.',
          fix: "Give a kebab-case name: PayoutPaypal.named('eu').configure({ ... }), or leave it out for 'main'.",
        },
      );
    }
    this.tech = tech;
    this.name = given;
    this._payoutWire = { name: given, driver: tech };
    this._payoutSettings = settings;
    this._payoutLibrary = library;
    this._payoutHooks = hooks;
    if ('options' in settings) {
      this._reportTransport(settings.options);
    }
  }

  /**
   * The view of the connection for the packages of leyyo.
   * @internal
   */
  get $leyyo(): PayoutBaseLeyyo<O> {
    this._payoutLeyyo ??= {
      options: () => this.resolved(),
      library: this._payoutLibrary,
      isEager: () =>
        (this._payoutAreaSettings()?.eager ??
          this.resolved().eager ??
          (this.constructor as { defaultEager?: boolean }).defaultEager) === true,
    };
    return this._payoutLeyyo;
  }

  /**
   * The client of the driver's library (an `HttpClient`), for what Leyyo does not offer: one
   * object for the process.
   * @throws {DeveloperError} `leyyo.payout.not-open` before `connect`.
   */
  get native(): N {
    if (this._payoutNative === undefined) {
      throw new DeveloperError(
        'leyyo.payout.not-open',
        'The native client exists once the connection is open',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The client of the library is made when the connection opens: on its first operation, at bootstrap when it is eager, or by connect().',
          fix: 'Await connection.connect() before reading native, read it after an operation, or open the connection at start with .configure({ eager: true }) (PAYOUT_EAGER=true).',
        },
      );
    }
    return this._payoutNative;
  }

  /** What the driver does with its provider: the `static direction` of its class. */
  get direction(): ConnectionDirection {
    return (this.constructor as { direction?: ConnectionDirection }).direction ?? 'outbound';
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._payoutNative !== undefined;
  }

  /**
   * Sends money of the account to a third party. The provider takes the payout and pays it in its
   * own time: the answer is mostly `pending`; `get` or a notification (`verify`) tells how it
   * ended. The idempotency key (given or generated) goes to the provider, which pays once for it.
   * @throws {PayoutInvalidError} for a wrong request or a kind of recipient the driver does not
   * pay, before anything is sent; {PayoutRejectedError} when the provider refuses it (the balance,
   * the recipient, a limit); {PayoutOutcomeUnknownError} when it may or may not have been taken;
   * the other error classes, mapped from the library's error.
   */
  create(request: PayoutCreateRequest): Promise<Payout> {
    let key: string | undefined = request.idempotencyKey;
    return this._payoutRun(
      'create',
      (signal, native) => {
        const isKeyGiven = request.idempotencyKey !== undefined;
        const wire = {
          ...payoutWireBuilder.create(request, this._payoutWire, this.recipientKinds),
          isKeyGiven,
        };
        key = wire.idempotencyKey;
        this._payoutCheckTried('create', request.firstTriedAt, isKeyGiven);
        return this.createPayout(native, wire, signal);
      },
      () => key,
    );
  }

  /**
   * Reads a payout by the provider's id (`Payout.id` of `create`, `PayoutEvent.payoutId`).
   * @throws {PayoutInvalidError} for an id that cannot be one; {PayoutNotFoundError} when the
   * provider knows no such payout; the other mapped error classes.
   */
  get(payoutId: string): Promise<Payout> {
    return this._payoutRun('get', (signal, native) =>
      this.readPayout(
        native,
        payoutWireBuilder.payoutId(payoutId, this._payoutWire, 'get'),
        signal,
      ),
    );
  }

  /**
   * Verifies a notification (a webhook) of the provider and maps it into payout events: the
   * signature over the raw body (an HMAC compared in constant time), or the provider's own
   * confirmation. Its headers and raw body go in as they came; nothing of it is trusted before
   * this. An event that is not about a payout is answered with its `type` only.
   * @throws {PayoutSignatureError} when it cannot be verified; {PayoutInvalidError} for an empty
   * or too large body.
   */
  verify(notification: PaymentNotification): Promise<readonly PayoutEvent[]> {
    return this._payoutRun('verify', (signal, native) =>
      this.verifyNotification(
        native,
        payoutWireBuilder.notification(notification, this._payoutWire),
        signal,
      ),
    );
  }

  /**
   * Opens the connection: its first operation does (through `connections` of `@leyyo/core`), or
   * `PayoutHost` at bootstrap for an eager one, after the config is loaded. Does nothing when it
   * is open; a call while one opens waits for that one.
   * @throws {PayoutUnavailableError} and the other error classes, mapped from the library's error.
   * @param signal aborts the open (the deadline of a shared first open, `CONNECTIONS_OPEN_TIMEOUT_MS`
   * of `@leyyo/core`): it fails at once, so the next call opens again, and a client that opens
   * anyway is closed.
   */
  async connect(signal?: AbortSignal): Promise<void> {
    if (this._payoutNative !== undefined) {
      return;
    }
    // A missing or wrong config is the config's error, never one of the provider.
    this.resolved();
    // One open at a time: concurrent calls share it, so the driver never opens two clients.
    const connecting = (this._payoutConnecting ??= this._payoutConnect(signal));
    try {
      await connecting;
    } finally {
      if (this._payoutConnecting === connecting) {
        this._payoutConnecting = undefined;
      }
    }
  }

  /**
   * Closes the connection; the lifecycle calls it at shutdown. Does nothing when it is closed. A
   * connect on its way is waited for, and the client it opened is closed.
   * @throws {PayoutProviderError} and the other error classes, mapped from the library's error.
   */
  async close(): Promise<void> {
    // A connect on its way ends first, so the client it opens is closed here, never left open.
    await this._payoutConnecting?.catch(() => undefined);
    const native = this._payoutNative;
    if (native === undefined) {
      return;
    }
    this._payoutNative = undefined;
    try {
      await this.disconnect(native);
    } catch (e) {
      throw this.mapError(e, 'close');
    } finally {
      sourceHookTool.closed(payoutHooks, {
        area: 'payout',
        tech: this.tech,
        name: this.name,
        openedAt: this._payoutOpenedAt,
        own: this._payoutHooks,
      });
    }
  }

  /**
   * The health check: the driver's cheapest call that proves the provider answers, within
   * `callTimeoutMs`; a driver without one only checks that the connection is open.
   * @throws {PayoutUnavailableError} when the connection is not open, and the other error
   * classes, mapped from the library's error.
   */
  async ping(): Promise<void> {
    const connection = connections.find('payout', this.name);
    try {
      const native = this.getOpenNative('ping');
      await this._payoutWithin('ping', (signal) => this.pingServer(native, signal));
      connection?.report();
    } catch (e) {
      throw this._payoutReported(e, 'ping', connection);
    }
  }

  /**
   * Turns an error of the library into an error class of the package, the original as its cause;
   * for errors of the native client. An error of the package's classes and a `DeveloperError` come
   * back as they are; another error of the platform (an error of `HttpClient` of `@leyyo/http`)
   * goes through the driver's `errorClassOf` first, and comes back as it is when the driver does
   * not map it. `PayoutOutcomeUnknownError` is only for an operation that changes something; for
   * any other `op` it is `PayoutUnavailableError`. On an operation that changes something,
   * whatever is no clear refusal is `PayoutOutcomeUnknownError` too: a 500, 502 or 503, an answer
   * that cannot be read (`reason: 'unreadable-answer'`), an error nobody mapped.
   */
  mapError(e: unknown, op = 'native'): BaseError {
    if (e instanceof DeveloperError || OUTCOMES.some(([cls]) => e instanceof cls)) {
      return e as BaseError;
    }
    const params = { connection: this.name, driver: this.tech, op };
    const cls = this._payoutClassFor(this.errorClassOf(e), e, op);
    if (cls !== undefined) {
      // The class takes none of the library error's params (its URL, its status): only these.
      const reason = this.errorReasonOf(e);
      return cls.from(e, { ...params, ...(reason === undefined ? {} : { reason }) });
    }
    // The client stopped reading an answer that was too large: the request had arrived.
    if (e instanceof BaseError && !(this._payoutChanges(op) && e.name === TOO_LARGE)) {
      return e;
    }
    return this._payoutChanges(op)
      ? PayoutOutcomeUnknownError.from(e, { ...params, reason: 'unreadable-answer' })
      : PayoutProviderError.from(e, params);
  }

  /**
   * The class of a mapped error for its operation. A read that broke off changed nothing: the
   * provider could not be reached, nothing more. A change the provider failed on its side (500,
   * 502, 503) may have been made: its outcome is unknown, never "unavailable", so a caller
   * reconciles (`get`, the idempotency key) instead of trying again with a new key.
   */
  private _payoutClassFor(
    given: PayoutErrorClass | undefined,
    e: unknown,
    op: string,
  ): PayoutErrorClass | undefined {
    if (given === PayoutOutcomeUnknownError) {
      return this._payoutChanges(op) ? given : PayoutUnavailableError;
    }
    const status = this.statusOf(e);
    // An answer that says neither yes nor no: a 2xx that cannot be read, a redirect, another 5xx.
    const isUnclear =
      given === PayoutProviderError &&
      (status === undefined || status < 400 || (status >= 500 && !NOT_DONE.has(status)));
    const isFailed =
      given === PayoutUnavailableError && status !== undefined && MAYBE_DONE.has(status);
    return isUnclear || isFailed ? this.classOfFailure(op, given) : given;
  }

  /** Whether `op` changes something at the provider. */
  private _payoutChanges(op: string): boolean {
    return (CHANGING as readonly string[]).includes(op);
  }

  /**
   * The class of a failure the provider answered on its side (an internal error, a service that is
   * unavailable) without an HTTP status of its own, for a driver that reads it from the body (a
   * GraphQL error, an error code with a `200`): `PayoutOutcomeUnknownError` for an operation that
   * changes something, since the provider may have done the work; else `cls`.
   */
  protected classOfFailure(op: string, cls: PayoutErrorClass): PayoutErrorClass {
    return this._payoutChanges(op) ? PayoutOutcomeUnknownError : cls;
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

  /** The mark of an idempotency key that a provider keeps with what was made: a hash of it. */
  protected markOf(wire: { readonly idempotencyKey: string }): string {
    return paymentKeyTool.markOf(wire.idempotencyKey);
  }

  /**
   * Sends a change whose provider forgets the key after a time and can keep a mark of it
   * (`markOf`) with what was made. With a key of the caller's own (`isKeyGiven`) `find` looks for
   * that one first and it is answered, so a late repeat does nothing twice; one
   * of another amount or to another recipient is not.
   * A key the provider knows with another body (`isReused`) is looked up again.
   * @throws {PayoutOutcomeUnknownError} `unknown-key` when what has the mark is not what the request
   * asks for, when the lookup could not read everything, and when a refused key is found nowhere.
   */
  protected sendOnce<T>(
    wire: Pick<WirePayoutCreate, 'isKeyGiven' | 'amount'>,
    op: PayoutOperation,
    find: () => Promise<PaymentKeyLookup<PayoutMade<T>>>,
    send: () => Promise<T>,
    isReused: (error: unknown, mapped: BaseError) => boolean,
  ): Promise<T> {
    return paymentKeyTool.once<T, PayoutMade<T>>({
      isKeyGiven: wire.isKeyGiven === true,
      find: () => this._readFirst(find),
      isSame: (made) =>
        made.isRecipient &&
        made.amount?.value === wire.amount.value &&
        made.amount.currency === wire.amount.currency,
      send,
      isReused: (e) => isReused(e, this.mapError(e, op)),
      unknown: (cause) => this.unknownKey(op, cause),
    });
  }

  /** The error of a key that cannot be told: nothing was sent, or the provider refused the key. */
  protected unknownKey(op: PayoutOperation, cause?: unknown): PayoutOutcomeUnknownError {
    const params = { connection: this.name, driver: this.tech, op, reason: 'unknown-key' };
    return cause === undefined
      ? new PayoutOutcomeUnknownError(params)
      : PayoutOutcomeUnknownError.from(this.mapError(cause, op), params);
  }

  private async _readFirst<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (e) {
      // Nothing was sent: the error of a read, never an unknown outcome of the change.
      throw this.mapError(e, 'get');
    }
  }

  /**
   * The mark of the recipient of a payout, for a provider that keeps it with the payout: an HMAC
   * with a secret of the connection (its API secret). A plain hash would tell the account: its few
   * digits can be tried, and the key is often the reference. After the secret is rotated the mark
   * of an earlier payout differs, so a repeat of it is `unknown-key`.
   */
  protected recipientMarkOf(
    wire: Pick<WirePayoutCreate, 'idempotencyKey' | 'recipient'>,
    secret: string,
  ): string {
    const { kind, value, accountNumber = '', bankCode = '' } = wire.recipient;
    const parts = [wire.idempotencyKey, kind, value, accountNumber, bankCode];
    return paymentKeyTool.secretMarkOf(secret, ...parts);
  }

  /**
   * The addresses the driver opens with `options`, after its defaults, for the transport policy of
   * `@leyyo/core` (common-1660): checked at attach for options given in code, when the config is
   * read for a config section (at start). None by default: a driver without a network, or one that
   * checks its own connection.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; drivers override it
  protected transportOf(_options: O): readonly PayoutTransport[] {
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
    const prefix = `PAYOUT_${this.tech.replace(/-/g, '_').toUpperCase()}`;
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
        setting: `the address of the payout connection (${prefix}_*), or ${prefix}_INSECURE_REASON`,
      });
    }
  }

  /**
   * The options, resolved once: those given in code, or the values of the config, read after the
   * config is loaded. Drivers read them when they open, never in their constructor.
   * @throws {ConfigLoadError}, {DeveloperError} `leyyo.core.config.wrong-config`.
   */
  protected resolved(): O {
    if (this._payoutResolved === undefined) {
      const read = sourceSettings.read(this._payoutSettings, { area: 'payout', name: this.name });
      const options = 'options' in read ? read.options : this.toOptions(read.config);
      if (!('options' in read)) {
        // Options in code were checked at attach; a driver may turn the config's values.
        this._reportTransport(options);
      }
      this._payoutResolved = options;
    }
    return this._payoutResolved;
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
   * socket error), for the `errorClassOf` of a driver: `PayoutUnavailableError` only when its code
   * (the causes included) says the connection was never made (no address, no route, refused, no
   * connection in time, a refused certificate); any other failure, also one without a code, may
   * have come after the request was sent, so it is `PayoutOutcomeUnknownError`. `mapError` makes
   * the latter `PayoutUnavailableError` for an operation that changes nothing.
   */
  protected classOfNetwork(e: unknown): PayoutErrorClass {
    return this._payoutNeverSent(e) ? PayoutUnavailableError : PayoutOutcomeUnknownError;
  }

  /**
   * The error class of an HTTP status of a payout API, for the `errorClassOf` of an HTTP driver:
   * 401 and 403 `PayoutAuthenticationError`, 402 `PayoutRejectedError`, 404
   * `PayoutNotFoundError`, 409 `PayoutConflictError`, 429 `PayoutQuotaError`, 408 and 504
   * `PayoutTimeoutError`, 502 and 503 `PayoutUnavailableError`, the other 4xx
   * `PayoutRejectedError` (the base checked the request, so the provider refused it), anything
   * else `PayoutProviderError`. A driver checks the provider's own error codes first. On an
   * operation that changes something `mapError` makes a 500, 502 or 503
   * `PayoutOutcomeUnknownError`.
   */
  protected classOfStatus(status: number): PayoutErrorClass {
    const known = STATUSES[status];
    if (known !== undefined) {
      return known;
    }
    return status >= 400 && status < 500 ? PayoutRejectedError : PayoutProviderError;
  }

  /**
   * Refuses a field the provider cannot take, before the call.
   * @throws {PayoutInvalidError} with the `field`.
   */
  protected refuse(op: PayoutOperation, field: string): never {
    throw new PayoutInvalidError({ connection: this.name, driver: this.tech, op, field });
  }

  /**
   * Fails the verification of a notification.
   * @throws {PayoutSignatureError} with the `reason` (never the signature or the secret).
   */
  protected unverified(reason: string): never {
    throw new PayoutSignatureError({
      connection: this.name,
      driver: this.tech,
      op: 'verify',
      reason,
    });
  }

  /** What `.native(...)` gave the driver; `undefined` without it. */
  protected get library(): unknown {
    return this._payoutLibrary;
  }

  /**
   * The native client of an open connection.
   * @throws {PayoutUnavailableError} when the connection is not open.
   */
  protected getOpenNative(op: string): N {
    if (this._payoutNative === undefined) {
      throw new PayoutUnavailableError({ connection: this.name, driver: this.tech, op });
    }
    return this._payoutNative;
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
  /** The error class of a library error; `undefined` for `PayoutProviderError`. */
  protected abstract errorClassOf(e: unknown): PayoutErrorClass | undefined;

  /**
   * The provider's code of a library error (`INSUFFICIENT_FUNDS`), the `reason`
   * of the mapped class, which a caller sees; never a message, an id or a value of the recipient.
   * None by default.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; drivers override it
  protected errorReasonOf(_e: unknown): string | undefined {
    return undefined;
  }

  /** `create`: sends the payout with `wire.idempotencyKey`. `signal` aborts at `callTimeoutMs`. */
  protected abstract createPayout(
    native: N,
    wire: WirePayoutCreate,
    signal: AbortSignal,
  ): Promise<Payout>;

  /** `get`: reads the payout of the id `create` answered. */
  protected abstract readPayout(native: N, payoutId: string, signal: AbortSignal): Promise<Payout>;

  /** `verify`: checks the notification and maps it; `unverified(...)` when it cannot be trusted. */
  protected abstract verifyNotification(
    native: N,
    wire: WirePayoutNotification,
    signal: AbortSignal,
  ): Promise<readonly PayoutEvent[]>;

  /** The settings of the area, `PAYOUT_*`; `undefined` before the config is loaded. */
  private _payoutAreaSettings(): PayoutConfig | undefined {
    return config.isLoaded ? config.get(PayoutConfig) : undefined;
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
      throw new PayoutUnavailableError(params);
    }
    const aborted = Promise.withResolvers<never>();
    const state = { isAborted: false };
    const onAbort = (): void => {
      state.isAborted = true;
      aborted.reject(new PayoutUnavailableError(params));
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
  private async _payoutConnect(signal: AbortSignal | undefined): Promise<void> {
    try {
      this._payoutNative = await this._openWithin(signal);
    } catch (e) {
      throw this.mapError(e, 'connect');
    }
    this._payoutOpenedAt = Date.now();
    sourceHookTool.opened(payoutHooks, {
      area: 'payout',
      tech: this.tech,
      name: this.name,
      driver: this,
      settings: this._payoutSettings,
      options: this.resolved(),
      library: this._payoutLibrary,
      own: this._payoutHooks,
    });
  }

  /**
   * Whether the failure says the connection was never made: one of `NEVER_SENT` as the code of the
   * error, of one of its causes or of the attempts of an `AggregateError`, at most 5 levels deep;
   * or a port that `fetch` refuses to call, which has no code.
   */
  private _payoutNeverSent(e: unknown, depth = 0): boolean {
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
      ].some((c) => this._payoutNeverSent(c, depth + 1))
    );
  }

  /**
   * Refuses a repeat whose provider forgot the key: it would do the work again.
   * @throws {PayoutInvalidError} `first-tried-at` for no date, one in the future, or without the key of the first try;
   * {PayoutOutcomeUnknownError} `key-expired`.
   */
  private _payoutCheckTried(
    op: PayoutOperation,
    firstTriedAt: Date | undefined,
    isKeyGiven: boolean,
  ): void {
    const age = paymentKeyTool.ageOf(firstTriedAt, this.keyLifetimesMs[op], isKeyGiven);
    if (age === 'invalid') {
      this.refuse(op, 'first-tried-at');
    }
    if (age === 'expired') {
      throw new PayoutOutcomeUnknownError({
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
   * `payoutMetrics`. An error of `create` carries its key (`idempotencyKey`, the given or the
   * generated one, read with `keyOf` once the request was checked), to repeat it safely.
   */
  private async _payoutRun<T>(
    op: PayoutOperation,
    work: (signal: AbortSignal, native: N) => Promise<T>,
    keyOf?: () => string | undefined,
  ): Promise<T> {
    const connection = connections.find('payout', this.name);
    // Down: fails at once, before the request is even checked.
    connection?.assertUp();
    const startedAt = performance.now();
    try {
      // A connection left for its first use opens here; concurrent first calls share one open.
      if (connection !== undefined && !this.isConnected) {
        await connection.ensureOpen();
      }
      const native = this.getOpenNative(op);
      const result = await this._payoutWithin(op, (signal) => work(signal, native));
      payoutMetrics.measured(this.name, op, 'ok', (performance.now() - startedAt) / 1000);
      connection?.report();
      return result;
    } catch (e) {
      const mapped = this._payoutReported(e, op, connection);
      const idempotencyKey = keyOf?.();
      if (
        idempotencyKey !== undefined &&
        !(mapped instanceof DeveloperError) &&
        !(mapped instanceof PayoutInvalidError)
      ) {
        mapped.params = { ...mapped.params, idempotencyKey };
      }
      payoutMetrics.measured(
        this.name,
        op,
        this._payoutOutcomeOf(mapped),
        (performance.now() - startedAt) / 1000,
      );
      throw mapped;
    }
  }

  /**
   * An answer the driver could not read (`PayoutProviderError` of its own) after a change: the
   * provider took the request, so the outcome is unknown, never "failed". One that carries causes
   * (`halfDone`) already tells what was done.
   */
  private _payoutUnclear(mapped: BaseError, op: string): BaseError {
    if (
      !this._payoutChanges(op) ||
      !(mapped instanceof PayoutProviderError) ||
      mapped.$causes.length > 0
    ) {
      return mapped;
    }
    return PayoutOutcomeUnknownError.from(mapped, {
      reason: 'unreadable-answer',
      ...mapped.params,
    });
  }

  /**
   * The error of an operation, mapped, after telling the connection: only an error of the
   * package's own classes that reached the provider, never a wrong request, a missing feature or
   * a forged notification, nor an error that reached the operation from elsewhere.
   */
  private _payoutReported(
    e: unknown,
    op: string,
    connection: { report(error?: unknown): void } | undefined,
  ): BaseError {
    const mapped = this._payoutUnclear(this.mapError(e, op), op);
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
   * `PayoutTimeoutError`, whatever the driver does after.
   */
  private async _payoutWithin<T>(
    op: string,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const limitMs = this.resolved().callTimeoutMs ?? PAYOUT_CALL_TIMEOUT_MS;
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
        reject(new PayoutTimeoutError({ connection: this.name, driver: this.tech, op }));
      }, limitMs);
    });
    try {
      return await Promise.race([running, expired]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The outcome label of a failed operation. */
  private _payoutOutcomeOf(e: BaseError): PayoutOutcome {
    return OUTCOMES.find(([cls]) => e instanceof cls)?.[1] ?? 'error';
  }
}
