import { ErrorDef, TooManyRequestsError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The provider refused the call for a rate limit or a lock held by another call on the same
 * object (429). The connection stays up; trying again later is safe, with the same idempotency
 * key where the driver takes keys for the operation (`idempotentOperations`).
 */
@ErrorDef(FQN, {
  message: 'Payment connection {{connection}} reached a limit of the provider ({{op}})',
  internalParams: PAYMENT_INTERNAL_PARAMS,
})
export class PaymentQuotaError extends TooManyRequestsError {}
