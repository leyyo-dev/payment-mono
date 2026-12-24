import { ErrorDef, ConflictError } from '@leyyo/core';
import { FQN } from './namespace.ts';

/**
 * The idempotency key was used before with another request, or another call is working with the same
 * key (409). Nothing was done by this call.
 */
@ErrorDef(FQN, {
  message: 'Billing connection {{connection}} met a conflicting request ({{op}})',
})
export class BillingConflictError extends ConflictError {}
