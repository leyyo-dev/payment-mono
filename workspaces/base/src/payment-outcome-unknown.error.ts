import { ErrorDef, BadGatewayError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The connection to the provider broke after the request was sent and before its answer came (a
 * socket reset or closed, a broken pipe), 502: the provider may or may not have done the work.
 * Read the payment with `get` before anything else; where the driver takes idempotency keys for
 * the operation (`idempotentOperations`), repeating it with the key of its `idempotencyKey` param
 * is safe, never with a new one. Only for operations that change something; a read that breaks so
 * is `PaymentUnavailableError`. The connection stays up.
 */
@ErrorDef(FQN, {
  message:
    'Payment connection {{connection}} broke before the answer; the outcome is not known ({{op}})',
})
export class PaymentOutcomeUnknownError extends BadGatewayError {}
