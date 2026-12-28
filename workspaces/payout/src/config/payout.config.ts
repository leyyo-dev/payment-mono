import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PayoutConfig`. */
export const PAYOUT_CONFIG = FQN.of('PayoutConfig');

/**
 * The settings of every payout connection of the process, `PAYOUT_*`: operations force the open
 * at start without code. It wins over the same key of a connection's own config
 * (`PAYOUT_PAYPAL_EAGER`) and over its `.configure(...)`.
 */
@Config(PAYOUT_CONFIG, { prefix: 'PAYOUT' })
export class PayoutConfig {
  /**
   * `PAYOUT_EAGER`: every payout connection opens at start; when unset each connection's own
   * `eager` decides (off by default: a connection opens on its first operation).
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
