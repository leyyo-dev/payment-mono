import {
  attachGuard,
  type ConfigClass,
  type ConfigRef,
  connections,
  DeveloperError,
  HookSet,
  type HookTransport,
  setupChecks,
  sourceSettings,
  type TransportHookOptions,
} from '@leyyo/core';
import { PAYMENT_DEFAULT_NAME, type PaymentBase, type PaymentSettings } from './base.ts';
import type { PaymentHook } from './hooks.ts';
import { payments } from './pool.ts';

// The pool with the methods the package uses itself.

/**
 * Creates an payment connection from where its settings come from, its name, `.native(...)` and its
 * own hooks (`.hook(...)`), which the driver passes on to `PaymentBase`.
 */
export type PaymentFactory<D extends PaymentBase, O extends object, C extends object, L> = (
  settings: PaymentSettings<O, C>,
  name: string,
  native: L | undefined,
  hooks: HookSet<PaymentHook> | undefined,
) => D;

/**
 * What only the packages of leyyo use of a setup (`nam.1.6`).
 * @internal
 */
export interface PaymentSetupLeyyo<D extends PaymentBase> {
  /**
   * Creates the connection without adding it to the pool, for a package that owns it: no
   * `attachGuard`, no name in `payments`; the package opens and closes it.
   * @throws {DeveloperError} `leyyo.payment.missing-options`, `leyyo.core.config.no-config`,
   * `leyyo.core.setup.attached`.
   */
  build(): D;
}

/**
 * The setup of an payment connection: `.configure(...)` (required), `.native(...)`, `.hook(...)` and
 * `.optional()` (optional), `.attach()` (optional). Each method but `.hook(...)` is called at most
 * once; a setup is attached once, and one left without `.attach()` is attached at the start. `L` is
 * the type of the library's own options.
 */
export class PaymentSetup<
  D extends PaymentBase,
  O extends object,
  C extends object = O,
  L = never,
> {
  private readonly _name: string;
  private readonly _create: PaymentFactory<D, O, C, L>;
  private readonly _own: ConfigClass<C> | undefined;
  private _given: { readonly value: O | ConfigRef<C> } | undefined;
  private _native: { readonly value: L } | undefined;
  private _hooks: HookSet<PaymentHook> | undefined;
  private _isUsed = false;
  private _isOptional = false;
  private _leyyo: PaymentSetupLeyyo<D> | undefined;

  /**
   * Takes the name given to `create`, how the connection is made and the driver's own config class
   * (none for a driver without one).
   */
  constructor(
    name: string | undefined,
    create: PaymentFactory<D, O, C, L>,
    own: ConfigClass<C> | undefined,
  ) {
    this._name = name ?? PAYMENT_DEFAULT_NAME;
    this._create = create;
    this._own = own;
    attachGuard.check({
      kind: 'payment connection',
      name: this._name,
      owner: '@leyyo/payment',
      skipCreator: true,
    });
    payments.$leyyo.track(this);
  }

  /**
   * The settings of the connection: its options (`{ secretKey }`), or its config, read
   * at bootstrap from the environment and the config files: the FQN token (`PAYMENT_STRIPE_CONFIG`),
   * the config class, or an arrow returning it. A connection named other than `main` reads
   * `<PREFIX>_<NAME>_*` (`PAYMENT_STRIPE_REFUNDS_SECRET_KEY`).
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
   */
  configure(value: O | ConfigRef<C>): this {
    this._assertOpen();
    this._assertOnce(this._given, 'configure');
    this._given = { value };
    return this;
  }

  /**
   * The library's own options, which no environment variable carries (TLS objects, credential objects,
   * timeouts of the client). Leyyo's own settings win over them; the driver says which.
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
   */
  native(options: L): this {
    this._assertOpen();
    this._assertOnce(this._native, 'native');
    this._native = { value: options };
    return this;
  }

  /**
   * Makes the connection optional: the application starts without it. When it cannot open, it is
   * logged once as down and tried again in the background; its operations fail at once with
   * `PaymentUnavailableError` until it is back. Every connection is required otherwise.
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
   */
  optional(): this {
    this._assertOpen();
    this._assertOnce(this._isOptional ? true : undefined, 'optional');
    this._isOptional = true;
    connections.markOptional('payment', this._name);
    return this;
  }

  /**
   * Attaches a hook of this connection only (`docs/hooks.md` of leyyo/common-mono, section 1.1):
   * an `PaymentHook`, or a transport whose `send` takes `payment.opened` and `payment.closed`. The only setup
   * method that may be called several times; each call adds a hook. A connection with hooks of its
   * own sends its events only to them, not to the defaults (`sourceHooks.hook` of `@leyyo/core`,
   * `payments.hook`), unless a default was attached with `override`. Only the application attaches.
   * @throws {DeveloperError} `leyyo.core.setup.attached`, `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`.
   */
  hook(value: PaymentHook | HookTransport, options?: TransportHookOptions): this {
    this._assertOpen();
    const hooks = this._hooks ?? new HookSet<PaymentHook>('payment', '@leyyo/payment');
    hooks.add(value, options);
    this._hooks = hooks;
    return this;
  }

  /**
   * Creates the connection and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.payment.missing-options` without
   * `.configure(...)`, `leyyo.core.config.no-config`, `leyyo.core.setup.attached`,
   * `leyyo.payment.duplicate-name` and the checks of the connection.
   */
  attach(): D {
    this._assertOpen();
    attachGuard.check({
      kind: 'payment connection',
      name: this._name,
      owner: '@leyyo/payment',
    });
    const connection = this._build();
    payments.$leyyo.add(this, connection);
    return connection;
  }

  /**
   * The view of the setup for the packages of leyyo.
   * @internal
   */
  get $leyyo(): PaymentSetupLeyyo<D> {
    this._leyyo ??= {
      build: () => {
        this._assertOpen();
        // Also when the build fails: the caller has the error, and the pool must not build this
        // connection of another area again and report it at its next read.
        try {
          return this._build();
        } finally {
          payments.$leyyo.untrack(this);
        }
      },
    };
    return this._leyyo;
  }

  /** Creates the connection from what the setup was given. */
  private _build(): D {
    if (this._given === undefined) {
      throw new DeveloperError(
        'leyyo.payment.missing-options',
        'A payment setup needs .configure(...) before .attach()',
        {
          name: this._name,
          method: 'configure',
          hint: 'A connection is built from its options or from its config section; the setup has neither.',
          fix: 'Call .configure({ ... }) (options) or .configure(PaymentStripeConfig) (a config section) before .attach().',
        },
      );
    }
    const settings = sourceSettings.of(
      this._given.value,
      this._own,
      { area: 'payment', name: this._name },
      PAYMENT_DEFAULT_NAME,
    );
    // Used only once built: a build that fails leaves the setup open, so the start reports
    // the real error, not `leyyo.core.setup.attached`.
    this._isUsed = true;
    return this._create(settings, this._name, this._native?.value, this._hooks);
  }

  private _assertOnce(value: unknown, method: string): void {
    setupChecks.once(value, method, { area: 'payment', name: this._name });
  }

  private _assertOpen(): void {
    setupChecks.open(this._isUsed, { area: 'payment', name: this._name });
  }
}
