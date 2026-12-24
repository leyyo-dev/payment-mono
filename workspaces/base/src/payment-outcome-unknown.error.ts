import { ErrorDef, BadGatewayError } from '@leyyo/core';
import { FQN } from './namespace.ts';
import { PAYMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A change was sent and its outcome is not known, 502: the connection broke after the request was
 * sent and before its answer came (a socket reset or closed, a broken pipe), or the provider
 * answered 500, 502 or 503 (it failed on its side, or a gateway in front of it did). The provider
 * may or may not have done the work, so never try again blindly with a new key: reconcile first.
 * Read the payment with `get`; where the driver takes idempotency keys for the operation
 * (`idempotentOperations`), repeating it with the key of its `idempotencyKey` param is safe, never
 * with a new one. Only for operations that change something; a read that fails so is
 * `PaymentUnavailableError` (or `PaymentProviderError` for a 500). The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'The outcome of {{op}} on payment connection {{connection}} is not known',
  internalParams: PAYMENT_INTERNAL_PARAMS,
})
export class PaymentOutcomeUnknownError extends BadGatewayError {}
