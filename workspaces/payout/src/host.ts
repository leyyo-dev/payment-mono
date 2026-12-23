import {
  closing,
  connections,
  healthChecks,
  Injectable,
  type Connection,
  type ConnectionSpec,
  OnBootstrap,
  OnShutdown,
} from '@leyyo/core';
import type { PayoutBase } from './base.ts';
import { PayoutUnavailableError } from './payout-unavailable.error.ts';
import { payouts } from './pool.ts';

/**
 * Puts the payout connections into the lifecycle: their config is read at bootstrap, an eager one
 * opens there, any other on its first operation; all close at shutdown.
 * Every connection gets a non-critical health check, `payout-<name>`, in `healthChecks` of
 * `@leyyo/core`, and `payoutMetrics` measures the operations through `metricFactory`; both report
 * once the application plugs in its infra package. Joins the application when the package is
 * imported; never call it yourself.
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
    // Read and checked at start, also for a connection that opens later.
    list.forEach((d) => d.$leyyo.options());
    const specs = list.map((d) => this._specOf(d));
    specs.forEach((s) => connections.register(s));
    await connections.startAll(specs);
    this._registerChecks();
  }

  /**
   * Closes every connection; one that fails to close is logged as a warning and does not keep the
   * others open.
   */
  @OnShutdown()
  async close(): Promise<void> {
    connections.stop('payout');
    // A close builds nothing: a setup left without .attach() was never started.
    await Promise.all(
      payouts.$leyyo
        .attached()
        .map((d) => closing.quietly(() => d.close(), { area: 'payout', connection: d.name })),
    );
  }

  /** How `connections` opens a connection, and when (its direction, whether it is eager). */
  private _specOf(payout: PayoutBase): ConnectionSpec {
    return {
      area: 'payout',
      name: payout.name,
      open: () => payout.connect(),
      probe: () => connections.probe(payout),
      unavailable: () =>
        new PayoutUnavailableError({ connection: payout.name, driver: payout.tech, op: 'down' }),
      direction: payout.direction,
      isEager: payout.$leyyo.isEager(),
    };
  }

  /** A check per connection in `healthChecks` of `@leyyo/core`, once per process. */
  private _registerChecks(): void {
    for (const connection of payouts.list()) {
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
