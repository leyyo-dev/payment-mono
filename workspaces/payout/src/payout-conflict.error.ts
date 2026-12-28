import { ErrorDef, ConflictError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { PAYOUT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The idempotency key was used before with another request, or another call is working with
 * the same key (409). Nothing was done by this call.
 */
@ErrorDef(FQN, {
  message: 'Payout connection {{connection}} met a conflicting request ({{op}})',
  internalParams: PAYOUT_INTERNAL_PARAMS,
})
export class PayoutConflictError extends ConflictError {}
