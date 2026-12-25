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
import { PAYOUT_DEFAULT_NAME, type PayoutBase, type PayoutSettings } from './base.ts';
import type { PayoutHook } from './hooks.ts';
import { payouts } from './pool.ts';

// The pool with the methods the package uses itself.

/**
 * Creates a payout connection from where its settings come from, its name, `.native(...)` and its
 * own hooks (`.hook(...)`), which the driver passes on to `PayoutBase`.
 */
export type PayoutFactory<D extends PayoutBase, O extends object, C extends object, L> = (
  settings: PayoutSettings<O, C>,
  name: string,
  native: L | undefined,
  hooks: HookSet<PayoutHook> | undefined,
) => D;

/**
 * What only the packages of leyyo use of a setup (`nam.1.6`).
 * @internal
 */
export interface PayoutSetupLeyyo<D extends PayoutBase> {
  /**
   * Creates the connection without adding it to the pool, for a package that owns it: no
   * `attachGuard`, no name in `payouts`; the package opens and closes it.
   * @throws {DeveloperError} `leyyo.payout.missing-options`, `leyyo.core.config.no-config`,
   * `leyyo.core.setup.attached`.
   */
  build(): D;
}

/**
 * The setup of a payout connection: `.configure(...)` (required), `.native(...)`, `.hook(...)` and
 * `.optional()` (optional), `.attach()` (optional). Each method but `.hook(...)` is called at most
 * once; a setup is attached once, and one left without `.attach()` is attached at the start. `L` is
 * the type of the library's own options.
 */
export class PayoutSetup<D extends PayoutBase, O extends object, C extends object = O, L = never> {
  private readonly _name: string;
  private readonly _create: PayoutFactory<D, O, C, L>;
  private readonly _own: ConfigClass<C> | undefined;
  private _given: { readonly value: O | ConfigRef<C> } | undefined;
  private _native: { readonly value: L } | undefined;
  private _hooks: HookSet<PayoutHook> | undefined;
  private _isUsed = false;
  private _isOptional = false;
  private _leyyo: PayoutSetupLeyyo<D> | undefined;

  /**
   * Takes the name given to `create`, how the connection is made and the driver's own config class
   * (none for a driver without one).
   */
  constructor(
    name: string | undefined,
    create: PayoutFactory<D, O, C, L>,
    own: ConfigClass<C> | undefined,
  ) {
    this._name = name ?? PAYOUT_DEFAULT_NAME;
    this._create = create;
    this._own = own;
    attachGuard.check({
      kind: 'payout connection',
      name: this._name,
      owner: '@leyyo/payment-payout',
      skipCreator: true,
    });
    payouts.$leyyo.track(this);
  }

  /**
   * The settings of the connection: its options (`{ clientId, clientSecret }`), or its config, read
   * at bootstrap from the environment and the config files: the FQN token (`PAYOUT_PAYPAL_CONFIG`),
   * the config class, or an arrow returning it. A connection named other than `main` reads
   * `<PREFIX>_<NAME>_*` (`PAYOUT_PAYPAL_VENDORS_CLIENT_ID`).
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
   * `PayoutUnavailableError` until it is back. Every connection is required otherwise.
   * @throws {DeveloperError} `leyyo.core.setup.repeated-option`, `leyyo.core.setup.attached`.
   */
  optional(): this {
    this._assertOpen();
    this._assertOnce(this._isOptional ? true : undefined, 'optional');
    this._isOptional = true;
    connections.markOptional('payout', this._name);
    return this;
  }

  /**
   * Attaches a hook of this connection only (`docs/hooks.md` of leyyo/common-mono, section 1.1):
   * a `PayoutHook`, or a transport whose `send` takes `payout.opened` and `payout.closed`. The only setup
   * method that may be called several times; each call adds a hook. A connection with hooks of its
   * own sends its events only to them, not to the defaults (`sourceHooks.hook` of `@leyyo/core`,
   * `payouts.hook`), unless a default was attached with `override`. Only the application attaches.
   * @throws {DeveloperError} `leyyo.core.setup.attached`, `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`.
   */
  hook(value: PayoutHook | HookTransport, options?: TransportHookOptions): this {
    this._assertOpen();
    const hooks = this._hooks ?? new HookSet<PayoutHook>('payout', '@leyyo/payment-payout');
    hooks.add(value, options);
    this._hooks = hooks;
    return this;
  }

  /**
   * Creates the connection and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.payout.missing-options` without
   * `.configure(...)`, `leyyo.core.config.no-config`, `leyyo.core.setup.attached`,
   * `leyyo.payout.duplicate-name` and the checks of the connection.
   */
  attach(): D {
    this._assertOpen();
    attachGuard.check({
      kind: 'payout connection',
      name: this._name,
      owner: '@leyyo/payment-payout',
    });
    const connection = this._build();
    payouts.$leyyo.add(this, connection);
    return connection;
  }

  /**
   * The view of the setup for the packages of leyyo.
   * @internal
   */
  get $leyyo(): PayoutSetupLeyyo<D> {
    this._leyyo ??= {
      build: () => {
        this._assertOpen();
        // Also when the build fails: the caller has the error, and the pool must not build this
        // connection of another area again and report it at its next read.
        try {
          return this._build();
        } finally {
          payouts.$leyyo.untrack(this);
        }
      },
    };
    return this._leyyo;
  }

  /** Creates the connection from what the setup was given. */
  private _build(): D {
    if (this._given === undefined) {
      throw new DeveloperError(
        'leyyo.payout.missing-options',
        'A payout setup needs .configure(...) before .attach()',
        {
          name: this._name,
          method: 'configure',
          hint: 'A connection is built from its options or from its config section; the setup has neither.',
          fix: 'Call .configure({ ... }) (options) or .configure(PayoutPaypalConfig) (a config section) before .attach().',
        },
      );
    }
    const settings = sourceSettings.of(
      this._given.value,
      this._own,
      { area: 'payout', name: this._name },
      PAYOUT_DEFAULT_NAME,
    );
    // Used only once built: a build that fails leaves the setup open, so the start reports
    // the real error, not `leyyo.core.setup.attached`.
    this._isUsed = true;
    return this._create(settings, this._name, this._native?.value, this._hooks);
  }

  private _assertOnce(value: unknown, method: string): void {
    setupChecks.once(value, method, { area: 'payout', name: this._name });
  }

  private _assertOpen(): void {
    setupChecks.open(this._isUsed, { area: 'payout', name: this._name });
  }
}
