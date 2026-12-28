import { ErrorDef, ConflictError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BILLING_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The idempotency key was used before with another request, or another call is working with the same
 * key (409). Nothing was done by this call.
 */
@ErrorDef(FQN, {
  message: 'Billing connection {{connection}} met a conflicting request ({{op}})',
  internalParams: BILLING_INTERNAL_PARAMS,
})
export class BillingConflictError extends ConflictError {}
