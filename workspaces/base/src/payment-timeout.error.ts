import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';

/**
 * The provider did not answer in time (`callTimeoutMs`), 504. A payment, a capture or a refund may
 * still have been made: read it with `get`, or call again with the same idempotency key (its
 * `idempotencyKey` param), never with a new one. The connection stays up.
 */
@ErrorDef({
  message: 'Payment connection {{connection}} did not answer in time ({{op}})',
  fqn: 'leyyo.payment.PaymentTimeoutError',
})
export class PaymentTimeoutError extends GatewayTimeoutError {}
