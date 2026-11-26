import { ErrorDef, ConflictError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The idempotency key was used before with another request, or another call is working on the
 * same payment (409). Nothing was done by this call.
 */
@ErrorDef(FQN, {
  message: 'Payment connection {{connection}} met a conflicting request ({{op}})',
})
export class PaymentConflictError extends ConflictError {}
