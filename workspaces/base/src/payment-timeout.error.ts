import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The provider did not answer in time (`callTimeoutMs`), 504. A payment, a capture or a refund may
 * still have been made: read it with `get`, or call again with the same idempotency key (its
 * `idempotencyKey` param), never with a new one. The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Payment connection {{connection}} did not answer in time ({{op}})',
})
export class PaymentTimeoutError extends GatewayTimeoutError {}
