import { ErrorDef, ConflictError } from '@leyyo/core';

/**
 * The idempotency key was used before with another request, or another call is working on the
 * same payment (409). Nothing was done by this call.
 */
@ErrorDef({
  message: 'Payment connection {{connection}} met a conflicting request ({{op}})',
  fqn: 'leyyo.payment.PaymentConflictError',
})
export class PaymentConflictError extends ConflictError {}
