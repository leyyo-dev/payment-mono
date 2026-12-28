import { ErrorDef, TooManyRequestsError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';
import { BILLING_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The provider refused the call for a rate limit or a lock held by another call on the same object
 * (429). The connection stays up; trying again later is safe, with the same idempotency key.
 */
@ErrorDef(FQN, {
  message: 'Billing connection {{connection}} reached a limit of the provider ({{op}})',
  internalParams: BILLING_INTERNAL_PARAMS,
})
export class BillingQuotaError extends TooManyRequestsError {}
