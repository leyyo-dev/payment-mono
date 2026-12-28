import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `PaymentConfig`. */
export const PAYMENT_CONFIG = FQN.of('PaymentConfig');

/**
 * The settings of every payment connection of the process, `PAYMENT_*`: operations force the open
 * at start without code. It wins over the same key of a connection's own config
 * (`PAYMENT_STRIPE_EAGER`) and over its `.configure(...)`.
 */
@Config(PAYMENT_CONFIG, { prefix: 'PAYMENT' })
export class PaymentConfig {
  /**
   * `PAYMENT_EAGER`: every payment connection opens at start; when unset each connection's own
   * `eager` decides (off by default: a connection opens on its first operation).
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
}
