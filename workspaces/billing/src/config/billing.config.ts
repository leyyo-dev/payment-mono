import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `BillingConfig`. */
export const BILLING_CONFIG = FQN.of('BillingConfig');

/**
 * The settings of every billing connection of the process, `BILLING_*`: operations force the open
 * at start without code. It wins over the same key of a connection's own config
 * (`BILLING_STRIPE_EAGER`) and over its `.configure(...)`.
 */
@Config(BILLING_CONFIG, { prefix: 'BILLING' })
export class BillingConfig {
  /**
   * `BILLING_EAGER`: every billing connection opens at start; when unset each connection's own
   * `eager` decides (off by default: a connection opens on its first operation).
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
