import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The provider did not answer in time (`callTimeoutMs`), 504. A payment, a capture or a refund may
 * still have been made: read it with `get`; where the driver takes idempotency keys for the
 * operation (`idempotentOperations`), call again with the key of its `idempotencyKey` param, never
 * with a new one. A driver without keys gives no such param: a call again may do the work twice.
 * The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Payment connection {{connection}} did not answer in time ({{op}})',
  internalParams: PAYMENT_INTERNAL_PARAMS,
})
export class PaymentTimeoutError extends GatewayTimeoutError {}
