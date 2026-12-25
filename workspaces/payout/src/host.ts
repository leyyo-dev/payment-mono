import {
  closing,
  connections,
  healthChecks,
  Injectable,
  type Connection,
  type ConnectionSpec,
  type HookCall,
  logger,
  OnBootstrap,
  OnReady,
  OnShutdown,
  OnVerify,
} from '@leyyo/core';
import type { PayoutBase } from './base.ts';
import { PayoutUnavailableError } from './payout-unavailable.error.ts';
import { payouts } from './pool.ts';

const log = logger.named('leyyo.payment.payout.PayoutHost');
/** The watch of the pool (`@leyyo/core`): tells of a late attach and keeps the work it began. */
const watch = payouts.$leyyo.watch;

/**
 * Puts the payout connections into the lifecycle: their config is read at bootstrap, an eager one
 * opens there, any other on its first operation; all close at shutdown.
 * Every connection gets a non-critical health check, `payout-<name>`, in `healthChecks` of
 * `@leyyo/core`, and `payoutMetrics` measures the operations through `metricFactory`; both report
 * once the application plugs in its infra package. A connection attached after `connect` ran
 * (inside a bootstrap hook that runs after it, or while the application runs) joins the same way
 * as it is attached. Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class PayoutHost {
  /**
   * Attaches the setups left without `.attach()`, reads the config of every connection (a wrong
   * config stops the start, opened or not) and opens the eager ones (`.configure({ eager: true })`,
   * `PAYOUT_<DRIVER>_EAGER`, `PAYOUT_EAGER`). Any other opens on its first operation, and its
   * health check is `UP` until then. A required one that fails stops the start, an optional one
   * (`.optional()`) is tried again in the background.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    payouts.$leyyo.verify();
    const list = payouts.list();
    // From here on a connection joins as it is attached (record-39).
    watch.begin();
    watch.watch(this._startLate);
    // Read and checked at start, also for a connection that opens later.
    list.forEach((d) => d.$leyyo.options());
    const specs = list.map((d) => this._specOf(d));
    specs.forEach((s) => connections.register(s));
    await connections.startAll(specs);
    this._registerChecks();
  }

  /**
   * Waits for the connections attached after `connect` (inside a bootstrap or a ready hook): the
   * config of each was read as it was attached, and an eager one opens then. A wrong config or an
   * eager required connection that cannot open stops the start here, as in `connect`. Runs at
   * `ready` and again at `verify`, after every ready hook; one attached later still opens on its
   * first operation (an eager one at once, its failure logged as an error).
   * @throws {ConfigLoadError} and the errors of an eager connection's open.
   */
  @OnReady()
  @OnVerify()
  async connectLate(call?: HookCall): Promise<void> {
    // The start ends at `verify` (and on a direct call): a late one logs its failure from then on.
    await watch.settle(call?.stage !== 'ready');
  }

  /**
   * Brings a connection attached after `connect` into the lifecycle: known to `connections` at
   * once, so its first operation opens it; its config read and an eager one opened in the
   * background, waited for by `connectLate` during the start and logged as an error after it. A
   * field, so the same function is watched once however often `connect` runs.
   */
  private readonly _startLate = (connection: PayoutBase): void => {
    connections.register(this._specOf(connection, false));
    this._registerChecks([connection]);
    const starting = Promise.resolve().then(() => {
      connection.$leyyo.options();
      return connections.start(this._specOf(connection));
    });
    watch.late(starting, (e) => {
      log.error('a payout connection attached after the start failed', e, {
        connection: connection.name,
        driver: connection.tech,
      });
    });
  };

  /**
   * Closes every connection; one that fails to close is logged as a warning and does not keep the
   * others open.
   */
  @OnShutdown()
  async close(): Promise<void> {
    watch.unwatch();
    connections.stop('payout');
    // A close builds nothing: a setup left without .attach() was never started.
    await Promise.all(
      payouts.$leyyo
        .attached()
        .map((d) => closing.quietly(() => d.close(), { area: 'payout', connection: d.name })),
    );
  }

  /** How `connections` opens a connection, and when (its direction, whether it is eager). */
  private _specOf(payout: PayoutBase, isEager = payout.$leyyo.isEager()): ConnectionSpec {
    return {
      area: 'payout',
      name: payout.name,
      open: (signal?: AbortSignal) => payout.connect(signal),
      probe: () => connections.probe(payout),
      unavailable: () =>
        new PayoutUnavailableError({ connection: payout.name, driver: payout.tech, op: 'down' }),
      direction: payout.direction,
      isEager,
    };
  }

  /** A check per connection in `healthChecks` of `@leyyo/core`, once per process. */
  private _registerChecks(list: readonly PayoutBase[] = payouts.list()): void {
    for (const connection of list) {
      const name = `payout-${connection.name}`;
      if (!healthChecks.has(name)) {
        healthChecks.register({
          name,
          critical: false,
          ...this._connectionOf(connection.name),
          check: () => connection.ping(),
        });
      }
    }
  }

  /** The state of a connection for its health check, once it was opened. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('payout', name);
    return connection === undefined ? {} : { connection };
  }
}
